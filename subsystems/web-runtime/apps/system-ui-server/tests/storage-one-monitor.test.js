// One resource monitor, storage part (system-monitor-widgets.md, One resource monitor): one storage model in
// SystemMetricsService, measured asynchronously at /var (never the read-only root), one
// free-space helper for admission checks, one low-space threshold shared with the root-side
// valve, and one low-disk notice.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import SystemMetricsService from "../src/server/services/SystemMetricsService.js";
import {
  freeSpaceAt, lowSpaceThreshold, isLowSpace, parseMountinfo, selectVolumes, StorageMonitor,
  LOW_SPACE_FLOOR_BYTES, LOW_SPACE_FRACTION,
} from "../src/server/helpers/storage-space.js";
import { LowSpaceNotice, LOW_SPACE_NOTICE_ID } from "../src/server/desktop/LowSpaceNotice.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../../..");
const GiB = 1024 ** 3;
const MOUNTINFO = [
  "22 1 259:2 / / ro,relatime shared:1 - erofs /dev/nvme0n1p2 ro",
  "30 22 0:40 /@var /var rw,relatime shared:2 - btrfs /dev/mapper/var rw",
  "31 22 0:41 / /efi rw shared:3 - autofs systemd-1 rw",
  "32 31 259:1 / /efi rw,relatime shared:4 - vfat /dev/nvme0n1p1 rw",
  "33 22 8:17 / /run/media/me/USB\\040STICK rw shared:5 - exfat /dev/sdb1 rw",
  "34 22 0:50 / /home/me/Cloud rw shared:6 - fuse.rclone drive: rw",
  "35 22 0:51 / /tmp rw shared:7 - tmpfs tmpfs rw",
  "36 22 0:52 / /run/user/1000/doc rw shared:8 - fuse.portal portal rw",
].join("\n");

const fakeStatfs = sizes => async p => {
  const s = sizes[p];
  if (!s) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return { bsize: 4096, blocks: s.total / 4096, bavail: s.free / 4096, bfree: s.free / 4096, type: 0 };
};

async function procRootWith(mountinfo) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-storage-"));
  await fs.promises.mkdir(path.join(root, "self"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "pressure"));
  await Promise.all([
    fs.promises.writeFile(path.join(root, "self", "mountinfo"), mountinfo),
    fs.promises.writeFile(path.join(root, "stat"), "cpu  10 0 5 100 0 0 0 0\n"),
    fs.promises.writeFile(path.join(root, "meminfo"), "MemTotal: 1000 kB\nMemAvailable: 600 kB\n"),
    fs.promises.writeFile(path.join(root, "uptime"), "1 1\n"),
    fs.promises.writeFile(path.join(root, "loadavg"), "0 0 0 1/1 1\n"),
  ]);
  return root;
}

test("metrics disk capacity is the /var data pool from the storage model, never statfs('/')", async () => {
  const root = await procRootWith(MOUNTINFO);
  const statfs = fakeStatfs({ "/": { total: 6 * GiB, free: 0 }, "/var": { total: 200 * GiB, free: 50 * GiB } });
  const emissions = [];
  const service = new SystemMetricsService({ io: { emit: (...a) => emissions.push(a) } }, { procRoot: root, sysRoot: root, statfs });
  service._initPowerMonitor = async () => {};
  await service.initialize();
  const snapshot = await service.sampleNow({ maxAgeMs: 0 });
  assert.equal(snapshot.summary.disk.path, "/var");
  assert.equal(snapshot.summary.disk.totalBytes, 200 * GiB, "panel/Resources measured the read-only root");
  assert.equal(snapshot.summary.disk.availableBytes, 50 * GiB);
  assert.equal(snapshot.storage.data.fsType, "btrfs");
  assert.deepEqual(snapshot.storage.volumes.map(v => v.kind), ["data", "boot", "removable", "remote"]);
  assert.ok(emissions.some(([name]) => name === "system-storage-changed"), "storage changes are pushed to subscribers");
  await service.destroy();
  await fs.promises.rm(root, { recursive: true, force: true });
});

test("no synchronous or duplicate free-space reads on the session's paths", () => {
  const metrics = fs.readFileSync(path.join(here, "../src/server/services/SystemMetricsService.js"), "utf8");
  assert.doesNotMatch(metrics, /statfsSync|existsSync/u, "sync I/O on the metrics hot path");
  const roots = [
    "subsystems/web-runtime/apps/system-ui-server/src/server",
    "subsystems/web-runtime/apps/machines/src/server",
    "subsystems/web-runtime/apps/installer/src/server",
  ];
  const offenders = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "vendor") walk(file); continue; }
      if (!/\.m?js$/u.test(entry.name) || /\.transpiled\.|generated/u.test(entry.name) || entry.name === "storage-space.js") continue;
      // Asking only for the kind of file system is no free-space read.
      const code = fs.readFileSync(file, "utf8").replace(/\(await fsp\.statfs\([^()]*\)\)\.type\b/gu, "");
      if (/\bstatfs(?:Sync)?\s*\(|\.statfs\s*\(/u.test(code)) offenders.push(path.relative(repo, file));
    }
  };
  for (const r of roots) walk(path.join(repo, r));
  assert.deepEqual(offenders, [], "free space measured outside helpers/storage-space.js");
});

test("the JS threshold and the root-side valve's threshold are the same", async () => {
  const lib = path.join(repo, "mkosi.extra/usr/lib/appmage");
  const { stdout } = await promisify(execFile)("python3", ["-I", "-c",
    `import sys; sys.path.insert(0, ${JSON.stringify(lib)}); import appmage_cache_policy as p; print(p.LOW_SPACE_FLOOR, p.LOW_SPACE_FRACTION, p.low_space_threshold(10 * 1024 ** 3))`]);
  const [floor, fraction, tenGiB] = stdout.trim().split(" ").map(Number);
  assert.equal(floor, LOW_SPACE_FLOOR_BYTES);
  assert.equal(fraction, LOW_SPACE_FRACTION);
  assert.equal(tenGiB, lowSpaceThreshold(10 * GiB));
  assert.equal(lowSpaceThreshold(500 * GiB), 2 * GiB);
  assert.equal(isLowSpace({ totalBytes: 10 * GiB, availableBytes: 0.4 * GiB }), true);
  assert.equal(isLowSpace({ totalBytes: 10 * GiB, availableBytes: 0.6 * GiB }), false);
});

test("freeSpaceAt measures the nearest existing parent only when asked", async () => {
  const statfs = fakeStatfs({ "/var/lib": { total: 100 * GiB, free: GiB } });
  const at = await freeSpaceAt("/var/lib/new/deeper", { statfs, nearestExisting: true });
  assert.equal(at.probe, "/var/lib");
  assert.equal(at.availableBytes, GiB);
  assert.equal(at.usedBytes, 99 * GiB);
  assert.equal(at.low, true);
  await assert.rejects(freeSpaceAt("/var/lib/new", { statfs }), /ENOENT/);
});

test("volume selection: data first, ESP only when mounted (never autofs), removable and remote drives", () => {
  const volumes = selectVolumes(parseMountinfo(MOUNTINFO));
  assert.deepEqual(volumes.map(v => [v.kind, v.path]), [
    ["data", "/var"], ["boot", "/efi"], ["removable", "/run/media/me/USB STICK"], ["remote", "/home/me/Cloud"],
  ]);
  assert.equal(selectVolumes(parseMountinfo("22 1 8:2 / / rw - ext4 /dev/sda2 rw"))[0].mountPoint, "/", "dev image: /var on the root");
});

test("storage monitor tells only meaningful changes, and a hung network mount is never asked twice", async () => {
  const root = await procRootWith(MOUNTINFO);
  let free = 50 * GiB, remoteCalls = 0;
  const statfs = async p => {
    if (p === "/home/me/Cloud") { remoteCalls += 1; return new Promise(() => {}); }
    return { bsize: 4096, blocks: (200 * GiB) / 4096, bavail: (p === "/var" ? free : 10 * GiB) / 4096 };
  };
  const monitor = new StorageMonitor({ procRoot: root, statfs });
  const seen = [];
  monitor.onChange(m => seen.push(m));
  const timedOut = Date.now();
  const first = await monitor.refresh();
  assert.ok(Date.now() - timedOut < 4000, "a hung remote mount held the model");
  assert.equal(first.volumes.find(v => v.kind === "remote").unavailable, "ETIMEDOUT");
  free -= 1024 * 1024;           // 1 MiB: not worth telling
  await monitor.refresh();
  assert.equal(seen.length, 1);
  free = GiB;                    // under the threshold: low flips
  const low = await monitor.refresh();
  assert.equal(seen.length, 2);
  assert.equal(low.lowSpace.low, true);
  assert.equal(remoteCalls, 1, "a pending statfs on a hung mount was started again");
  monitor.stop();
  await fs.promises.rm(root, { recursive: true, force: true });
});

test("one low-disk notice: shown once when low, taken away when space is back", async () => {
  const added = [], dismissed = [];
  let listener;
  const notifications = { notifications: [], addNotification: async n => { added.push(n); notifications.notifications.push(n); }, dismissNotification: id => dismissed.push(id) };
  const metrics = { onStorage: cb => { listener = cb; return () => {}; }, getStorage: async () => ({ lowSpace: { low: false } }) };
  const notice = new LowSpaceNotice({ metrics, notifications, translate: async () => (k, v) => k.replace("{size}", v?.size ?? "") }).start();
  await new Promise(resolve => setImmediate(resolve));   // the first read at start: not low
  const low = { lowSpace: { low: true }, data: { availableBytes: GiB } };
  await notice.accept(low); await notice.accept(low);
  assert.equal(added.length, 1);
  assert.equal(added[0].id, LOW_SPACE_NOTICE_ID);
  assert.match(added[0].text, /1\.0 GiB/u);
  await notice.accept({ lowSpace: { low: false } });
  assert.deepEqual(dismissed, [LOW_SPACE_NOTICE_ID]);
  assert.equal(typeof listener, "function");
  notice.stop();
});
