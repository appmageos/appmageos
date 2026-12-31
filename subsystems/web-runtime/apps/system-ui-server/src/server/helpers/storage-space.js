// One resource monitor, storage part (system-monitor-widgets.md, One resource monitor). Every free-space figure in the
// session comes from here:
//   - StorageMonitor: the volumes that matter (the /var data pool, the ESP, mounted removable
//     and remote drives), measured asynchronously, cached, and pushed to subscribers. Owned by
//     SystemMetricsService; the panel, Resources, the remote-desktop heartbeat, Settings ›
//     Storage, the low-space notification and the Assistant read it there.
//   - freeSpaceAt(path): a fresh measurement of one exact path just before a write (App Center
//     install target, Box admission, uploads, SQLite VACUUM, live-media downloads). Admission
//     checks use this one function, never their own statfs arithmetic.
//   - The one low-space threshold. The root-side safety valve (appmage_cache_policy.py
//     LOW_SPACE_FLOOR / LOW_SPACE_FRACTION) keeps the identical values; a test asserts it.
import { readFile, statfs as fsStatfs } from "node:fs/promises";
import path from "node:path";

/** Low when free space is under min(LOW_SPACE_FLOOR_BYTES, LOW_SPACE_FRACTION of the volume). */
export const LOW_SPACE_FLOOR_BYTES = 2 * 1024 ** 3;
export const LOW_SPACE_FRACTION = 0.05;
/** Where people's files, apps, Boxes and caches live (EROFS / is read-only on installed images). */
export const DATA_PATH = "/var";
export const STORAGE_REFRESH_MS = 30_000;
const REMOTE_TIMEOUT_MS = 2_000;
const MAX_VOLUMES = 16;

const REMOVABLE_ROOTS = ["/run/media/", "/media/", "/mnt/"];
const LOCAL_FS = new Set(["ext2", "ext3", "ext4", "btrfs", "xfs", "f2fs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "iso9660", "udf", "hfsplus"]);
const REMOTE_FS = new Set(["nfs", "nfs4", "cifs", "smb3", "fuse.rclone", "fuse.sshfs", "fuse.s3fs", "fuse.gcsfuse", "davfs", "fuse.davfs"]);
const BOOT_MOUNTS = new Set(["/efi", "/boot", "/boot/efi"]);

export function lowSpaceThreshold(totalBytes) {
  return Math.min(LOW_SPACE_FLOOR_BYTES, Math.floor(Math.max(0, Number(totalBytes) || 0) * LOW_SPACE_FRACTION));
}

export function isLowSpace({ totalBytes, availableBytes } = {}) {
  return totalBytes > 0 && Number.isFinite(availableBytes) && availableBytes < lowSpaceThreshold(totalBytes);
}

/**
 * {totalBytes, usedBytes, availableBytes} from a statfs answer. availableBytes is what this
 * account can write (bavail); usedBytes = total - available, so used + free always adds up and
 * reserved blocks count as used (nobody here can write them).
 */
export function spaceFromStatfs(st) {
  const block = Number(st?.bsize) || 0;
  const totalBytes = Number(st?.blocks) * block;
  const availableBytes = Number(st?.bavail) * block;
  if (!(block > 0) || !Number.isFinite(totalBytes) || !Number.isFinite(availableBytes)) throw Object.assign(new Error("Free space unknown"), { code: "SPACE_UNKNOWN" });
  return { totalBytes, usedBytes: Math.max(0, totalBytes - availableBytes), availableBytes };
}

/**
 * Free space at an exact path, measured now (admission checks just before a write).
 * nearestExisting: a target folder not created yet is measured at its nearest existing parent,
 * never created here. Returns {path, probe, totalBytes, usedBytes, availableBytes, thresholdBytes, low}.
 */
export async function freeSpaceAt(target, { statfs = fsStatfs, nearestExisting = false } = {}) {
  let probe = String(target || "");
  if (!probe) throw Object.assign(new Error("No path to measure"), { code: "SPACE_UNKNOWN" });
  for (;;) {
    try {
      const space = spaceFromStatfs(await statfs(probe));
      return { path: target, probe, ...space, thresholdBytes: lowSpaceThreshold(space.totalBytes), low: isLowSpace(space) };
    } catch (error) {
      const parent = path.dirname(probe);
      if (!nearestExisting || error?.code !== "ENOENT" || parent === probe) throw error;
      probe = parent;
    }
  }
}

/** The kernel's number for the file system type at a path (statfs f_type), 0 when it is not known. */
export async function fileSystemType(target, { statfs = fsStatfs } = {}) {
  return Number((await statfs(target).catch(() => null))?.type ?? 0);
}

function unescapeMount(value) {
  return String(value).replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/** /proc/self/mountinfo rows: {id, device, root, mountPoint, fsType, source}. `root`: the part of the disk that is shown there. */
export function parseMountinfo(text = "") {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const dash = line.indexOf(" - ");
    if (dash < 0) continue;
    const left = line.slice(0, dash).split(" ");
    const right = line.slice(dash + 3).split(" ");
    if (left.length < 5 || right.length < 2) continue;
    rows.push({ id: left[0], device: left[2], root: unescapeMount(left[3]), mountPoint: unescapeMount(left[4]), fsType: right[0], source: unescapeMount(right[1]) });
  }
  return rows;
}

/** The mount that an open folder ("/proc/self/fd/N") is on, with all mounts: {mount, mounts}. Read from the open folder, so nothing mounted since changes it. */
export async function mountOf(view) {
  const [info, text] = await Promise.all([readFile(view.replace("/fd/", "/fdinfo/"), "utf8"), readFile("/proc/self/mountinfo", "utf8")]);
  const id = /^mnt_id:\s*(\d+)/mu.exec(info)?.[1], mounts = parseMountinfo(text);
  return { mount: mounts.find((row) => row.id === id) || null, mounts };
}

/** Where the system mounts the disks that a person plugs in: a folder per account (appmage_disk_server, removable_mount). */
export const personalDisks = (uid = process.getuid?.()) => `/run/media/appmage/${uid}`;
const WRITABLE_DISKS = new Set(["ext2", "ext3", "ext4", "btrfs", "xfs", "f2fs", "vfat", "exfat", "ntfs", "ntfs3"]);

/**
 * Is this mount a whole disk of the person's own, plugged in and mounted by the system? A bind mount of something else, the
 * system's disk under another name, a network folder and a FUSE file system are not.
 */
export function isPersonalDisk(mount, mounts, folder = personalDisks()) {
  if (!mount || !mount.mountPoint.startsWith(`${folder}/`) || mount.root !== "/" || !WRITABLE_DISKS.has(mount.fsType) || !mount.source.startsWith("/dev/")) return false;
  const system = mounts.filter((row) => ["/", "/usr", "/var", "/home", "/var/home", "/etc", ...BOOT_MOUNTS].includes(row.mountPoint));
  return !system.some((row) => row.device === mount.device || row.source === mount.source);
}

/** The volumes to measure, from mountinfo rows: data first, then boot, removable, remote. */
export function selectVolumes(rows, dataPath = DATA_PATH) {
  const holding = rows.filter(row => dataPath === row.mountPoint || dataPath.startsWith(row.mountPoint === "/" ? "/" : `${row.mountPoint}/`))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
  const volumes = [{ id: "data", kind: "data", path: dataPath, mountPoint: holding?.mountPoint || "/", fsType: holding?.fsType || null }];
  const seen = new Set();
  for (const row of rows) {
    let kind = null;
    // Automount points (autofs) are never measured: a statfs would mount the ESP or a drive.
    if (row.fsType === "vfat" && BOOT_MOUNTS.has(row.mountPoint)) kind = "boot";
    else if (REMOTE_FS.has(row.fsType)) kind = "remote";
    else if (LOCAL_FS.has(row.fsType) && REMOVABLE_ROOTS.some(root => row.mountPoint.startsWith(root))) kind = "removable";
    if (!kind) continue;
    const key = `${kind}:${row.fsType}:${row.source}:${row.device}`;
    if (seen.has(key)) continue;   // the same drive bind-mounted twice
    seen.add(key);
    volumes.push({ id: `${kind}:${row.mountPoint}`, kind, path: row.mountPoint, mountPoint: row.mountPoint, fsType: row.fsType,
      name: kind === "boot" ? "EFI" : path.basename(row.mountPoint) || row.mountPoint });
    if (volumes.length >= MAX_VOLUMES) break;
  }
  const order = { data: 0, boot: 1, removable: 2, remote: 3 };
  return volumes.sort((a, b) => order[a.kind] - order[b.kind]);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * The cached storage model. refresh() measures every volume (async, bounded); a change worth
 * telling (a volume came or went, the low state flipped, or free space moved by more than
 * max(64 MiB, 0.5 %)) goes to every listener. A network mount that does not answer is never
 * asked again while its previous statfs is still pending (no thread-pool pile-up).
 */
export class StorageMonitor {
  constructor({ procRoot = "/proc", statfs = fsStatfs, refreshMs = STORAGE_REFRESH_MS, dataPath = DATA_PATH, dataOnly = false, log = null } = {}) {
    this.procRoot = procRoot;
    this.statfs = statfs;
    this.refreshMs = refreshMs;
    this.dataPath = dataPath;
    this.dataOnly = dataOnly; // only the data pool: no drives, no network mounts
    this.log = log;
    this.model = null;
    this.generation = 0;
    this.listeners = new Set();
    this.pending = new Map();
    this.timer = null;
    this.refreshing = null;
    this.lastSignature = null;
  }

  start() {
    if (this.timer) return this;
    const loop = () => { this.refresh().catch(() => {}).finally(() => { if (this.timer) { this.timer = setTimeout(loop, this.refreshMs); this.timer.unref?.(); } }); };
    this.timer = setTimeout(loop, 0);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The model, measured again when older than maxAgeMs. */
  async get({ maxAgeMs = this.refreshMs } = {}) {
    if (this.model && Date.now() - this.model.updatedAt <= maxAgeMs) return this.model;
    return this.refresh();
  }

  measure(volume) {
    const previous = this.pending.get(volume.path);
    if (previous) return previous;
    const run = this.statfs(volume.path).then(spaceFromStatfs).finally(() => this.pending.delete(volume.path));
    this.pending.set(volume.path, run);
    return run;
  }

  refresh() {
    this.refreshing ||= this._refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async _refresh() {
    const mountinfo = await readFile(`${this.procRoot}/self/mountinfo`, "utf8").catch(() => "");
    const chosen = selectVolumes(parseMountinfo(mountinfo), this.dataPath).filter(volume => !this.dataOnly || volume.kind === "data");
    const volumes = await Promise.all(chosen.map(async volume => {
      try {
        // A network mount whose last statfs never answered is reported stale, not waited for again.
        if (volume.kind === "remote" && this.pending.has(volume.path)) throw Object.assign(new Error("still pending"), { code: "ETIMEDOUT" });
        const space = await withTimeout(this.measure(volume), volume.kind === "remote" ? REMOTE_TIMEOUT_MS : REMOTE_TIMEOUT_MS * 5);
        return { ...volume, ...space, percentUsed: space.totalBytes ? Math.round(space.usedBytes / space.totalBytes * 1000) / 10 : 0 };
      } catch (error) {
        const kept = this.model?.volumes?.find(item => item.id === volume.id && item.totalBytes != null);
        return kept ? { ...kept, stale: true } : { ...volume, totalBytes: null, usedBytes: null, availableBytes: null, percentUsed: null, unavailable: error?.code || "unknown" };
      }
    }));
    const data = volumes[0]?.totalBytes != null ? volumes[0] : null;
    const thresholdBytes = data ? lowSpaceThreshold(data.totalBytes) : null;
    const low = Boolean(data && isLowSpace(data));
    const model = {
      updatedAt: Date.now(), generation: this.generation,
      lowSpace: { floorBytes: LOW_SPACE_FLOOR_BYTES, fraction: LOW_SPACE_FRACTION, thresholdBytes, low },
      data, volumes,
    };
    const signature = JSON.stringify([low, volumes.map(v => [v.id, v.totalBytes == null ? null : Math.round((v.availableBytes || 0) / Math.max(64 * 1024 ** 2, (v.totalBytes || 0) * 0.005))])]);
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      model.generation = ++this.generation;
      this.model = model;
      for (const listener of [...this.listeners]) {
        try { listener(model); } catch (error) { this.log?.warn?.("Storage listener failed", { error: error?.message }); }
      }
    } else {
      this.model = model;
    }
    return this.model;
  }
}
