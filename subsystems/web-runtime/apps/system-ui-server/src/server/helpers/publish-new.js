// Puts finished bytes under their final name, on every kind of disk (FAT and exFAT have no hard links).
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import path from "node:path";
import { publishEntry } from "./file-entry-publication.js";
import { onRclone } from "./cloud-drive.js";
import { fileSystemType } from "./storage-space.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]);
const NO_SYNC = new Set(["EACCES", "EPERM", "EINVAL", "ENXIO", "ENOTSUP", "EOPNOTSUPP"]); // not a disk error: a pipe, a file or folder its owner may not read, a network disk that cannot do it
const NO_RENAME = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Gives `temporary` the name `target` in the same folder and never replaces what has that name (EEXIST, also for a
 * link). Both ways are atomic: a hard link, or on a disk without hard links a rename that refuses a taken name.
 * After the hard link `temporary` still exists and is the caller's to remove; after the rename it is gone.
 */
export async function publishNew(temporary, target, { linkFile = link, publish = publishEntry } = {}) {
  try { return await linkFile(temporary, target); } catch (error) { if (!NO_LINKS.has(error?.code)) throw error; }
  try { await publish(temporary, target, { onConflict: "refuse" }); }
  catch (error) {
    if (error?.code === "TARGET_EXISTS") throw Object.assign(error, { code: "EEXIST" });
    if (NO_RENAME.has(error?.code)) throw Object.assign(error, { code: "EOPNOTSUPP" });
    throw error;
  }
}

/**
 * Waits until an entry that was just renamed or linked to `target` is on the disk under that name. The entry comes
 * first: FAT keeps a file's size and place in its folder entry, and syncing only the folder writes that entry empty.
 * A folder that cannot be synced is no failure. But with `sure` (the source is given up next) the whole disk is
 * written out then, and where that proves nothing (not one of LOCAL_DISKS) or fails, it is an error.
 */
export async function syncPublished(target, { sure = false, run = spawn } = {}) {
  const link = (await lstat(target)).isSymbolicLink();
  const entry = link || await syncIfPossible(target, ENTRY);
  const folder = await syncIfPossible(`${path.dirname(target)}/.`, constants.O_DIRECTORY);
  if (!sure) return;
  const type = await fileSystemType(path.dirname(target)); // 0: not known, so nothing is confirmed
  // rclone says yes to a sync while the file is only in its cache
  if (type && entry && folder && !(type === FUSE && await onRclone(path.dirname(target)))) return;
  if (LOCAL_DISKS.has(type)) for (const [place, flags] of [...(link ? [] : [[target, ENTRY]]), [`${path.dirname(target)}/.`, constants.O_DIRECTORY]]) {
    if (await syncDisk(place, flags, run)) return;
  }
  throw Object.assign(new Error("The disk cannot confirm what was written"), { code: "SYNC_UNAVAILABLE" });
}

/**
 * The same for many entries that were renamed into one folder, all at once. Where the folder entry holds a file's size
 * (`wholeDisk`: FAT, exFAT, or not known) syncing the folder is not enough, so its disk is written out.
 */
export async function syncRenamed(folder, { wholeDisk = false, run = spawn } = {}) {
  await (wholeDisk ? syncDisk(`${folder}/.`, constants.O_DIRECTORY, run) : syncIfPossible(`${folder}/.`, constants.O_DIRECTORY));
}

// ext, btrfs, xfs, f2fs, FAT, exFAT, ntfs3, tmpfs, overlay (the live session), ZFS: writing these out covers every name. A network disk says yes without asking its server.
const LOCAL_DISKS = new Set([0xEF53, 0x9123683E, 0x58465342, 0xF2F52010, 0x4D44, 0x2011BAB0, 0x7366746E, 0x01021994, 0x794C7630, 0x2FC12FC1]);
const FUSE = 0x65735546;
const ENTRY = constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** false: it cannot be synced, which is no disk error */
const syncIfPossible = (place, flags) => syncEntry(place, constants.O_RDONLY | flags).then(() => true, (error) => { if (NO_SYNC.has(error?.code)) return false; throw error; });

/** Writes out the whole disk `place` is on; false when it cannot be opened. */
async function syncDisk(place, flags, run) {
  let handle;
  try { handle = await open(place, constants.O_RDONLY | flags); }
  catch (error) { if (NO_SYNC.has(error?.code)) return false; throw error; }
  try {
    const code = await new Promise((resolve, reject) => {
      run("sync", ["--file-system", "/proc/self/fd/3"], { env: childEnvironment(), stdio: ["ignore", "ignore", "ignore", handle.fd] }).once("error", reject).once("close", resolve);
    });
    if (code !== 0) throw Object.assign(new Error("The disk did not confirm what was written"), { code: "EIO" });
    return true;
  } finally { await handle.close(); }
}

export async function syncEntry(place, flags = constants.O_RDONLY) {
  const handle = await open(place, flags);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** removes the temporary name that a hard link leaves; a rename left none */
export async function dropTemporary(temporary) {
  await unlink(temporary).catch((error) => { if (error?.code !== "ENOENT") throw error; });
}
