// A move to a cloud drive, against a real rclone mount with the options of appmage-storage-drive and a WebDAV server on this
// computer. rclone answers "yes" to a sync while a file is only in its cache, so the original stays until the service has it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

process.env.APPMAGE_TEST_ENV = "1";
const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const helperPath = process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = path.join(repo, "mkosi.extra/usr/lib/appmage/appmage-file-entry.py");
const { transferControls, transferEntries } = await import("../src/server/helpers/background-file-transfer.js");
const { publishEntry, verifyEntries } = await import("../src/server/helpers/file-entry-publication.js");
const { moveEntry } = await import("../src/server/services/FileManagerService.js");
const { cloudDriveOf, onRclone, waitForUploads } = await import("../src/server/helpers/cloud-drive.js").catch(() => ({}));

const { UploadSessions } = await import("../src/server/helpers/upload-sessions.js");
const { default: FileManagerRpc } = await import("../src/server/rpc/FileManagerRpc.js");

const works = ["rclone", "fusermount3"].every((name) => spawnSync("which", [name]).status === 0) && existsSync("/dev/fuse");
const run = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (check, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return true; return false; };
const there = (file) => stat(file).then(() => true, () => false);

let root, remote, drive, socket, port, server, mount, disk;
const startServer = async () => {
  server = spawn("rclone", ["serve", "webdav", remote, "--addr", `127.0.0.1:${port}`], { stdio: "ignore" });
  await until(() => new Promise((done) => { const s = net.connect(port, "127.0.0.1", () => { s.destroy(); done(true); }).once("error", () => done(false)); }));
};
const stopServer = () => new Promise((done) => { if (!server) return done(); server.once("exit", done); server.kill(); server = null; });
const startMount = async () => {
  await rm(socket, { force: true });
  mount = spawn("rclone", ["mount", "remote:", drive, "--config", path.join(root, "r.conf"), "--vfs-cache-mode", "full", "--cache-dir", path.join(root, "cache"), "--dir-cache-time", "1m", "--poll-interval", "0",
    "--dir-perms", "0700", "--file-perms", "0600", "--umask", "077", "--rc", "--rc-no-auth", "--rc-addr", `unix://${socket}`], { stdio: "ignore" });
  if (!await until(async () => (await readFile("/proc/self/mountinfo", "utf8")).includes(` ${drive} `))) throw new Error("rclone did not mount");
};
const killMount = async () => {
  if (mount) { const gone = new Promise((done) => mount.once("exit", done)); mount.kill("SIGKILL"); await gone; mount = null; }
  spawnSync("fusermount3", ["-uz", drive]);
};
beforeAll(async () => {
  if (!works) return;
  root = await mkdtemp(path.join(os.tmpdir(), "cloud-drive-"));
  [remote, drive, socket] = ["remote", "drive", "rc.sock"].map((name) => path.join(root, name));
  await mkdir(remote); await mkdir(drive);
  port = await new Promise((done) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port: free } = s.address(); s.close(() => done(free)); }); });
  await writeFile(path.join(root, "r.conf"), `[remote]\ntype = webdav\nurl = http://127.0.0.1:${port}\nvendor = other\n`);
  await startServer(); await startMount();
});
afterAll(async () => { if (!works) return; await killMount(); await stopServer(); await rm(root, { recursive: true, force: true }); });
beforeEach(async () => { disk = await mkdtemp(path.join(os.tmpdir(), "cloud-source-")); await mkdir(path.join(disk, "trip/day1"), { recursive: true }); await writeFile(path.join(disk, "trip/day1/a.jpg"), "picture"); await writeFile(path.join(disk, "trip/b.txt"), "text"); });
afterEach(async () => { await rm(disk, { recursive: true, force: true }); });

/** What Root1 answers, from the module it uses. */
const uploads = async (_id, items) => JSON.parse((await run("python3", ["-c", "import json,sys;sys.path.insert(0,sys.argv[1]);import importlib.util as u;s=u.spec_from_file_location('d',sys.argv[1]+'/appmage_storage_server/drive_uploads.py');d=u.module_from_spec(s);s.loader.exec_module(d);print(json.dumps(d.uploads(sys.argv[2],d.item_names(sys.argv[3]))))",
  path.join(repo, "mkosi.extra/usr/lib/appmage"), socket, JSON.stringify(items)])).stdout);
const move = (sources, options = {}) => transferEntries({
  sources, destinationDirectory: drive, move: true, publish: (from, to, o) => publishEntry(from, to, { ...o, helperPath }), verify: (at, digests, o) => verifyEntries(at, digests, { ...o, helperPath }),
  uploads, uploadWait: { drive: { driveId: "test", folder: "" }, sleep: () => sleep(50) }, ...options });
const real = works ? test : test.skip;

real("rclone says yes to a sync before anything is uploaded (why the rest is needed)", async () => {
  const handle = await open(path.join(drive, "early.txt"), "w");
  await handle.writeFile("x"); await handle.sync(); await handle.close();
  const folder = await open(drive, "r"); await folder.sync(); await folder.close();
  expect(await there(path.join(remote, "early.txt"))).toBe(false);
  expect(await onRclone(drive)).toBe(true);
  expect(await onRclone(disk)).toBe(false);
});

real("copy, rename and save on a cloud drive, and a taken name is refused", async () => {
  const trip = path.join(disk, "trip"), copied = async () => (await move([trip], { move: false, names: new Map([[trip, "copied"]]) })).results[0];
  expect(await copied()).toMatchObject({ state: "copied" });
  expect(await copied()).toMatchObject({ state: "failed", code: "TARGET_EXISTS" });
  expect((await readdir(drive)).filter((name) => name.endsWith(".part"))).toEqual([]);
  expect(await moveEntry(path.join(drive, "copied"), path.join(drive, "renamed"))).toMatchObject({ moved: true });
  expect(await readFile(path.join(drive, "renamed/b.txt"), "utf8")).toBe("text");
  await writeFile(path.join(drive, "x.txt"), "x"); await writeFile(path.join(drive, "y.txt"), "y");
  await expect(moveEntry(path.join(drive, "x.txt"), path.join(drive, "y.txt"))).rejects.toMatchObject({ code: "TARGET_EXISTS" });
  expect(await readFile(path.join(drive, "y.txt"), "utf8")).toBe("y");
  const both = await Promise.allSettled(["x.txt", "y.txt"].map((name) => moveEntry(path.join(drive, name), path.join(drive, "z.txt"))));
  expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]); // two windows, one name
}, 60_000);

/** A second drive whose service, like OneDrive, does not tell capitals apart. */
const alikeDrive = async (use) => {
  const at = (name) => path.join(root, `alike-${name}`), free = port + 1;
  await mkdir(at("remote")); await mkdir(at("drive")); await writeFile(path.join(at("remote"), "Report.pdf"), "old"); await writeFile(path.join(at("remote"), "caf\u00e9.txt"), "old");
  await writeFile(at("conf"), `[remote]\ntype = webdav\nurl = http://127.0.0.1:${free}\nvendor = other\n`);
  const service = spawn("rclone", ["serve", "webdav", at("remote"), "--addr", `127.0.0.1:${free}`, "--vfs-case-insensitive"], { stdio: "ignore" });
  let mounted;
  try {
    await until(() => new Promise((done) => { const s = net.connect(free, "127.0.0.1", () => { s.destroy(); done(true); }).once("error", () => done(false)); }));
    mounted = spawn("rclone", ["mount", "remote:", at("drive"), "--config", at("conf"), "--vfs-cache-mode", "writes", "--vfs-write-back", "500ms", "--cache-dir", at("cache")], { stdio: "ignore" });
    await until(async () => (await readFile("/proc/self/mountinfo", "utf8")).includes(` ${at("drive")} `));
    await use(at("drive"), at("remote"));
  } finally { mounted?.kill("SIGKILL"); spawnSync("fusermount3", ["-uz", at("drive")]); service.kill(); }
};

real("an app saves to a cloud drive: a new file, a taken name, the same file again, and in pieces", async () => {
  const rpc = Object.create(FileManagerRpc.prototype), sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  rpc.getServices = async () => ({ user: { home: root } });
  rpc.uploadSessions = new UploadSessions({ reserveBytes: 0 });
  const file = path.join(drive, "letter.txt"), save = (text, createOnly) => rpc.writeFileVerified({ filePath: file, contentBase64: Buffer.from(text).toString("base64"), expectedSha256: sha(text), createOnly });
  expect(await save("one", true)).toMatchObject({ success: true, bytes: 3 });
  await expect(save("two", true)).rejects.toMatchObject({ code: "FILE_EXISTS" });
  expect(await readFile(file, "utf8")).toBe("one");
  expect(await save("three", false)).toMatchObject({ success: true, bytes: 5 });
  const film = path.join(drive, "film.webm"), pieces = [Buffer.alloc(3 * 1024 * 1024, 1), Buffer.from("end")];
  const { uploadId } = await rpc.beginUpload({ filePath: film }, {});
  for (const [index, bytes] of pieces.entries()) await rpc.appendUpload({ uploadId, index, contentBase64: bytes.toString("base64"), chunkSha256: sha(bytes) }, {});
  expect(await there(film)).toBe(false);
  expect(await rpc.finishUpload({ uploadId }, {})).toMatchObject({ success: true, sha256: sha(Buffer.concat(pieces)) });
  expect(await until(async () => await readFile(path.join(remote, "letter.txt"), "utf8").catch(() => "") === "three" && await there(path.join(remote, "film.webm")))).toBe(true); // the service gets the last one
  expect((await readdir(drive)).filter((name) => name.startsWith(".appmage") || name.endsWith(".part") || name.includes(".tmp"))).toEqual([]);
}, 60_000);

real("a name that the service takes for another one's (capitals, the form of an accent) never replaces it", async () => {
  await alikeDrive(async (folder, service) => {
    const file = path.join(disk, "report.pdf"), accent = path.join(disk, "cafe\u0301.txt");
    await writeFile(file, "new"); await writeFile(accent, "new");
    for (const onConflict of ["refuse", "replace"]) {
      const { results, lookAgain } = await move([file, accent], { move: false, destinationDirectory: folder, onConflict });
      expect(lookAgain).toBe(true); // so the record of the copy stays
      expect(results[0]).toMatchObject({ state: "failed", code: "TARGET_EXISTS" });
      // The drive finds the other accent form, so the person was asked about it.
      expect(results[1]).toMatchObject(onConflict === "refuse" ? { state: "failed", code: "TARGET_EXISTS" } : { state: "copied" });
    }
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home: root } }); rpc.resolvePathSecurely = (_user, place) => place;
    await expect(rpc.createFile({ parentPath: folder, name: "REPORT.pdf" })).rejects.toThrow("File already exists");
    await expect(rpc.createDirectory({ parentPath: folder, name: "REPORT.pdf" })).rejects.toMatchObject({ code: "EEXIST" });
    await writeFile(path.join(folder, "mine.txt"), "mine");
    expect(await until(() => there(path.join(service, "mine.txt")))).toBe(true); // only then can the service lose it
    await sleep(500);
    expect(await moveEntry(path.join(folder, "mine.txt"), path.join(folder, "Mine.txt"))).toMatchObject({ moved: true }); // its own name
    // The refused copies' unfinished files can still arrive when they were being uploaded; the next start removes them.
    const has = async () => Object.fromEntries(await Promise.all((await readdir(service)).filter((name) => !name.startsWith(".appmage-transfer-")).map(async (name) => [name.normalize("NFC"), await readFile(path.join(service, name), "utf8").catch(() => null)])));
    const right = { "Mine.txt": "mine", "Report.pdf": "old", "caf\u00e9.txt": "new" };
    await until(async () => Bun.deepEquals(await has(), right));
    expect(await has()).toEqual(right);
  });
}, 60_000);

real("a change of capitals that stops half way says what the file is called now", async () => {
  const helperPath = path.join(root, "half.py"), file = path.join(drive, "half.txt");
  await writeFile(helperPath, `import os, sys, json
ok = sys.argv[3].endswith(".renaming")
if ok: os.rename(sys.argv[2], sys.argv[3])
print(json.dumps({"success": True} if ok else {"success": False, "code": "EIO"})); sys.exit(0 if ok else 1)
`);
  await writeFile(file, "text");
  await expect(publishEntry(file, path.join(drive, "Half.txt"), { helperPath })).rejects.toMatchObject({ code: "LEFT_RENAMED" });
  expect(await readFile(`${file}.renaming`, "utf8")).toBe("text");
});

test("what a slow drive did not get to is asked first the next time", async () => {
  if (!waitForUploads) return;
  const done = [], item = (name) => ({ name, files: 1, bytes: 1, uploaded: async () => { done.push(name); }, lost() {} });
  let rounds = 0;
  await waitForUploads(["slow", "b", "c"].map(item), { controls: { checkpoint: async () => {} }, sleep: async () => {}, ask: async (names) => {
    rounds += 1;
    const until = names.indexOf("slow"); // the service never gets past it, except when it is alone
    return Object.fromEntries(names.map((name, i) => [name, names.length === 1 || i < until ? { state: "uploaded", files: 1, bytes: 1 } : { state: "waiting" }]));
  } });
  expect(done).toEqual(["b", "c", "slow"]);
  expect(rounds).toBeLessThan(6);
});

real("a copy ends when it is on the drive, and says what the service does not have yet", async () => {
  const { results, uploading, lookAgain } = await move([path.join(disk, "trip")], { move: false, names: new Map([[path.join(disk, "trip"), "later"]]) });
  expect(results[0]).toMatchObject({ state: "copied" });
  expect(lookAgain).toBe(undefined);
  expect(uploading).toEqual({ drive: { driveId: "test", folder: "" }, items: [{ name: "later", files: 2, bytes: 11 }] });
});

test("the task says \"Copied, still uploading\" until the service has everything, and tells what it cannot confirm", async () => {
  const { default: TaskRunnerService } = await import("../src/server/services/TaskRunnerService.js");
  const run = async (answers) => {
    const told = [], texts = [], task = { status: "completed", metadata: { outcome: { total: 2, done: 2, failed: 0 } } };
    const service = Object.create(TaskRunnerService.prototype);
    Object.assign(service, { appServer: { getService: async () => ({ addNotification: async (note) => told.push(note.text) }) }, updateTask() { texts.push([task.message, task.metadata.outcome.uploading]); }, broadcastTasks() {} });
    await service.followUploads(task, { drive: { folder: "in" }, items: [{ name: "a", files: 1, bytes: 1 }, { name: "b", files: 2, bytes: 2 }] }, (key, v = {}) => key.replace(/\{(\w+)\}/gu, (_, k) => v[k]), { ask: answers, sleep: async () => {} });
    return { told, texts, task };
  };
  let asked = 0;
  const good = await run(async (names) => { asked += 1; return Object.fromEntries(names.map((name) => [name, asked < 3 ? { state: "waiting" } : { state: "uploaded", files: name === "in/a" ? 1 : 2, bytes: name === "in/a" ? 1 : 2 }])); });
  expect(good.texts).toEqual([["Copied, still uploading", 2], ["Items copied: 2", 0]]);
  expect(good.told).toEqual([]);
  const short = await run(async (names) => Object.fromEntries(names.map((name) => [name, { state: "uploaded", files: 1, bytes: 1 }]))); // "b" has two files, the service one
  expect(short.told).toEqual([expect.stringContaining('all of "b" is on the cloud drive')]);
  const silent = await run(async () => { throw new Error("no answer"); });
  expect([silent.task.message, silent.task.status, silent.told]).toEqual(["Copied, still uploading", "completed", []]);
});

test("two moves to one drive take turns with their questions", async () => {
  const { default: StorageAccountService } = await import("../src/server/services/StorageAccountService.js");
  const service = Object.create(StorageAccountService.prototype);
  let running = 0, most = 0;
  service.askDriveUploads = async (_id, items) => { most = Math.max(most, running += 1); await sleep(20); running -= 1; if (items[0] === "bad") throw new Error("no answer"); return items; };
  const answers = await Promise.allSettled([service.driveUploads("d", ["a"]), service.driveUploads("d", ["bad"]), service.driveUploads("d", ["c"])]);
  expect(answers.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(most).toBe(1);
});

real("a folder and a file are moved: each original goes only when the service has its copy", async () => {
  const file = path.join(disk, "one.txt"), phases = new Set();
  await writeFile(file, "one");
  const seen = [];
  const asked = async (id, items) => { const said = await uploads(id, items); for (const [name, { state }] of Object.entries(said)) seen.push([name, state, await there(path.join(disk, name))]); return said; };
  const { results } = await move([path.join(disk, "trip"), file], { uploads: asked, onProgress: ({ phase }) => phases.add(phase) });
  expect(results).toMatchObject([{ state: "moved", code: null }, { state: "moved", code: null }]);
  expect([await there(path.join(disk, "trip")), await there(file)]).toEqual([false, false]);
  expect(await readFile(path.join(remote, "trip/day1/a.jpg"), "utf8")).toBe("picture");
  expect(await readFile(path.join(remote, "one.txt"), "utf8")).toBe("one");
  expect(phases.has("uploading")).toBe(true);
  expect(seen.some(([, state]) => state === "waiting")).toBe(true);
  expect(seen.every(([, , original]) => original)).toBe(true); // never gone before the answer
}, 60_000);

real("without the network the original stays; after a restart of the drive the upload goes on by itself", async () => {
  await readdir(drive); // a listing the drive knows, as when it is open in Files; without one a write is refused
  await stopServer();
  let cancelled = false;
  const controls = transferControls({ isCancelled: () => cancelled });
  const source = path.join(disk, "one.txt");
  await writeFile(source, "offline");
  // the folder listing of the drive has to be known, as it is while the drive is open in Files
  const answers = [];
  const running = move([source], { controls, names: new Map([[source, "offline.txt"]]), uploads: async (id, items) => { const said = await uploads(id, items).catch(() => null); answers.push(said); if (answers.length > 3) cancelled = true; return said; } });
  const { results } = await running;
  expect(results).toMatchObject([{ state: "copied-source-kept", code: "UPLOAD_PENDING" }]);
  expect(await readFile(source, "utf8")).toBe("offline");
  await killMount();
  await startServer(); await startMount();
  expect(await until(() => there(path.join(remote, "offline.txt")))).toBe(true);
}, 90_000);

real("one file moved at once keeps its original: nobody waits for the upload there", async () => {
  const source = path.join(disk, "now.txt");
  await writeFile(source, "now");
  await expect(moveEntry(source, path.join(drive, "now.txt"))).rejects.toMatchObject({ code: "SOURCE_KEPT" });
  expect(await readFile(source, "utf8")).toBe("now");
});

real("no answer, a damaged upload or a changed original: the original stays", async () => {
  const cases = [
    [async () => null, "UPLOAD_PENDING"],
    [async () => { throw new Error("the drive was turned off"); }, "UPLOAD_PENDING"],
    [async (_id, items) => Object.fromEntries(items.map((name) => [name, { state: "uploaded", files: 2, bytes: 3 }])), "UPLOAD_FAILED"],
    [async (_id, items) => Object.fromEntries(items.map((name) => [name, { state: "missing" }])), "UPLOAD_FAILED"],
    [async (_id, items) => { await writeFile(path.join(disk, "trip/b.txt"), "changed"); await utimes(path.join(disk, "trip/b.txt"), 1, 1); return Object.fromEntries(items.map((name) => [name, { state: "uploaded", files: 2, bytes: 11 }])); }, "SOURCE_CHANGED"],
  ];
  for (const [index, [answer, code]] of cases.entries()) {
    const { results } = await move([path.join(disk, "trip")], { names: new Map([[path.join(disk, "trip"), `case${index}`]]), uploads: answer, uploadWait: { drive: { driveId: "test", folder: "" }, sleep: async () => {} } });
    expect(results).toMatchObject([{ state: "copied-source-kept", code }]);
    expect((await readdir(path.join(disk, "trip"))).sort()).toEqual(["b.txt", "day1"]);
  }
  // a person's own rclone mount, which nobody can ask
  const { results } = await move([path.join(disk, "trip")], { names: new Map([[path.join(disk, "trip"), "own"]]), uploadWait: {} });
  expect(results).toMatchObject([{ state: "copied-source-kept", code: "UPLOAD_PENDING" }]);
}, 60_000);

test("which drive a folder belongs to: only the caller's own", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  expect(cloudDriveOf(`/run/appmage/cloud-drives/1000/${id}/a/b`, 1000)).toEqual({ driveId: id, folder: "a/b" });
  expect(cloudDriveOf(`/run/appmage/cloud-drives/1000/${id}`, 1000)).toEqual({ driveId: id, folder: "" });
  expect(cloudDriveOf(`/run/appmage/cloud-drives/1001/${id}`, 1000)).toBe(null);
  expect(cloudDriveOf("/home/me", 1000)).toBe(null);
});

test("the wait ends after a day, and many items are asked in groups", async () => {
  let time = 0; const asked = [], left = new Set();
  const item = (name) => ({ name, files: 1, bytes: 1, uploaded: async () => { left.delete(name); }, lost() {} });
  const items = Array.from({ length: 120 }, (_, i) => `f${i}`); items.forEach((name) => left.add(name));
  await waitForUploads(items.map(item), { folder: "in", controls: { checkpoint: async () => {} }, now: () => time, sleep: async (ms) => { time += ms; },
    ask: async (paths) => { asked.push(paths.length); return Object.fromEntries(paths.map((at) => [at, at === "in/f7" ? { state: "waiting" } : { state: "uploaded", files: 1, bytes: 1 }])); } });
  expect([...left]).toEqual(["f7"]);
  expect(Math.max(...asked)).toBe(50);
  expect(time).toBeGreaterThanOrEqual(24 * 3600_000);
});
