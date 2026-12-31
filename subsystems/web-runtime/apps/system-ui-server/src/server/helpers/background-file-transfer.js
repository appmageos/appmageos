import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileSystemType, freeSpaceAt } from "./storage-space.js";
import { verifyEntries } from "./file-entry-publication.js";
import { syncPublished, syncRenamed } from "./publish-new.js";
import { cloudDriveOf, onRclone, waitForUploads } from "./cloud-drive.js";
import { FolderTree, OpenPlaces, inodeNumbers, removeTree } from "./open-places.js";
import { withRenames } from "./rename-helper.js";

const fsp = fs.promises;
const CHUNK = 256 * 1024;
const MAX_ENTRIES = 200_000;
const MAX_SOURCES = 5000;
// Data is flushed as it is written, in steps of about FLUSH_TARGET_MS on this disk. Without this a copy to a slow stick
// ran to 99 % at memory speed, then stood still for minutes in one final flush that nothing could cancel.
const FLUSH_MIN = 1024 * 1024;
const FLUSH_MAX = 64 * 1024 * 1024;
const FLUSH_TARGET_MS = 700;
/** Hidden name of a copy that is still being written. `tag` is one transfer, so its leftovers can be found again. */
export const stageName = (tag, index) => `.appmage-transfer-${tag}-${index === "" ? "" : `${index}.part`}`;

// statfs magic numbers.
const FAT = 0x4d44, EXFAT = 0x2011bab0, FUSE = 0x65735546, NTFS = 0x5346544e, NTFS3 = 0x7366746e;
const NO_UNIX_MODES = new Set([FAT, EXFAT, FUSE, NTFS, NTFS3]);
const FAT_MAX_FILE = 4 * 1024 ** 3 - 1;
const fsType = target => fileSystemType(target, { statfs: fsp.statfs });

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const sourceChanged = (extra = {}) => fail("SOURCE_CHANGED", "A folder in the source was changed while it was being transferred", extra);
const identity = info => ({ dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode });
// (ino is null where inode numbers do not stay)
const sameNumber = (left, right) => left.ino === null || right.ino === null || left.ino === right.ino;
// device and inode make an entry unique; size and mtime say it was not rewritten
const sameIdentity = (left, right) => left.dev === right.dev && sameNumber(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs;

/** Control surface the worker polls: cancellation is checked at every chunk and entry, pause blocks (bounded polling). */
export function transferControls({ isCancelled = () => false, isPaused = () => false, pollMs = 100, onCommit = () => {} } = {}) {
  return {
    cancelled: () => isCancelled(),
    beginCommit() {
      onCommit(true); let finished = false;
      return () => { if (!finished) { finished = true; onCommit(false); } };
    },
    async checkpoint() {
      while (isPaused() && !isCancelled()) await new Promise(resolve => setTimeout(resolve, pollMs));
      if (isCancelled()) throw fail("CANCELLED", "Operation cancelled by user");
    }
  };
}

/** Snapshot every entry below a source (a path from an open folder) without following symlinks; bounded and free of any mutation. */
async function snapshotTree(root, limit = MAX_ENTRIES) {
  const entries = [], numbers = inodeNumbers();
  const tree = new FolderTree(root, [], { changed: sourceChanged });
  const stack = [""];
  try { while (stack.length) {
    const relative = stack.pop();
    const at = await tree.at(relative);
    const info = await fsp.lstat(at);
    if (entries.length >= limit) throw fail("TOO_MANY_ENTRIES", `More than ${limit} entries; refusing to transfer`);
    const kind = info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : info.isFile() ? "file" : "special";
    entries.push({ relative, kind, ...identity(info), ino: await numbers(info, info.isSymbolicLink() ? path.dirname(at) : at) });
    if (kind === "directory") {
      tree.plan(entries.at(-1));
      for (const name of await tree.list(relative)) stack.push(relative ? path.join(relative, name) : name);
    }
  } } finally { await tree.close(); }
  return entries;
}

/**
 * Copy one regular file. The source is opened with O_NOFOLLOW and its identity is re-checked on the open descriptor, so a
 * path swapped for a symlink or another file after planning is never read; the byte count is bounded by the planned size
 * and a write that makes no progress is an error rather than a loop. `onBytes` counts only bytes the disk has accepted.
 * Returns the SHA-256 of what was read when `hashed`.
 */
async function copyFileChunked(source, destination, expected, controls, onBytes, { hashed = false, modeless = false } = {}) {
  const input = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); // a pipe put in its place must not hold us
  try {
    const opened = await input.stat();
    if (!opened.isFile() || !sameIdentity(identity(opened), expected)) throw fail("SOURCE_CHANGED", "The source changed after it was planned; it was not copied", { relative: path.basename(source) });
    const output = await fsp.open(destination, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      const hash = hashed ? createHash("sha256") : null;
      let total = 0;
      let unflushed = 0;
      let step = FLUSH_MIN;
      const flushed = () => { if (unflushed) onBytes(unflushed); unflushed = 0; };
      for (;;) {
        await controls.checkpoint();
        const { bytesRead } = await input.read(buffer, 0, CHUNK, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > expected.size) throw fail("SOURCE_CHANGED", "The source grew while it was being copied", { relative: path.basename(source) });
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await output.write(buffer, written, bytesRead - written);
          if (bytesWritten <= 0) throw fail("WRITE_STALLED", "The destination accepted no data");
          written += bytesWritten;
        }
        hash?.update(buffer.subarray(0, bytesRead));
        unflushed += bytesRead;
        if (unflushed >= step && total < expected.size) {
          const started = performance.now();
          await output.datasync();
          const took = Math.max(1, performance.now() - started);
          step = Math.min(FLUSH_MAX, Math.max(FLUSH_MIN, Math.round(unflushed * Math.min(4, FLUSH_TARGET_MS / took))));
          flushed();
        }
      }
      const after = await input.stat();
      if (total !== expected.size || !sameIdentity(identity(after), expected)) throw fail("SOURCE_CHANGED", "The source changed while it was being copied", { relative: path.basename(source) });
      await setMode(mode => output.chmod(mode), expected.mode, modeless);
      await output.utimes(new Date(), new Date(expected.mtimeMs));
      // a failed flush is a failed copy: durability is part of the finalization, never best effort
      await output.sync();
      flushed();
      return hash?.digest("hex") ?? null;
    } finally { await output.close(); }
  } finally { await input.close(); }
}

/**
 * Permissions of a copy, without setuid and setgid: a program from someone else's disk must not run as the person who copied it.
 * Sticks formatted as FAT, exFAT or NTFS keep no Unix permissions: failing to set them there is not a failed copy.
 */
async function setMode(chmod, mode, modeless) {
  try { await chmod(mode & 0o777); }
  catch (error) { if (!modeless || !["EPERM", "EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(error.code)) throw error; }
}

/** What this disk can never hold is said before anything is written. */
async function assertFits(manifest, folder, destinationType) {
  let bytes = 0;
  for (const entry of manifest) {
    if (entry.kind === "symlink" && (destinationType === FAT || destinationType === EXFAT)) throw fail("LINKS_UNSUPPORTED", "The destination disk cannot hold links", { relative: entry.relative });
    if (entry.kind !== "file") continue;
    if (destinationType === FAT && entry.size > FAT_MAX_FILE) throw fail("FILE_TOO_LARGE", "The destination disk cannot hold a file larger than 4 GB", { relative: entry.relative });
    bytes += entry.size;
  }
  const space = await freeSpaceAt(folder, { statfs: fsp.statfs }).catch(() => null); // an unknown answer is left to the write itself
  if (space && bytes > space.availableBytes) throw fail("ENOSPC", "There is not enough free space on the destination disk");
}

/**
 * Copy one source tree to a not-yet-existing staging tree. Symlinks stay links; special files are refused.
 * With `digests` (a Map) the SHA-256 of every file is kept in it, by relative path.
 */
async function copyTree(tree, stage, manifest, controls, onBytes, { digests = null, modeless = false } = {}) {
  for (const entry of manifest) {
    await controls.checkpoint();
    if (entry.kind === "directory") { await stage.make(entry.relative, entry.mode); continue; }
    const from = await tree.at(entry.relative);
    const to = await stage.at(entry.relative);
    if (entry.kind === "symlink") {
      const linkNow = await fsp.lstat(from);
      if (!linkNow.isSymbolicLink() || !sameIdentity(identity(linkNow), entry)) throw fail("SOURCE_CHANGED", "A link in the source changed after it was planned", { relative: entry.relative });
      await fsp.symlink(await fsp.readlink(from), to);
    } else if (entry.kind === "file") {
      const digest = await copyFileChunked(from, to, entry, controls, onBytes, { hashed: Boolean(digests), modeless });
      digests?.set(entry.relative, { size: entry.size, sha256: digest });
    } else {
      throw fail("UNSUPPORTED_ENTRY", `Cannot transfer a special file: ${entry.relative || path.basename(tree.root)}`);
    }
  }
  await stage.finish();
}

/** Right before an entry is deleted: still the one that was copied. */
async function assertSame(place, entry) {
  const now = await fsp.lstat(place);
  if (now.isDirectory() !== (entry.kind === "directory") || now.isSymbolicLink() !== (entry.kind === "symlink")
    || !(entry.kind === "directory" ? now.dev === entry.dev && sameNumber(entry, now) : sameIdentity(entry, identity(now)))) throw fail("SOURCE_CHANGED", "The source changed while it was being removed", { relative: entry.relative });
}

/**
 * Remove exactly the entries that were copied, only while each is unchanged. Everything is verified BEFORE the first
 * removal (extra, missing or changed entries keep the source fully intact); an error after removal started is reported
 * as a partial removal with a count, never as an intact source.
 */
async function removeCopiedSource(tree, manifest) {
  const current = new Map();
  for (const entry of await snapshotTree(tree.root)) current.set(entry.relative, entry);
  const known = new Set(manifest.map(entry => entry.relative));
  for (const relative of current.keys()) {
    if (!known.has(relative)) throw fail("SOURCE_CHANGED", "New content appeared in the source while it was being transferred; nothing was removed", { relative, removed: 0 });
  }
  for (const entry of manifest) {
    const now = current.get(entry.relative);
    if (!now || now.kind !== entry.kind || (entry.kind !== "directory" && !sameIdentity(entry, now))) {
      throw fail("SOURCE_CHANGED", "The source changed while it was being transferred; nothing was removed", { relative: entry.relative, removed: 0 });
    }
  }
  let removed = 0;
  try {
    for (const entry of manifest.filter(item => item.kind !== "directory")) {
      const place = await tree.at(entry.relative);
      await assertSame(place, entry);
      await fsp.unlink(place);
      removed += 1;
    }
    const dirs = manifest.filter(entry => entry.kind === "directory").sort((a, b) => b.relative.length - a.relative.length);
    for (const entry of dirs) {
      const place = await tree.at(entry.relative);
      await assertSame(place, entry);
      await fsp.rmdir(place);
      removed += 1;
    }
  } catch (error) {
    if (!removed && error.code === "SOURCE_CHANGED") throw error; // it is still whole
    throw fail("SOURCE_PARTIALLY_REMOVED", `The source could not be removed completely (${error.code || "error"}); ${removed} entries were removed and the rest were kept`, { removed, cause: error.code });
  }
}

/** Re-read the whole source and require it to equal the plan (no added, missing or changed entry). */
async function assertSourceUnchanged(source, manifest) {
  const current = new Map();
  for (const entry of await snapshotTree(source)) current.set(entry.relative, entry);
  if (current.size !== manifest.length) throw fail("SOURCE_CHANGED", "The source changed while it was being copied; nothing was published");
  for (const entry of manifest) {
    const now = current.get(entry.relative);
    if (!now || now.kind !== entry.kind || (entry.kind !== "directory" && !sameIdentity(entry, now))) {
      throw fail("SOURCE_CHANGED", "The source changed while it was being copied; nothing was published", { relative: entry.relative });
    }
  }
}

/** Remove our own staging tree; a failure is returned, never swallowed. A copied read-only folder is opened up first. */
export async function removeStage(stage) {
  try {
    await removeTree(stage, { force: true });
    return null;
  } catch (error) {
    return error;
  }
}

/**
 * Copy or move entries into one destination folder with an explicit conflict policy and a per-source result.
 *
 * Publication is always one atomic `publish` (the owning no-replace primitive) of either the source itself (same-device
 * move) or a fully written staging copy placed inside the destination folder, so a destination never exposes a partial
 * tree and `refuse` never replaces anything. A cross-device move reads its whole copy back from the disk and compares it
 * (`verify`) before publication, and removes the source only after publication and only entry by entry while each entry is
 * unchanged. `replacePaths` names the sources that may replace an existing entry when the policy is `refuse`: the ones a
 * person was asked about. `names` gives a source another name at the destination; `ownDestination` says that the system chose
 * the folder (the Trash), not the caller. `uploads(driveId, paths)` asks a cloud drive what it still has to upload: a move to
 * one gives up its sources at the end, when the service has the copies, and keeps them without that answer. `tag` is part of every staging name, so an interrupted copy can be cleaned up later.
 *
 * The destination folder and the folders of the sources are opened once and used through that opening until the end
 * (open-places.js), so a folder that is swapped meanwhile leads nowhere else.
 */
export async function transferEntries(options) {
  const places = new OpenPlaces();
  const { publish } = options;
  try {
    return await withRenames(places, (renames) => transfer(places, { ...options, publish: publish && ((source, target, how) => publish(source, target, { ...how, renames })) }));
  } finally { await places.close(); }
}

async function transfer(places, { sources, destinationDirectory, ownDestination = false, names = null, move = false, onConflict = "refuse", replacePaths = [], publish, verify = verifyEntries, controls = transferControls(), onProgress = () => {}, onItem = () => {}, tag = randomUUID(), uploads = null, uploadWait = {} }) {
  if (!["refuse", "replace"].includes(onConflict)) throw fail("INVALID_CONFLICT_POLICY", "onConflict must be refuse or replace");
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > MAX_SOURCES) throw fail("INVALID_ARGUMENT", `Between 1 and ${MAX_SOURCES} sources are required`);
  if (typeof publish !== "function") throw fail("INVALID_ARGUMENT", "A publication primitive is required");
  const destination = await places[ownDestination ? "ownFolder" : "folder"](destinationDirectory).catch(error => {
    throw ["ENOENT", "ENOTDIR"].includes(error.code) ? fail("DESTINATION_MISSING", "The destination folder does not exist") : error;
  });
  const destInfo = await fsp.stat(destination.at);

  const destinationType = await fsType(destination.at);
  const modeless = NO_UNIX_MODES.has(destinationType);
  const uploaded = [], copied = []; // moved to a cloud drive: the source waits for the upload
  const cloud = destinationType === FUSE && await onRclone(destination.at);
  const mayReplace = new Set(replacePaths);

  // total bytes for progress; a move to another disk is read back once more
  const plans = [];
  let totalBytes = 0;
  let checkBytes = 0;
  for (const source of sources) {
    const plan = { source, base: names?.get(source) || path.basename(source), place: null, manifest: null, error: null };
    try {
      if (!path.isAbsolute(source)) throw fail("INVALID_ARGUMENT", "Sources must be absolute paths");
      plan.place = await places.entry(source);
      plan.manifest = await snapshotTree(plan.place.at);
      for (const entry of plan.manifest) {
        if (entry.kind !== "file") continue;
        totalBytes += entry.size;
        if (move && plan.manifest[0].dev !== destInfo.dev) checkBytes += entry.size;
      }
    } catch (error) {
      plan.error = error.code === "ENOENT" ? fail("SOURCE_MISSING", "Source path does not exist") : error;
    }
    plans.push(plan);
  }

  const results = [];
  let processed = 0;
  let checked = 0;
  let stages = 0;
  const renamed = []; // moved on the same disk: only names changed, confirmed together at the end
  const notConfirmed = (result) => Object.assign(result, { state: `${result.state}-not-confirmed`, code: "PUBLISHED_NOT_DURABLE", message: "It is in place, but the disk did not confirm it" });
  const report = phase => onProgress({ processed, total: totalBytes, checked, checkTotal: checkBytes, phase });
  const onBytes = bytes => { processed += bytes; report("copying"); };
  const onChecked = bytes => { checked += bytes; report("checking"); };

  for (const plan of plans) {
    const result = { source: plan.source, target: null, state: "failed", code: null, message: null };
    results.push(result);
    let finishCommit = null;
    const tree = plan.place && new FolderTree(plan.place.at, plan.manifest || [], { changed: sourceChanged });
    const policy = mayReplace.has(plan.source) ? "replace" : onConflict;
    try {
      if (controls.cancelled()) throw fail("CANCELLED", "Operation cancelled by user");
      if (plan.error) throw plan.error;
      const rootKind = plan.manifest[0].kind;
      // compare resolved real paths so a symlinked alias of a folder inside the source is recognised as inside it
      const realDestination = destination.real;
      const realSource = plan.place.real;
      const sameDirectory = path.dirname(realSource) === realDestination;
      if (rootKind === "directory" && (realDestination === realSource || realDestination.startsWith(`${realSource}${path.sep}`))) {
        throw fail("MOVE_INTO_SELF", "A folder cannot be copied or moved into itself");
      }
      if (move && sameDirectory) throw fail("SAME_PATH", "The item is already in that folder");
      let name = plan.base;
      let attempt = 0;
      // a copy into its own folder gets a free "(Copy)" name; the free name is claimed by the publication itself
      const candidate = () => {
        if (!(sameDirectory && !move)) return plan.base;
        const ext = rootKind === "directory" ? "" : path.extname(plan.base);
        const stem = rootKind === "directory" ? plan.base : path.basename(plan.base, ext);
        return attempt === 0 ? `${stem} (Copy)${ext}` : `${stem} (Copy ${attempt + 1})${ext}`;
      };

      let published = false;
      let crossDevice = false;
      for (;;) {
        name = candidate();
        const target = `${destination.at}/${name}`;
        if (move) {
          // rename() of one hard link onto another link of the same inode succeeds without removing the source:
          // that is not a move, so it is refused up front and verified again after every publication
          const targetInfo = await fsp.lstat(target).catch(() => null);
          const sourceInfo = plan.manifest[0];
          if (targetInfo && targetInfo.dev === sourceInfo.dev && sourceInfo.ino !== null && targetInfo.ino === sourceInfo.ino) {
            throw fail("SAME_FILE", "The source and the destination are the same file");
          }
          try {
            await controls.checkpoint();
            finishCommit = controls.beginCommit?.() || null;
            // the very item that was planned; that a program is still writing to it does not matter for a rename
            const now = await fsp.lstat(plan.place.at);
              if (now.dev !== sourceInfo.dev || !sameNumber(now, sourceInfo)) throw fail("SOURCE_CHANGED", "Another item took the place of the source");
              await publish(plan.place.at, target, { onConflict: policy });
              const leftover = await fsp.lstat(plan.place.at).catch(() => null);
              if (leftover && leftover.dev === sourceInfo.dev && sourceInfo.ino !== null && leftover.ino === sourceInfo.ino) {
              throw fail("SOURCE_NOT_REMOVED", "The move was acknowledged but the source is still present; it was not a move");
            }
            published = true;
            result.state = "moved";
            break;
          } catch (error) {
            if (error.code !== "EXDEV") throw error;
            finishCommit?.(); finishCommit = null;
            crossDevice = true;
          }
        }
        const stage = `${destination.at}/${stageName(tag, stages++)}`;
        const copy = new FolderTree(stage, [], { setMode: (folder, mode) => setMode(value => fsp.chmod(folder, value), mode, modeless) });
        const digests = move ? new Map() : null;
        try {
          await assertFits(plan.manifest, destination.at, destinationType);
          await copyTree(tree, copy, plan.manifest, controls, onBytes, { digests, modeless });
          await controls.checkpoint();
          // the source of a move is only given up for a copy that was read back from the disk and is identical
          if (digests) await verify(stage, digests, { controls, onBytes: onChecked });
          await controls.checkpoint();
          finishCommit = controls.beginCommit?.() || null;
          // the source must still be exactly what was planned and copied BEFORE anything is published
          await assertSourceUnchanged(plan.place.at, plan.manifest);
          await publish(stage, target, { onConflict: policy });
          published = true;
          result.state = move ? "moved" : "copied";
          break;
        } catch (error) {
          // An unanswered rename may still be going on: deleting now could take files out of the new copy. What is left is
          // removed at the next clean-up, like any copy that was cut off.
          const cleanupError = error.code === "OUTCOME_UNKNOWN" ? error : await removeStage(stage);
          if (cleanupError) error.cleanup = { ok: false, code: cleanupError.code || "CLEANUP_FAILED", stage: path.basename(stage) };
          if (error.code === "TARGET_EXISTS" && sameDirectory && !move && attempt < 99 && !cleanupError) { finishCommit?.(); finishCommit = null; attempt += 1; continue; }
          throw error;
        } finally { await copy.close(); }
      }
      result.target = path.join(destinationDirectory, name);
      // "Copied" is only said once the item is on the disk under its final name.
      const onDisk = () => syncPublished(`${destination.at}/${name}`, { sure: move });
      if (published && !move) await onDisk().catch(() => notConfirmed(result));
      if (published && !move && cloud) { const files = plan.manifest.filter(entry => entry.kind === "file"); copied.push({ name, files: files.length, bytes: files.reduce((sum, entry) => sum + entry.size, 0) }); }
      if (published && move && !crossDevice) renamed.push(result);
      if (published && move && crossDevice) {
        if (cloud) {
          keepForUpload(result);
          uploaded.push({ result, plan, name });
        } else try {
          // the source goes only when the copy and its name are confirmed; otherwise both stay, and the person is told
          await onDisk().catch((error) => { throw fail("SOURCE_KEPT", "The copy is in place, but the disk did not confirm it; the source was kept", { cause: error?.code }); });
          await removeCopiedSource(tree, plan.manifest);
        } catch (error) {
          sourceNotRemoved(result, error);
        }
      }
    } catch (error) {
      result.state = error.code === "CANCELLED" ? "cancelled" : "failed";
      result.code = error.code || "TRANSFER_FAILED";
      result.message = String(error.message || "Transfer failed").slice(0, 300);
      if (error.cleanup) result.cleanup = error.cleanup;
    } finally {
      finishCommit?.();
      await tree?.close();
    }
    onItem({ ...result }, results.length, plans.length);
    if (result.state === "cancelled") {
      for (const rest of plans.slice(results.length)) results.push({ source: rest.source, target: null, state: "cancelled", code: "CANCELLED", message: "Operation cancelled by user" });
      break;
    }
  }
  if (renamed.length) {
    const done = controls.beginCommit?.();
    try { await syncRenamed(destination.at, { wholeDisk: modeless }); }
    catch { for (const result of renamed) notConfirmed(result); }
    finally { done?.(); }
  }
  if (uploaded.length) await giveUpUploaded(uploaded, { destination, uploads, controls, uploadWait, onWaiting: () => report("uploading") });
  const drive = copied.length && uploads ? uploadWait.drive || cloudDriveOf(destination.real) : null;
  // An unfinished file that is deleted while rclone uploads it can still come to the service: it is looked for again later.
  const lookAgain = cloud && results.some(({ state }) => state === "failed" || state === "cancelled");
  return { results, bytes: processed, total: totalBytes, ...(lookAgain ? { lookAgain } : {}), ...(drive ? { uploading: { drive, items: copied } } : {}) }; // copies that the service does not have yet
}

/** An intact source is "kept"; once removal started the result says exactly how much is gone. */
function sourceNotRemoved(result, error) {
  result.state = error.code === "SOURCE_PARTIALLY_REMOVED" ? "copied-source-partially-removed" : "copied-source-kept";
  result.code = error.code || "SOURCE_REMOVE_FAILED";
  result.message = String(error.message || "").slice(0, 300);
  if (Number.isInteger(error.removed)) result.removed = error.removed;
}

const keepForUpload = (result) => Object.assign(result, { state: "copied-source-kept", code: "UPLOAD_PENDING", message: "The copy is still being uploaded; the source was kept" });

/** Removes the sources of a move to a cloud drive, each when the service has its copy. What is cancelled or not answered stays. */
async function giveUpUploaded(moved, { destination, uploads, controls, uploadWait, onWaiting }) {
  const { drive = cloudDriveOf(destination.real), ...pace } = uploadWait; // both for tests
  if (!uploads || !drive) return;
  const items = moved.map(({ result, plan, name }) => {
    const files = plan.manifest.filter(entry => entry.kind === "file");
    return {
      name, files: files.length, bytes: files.reduce((sum, entry) => sum + entry.size, 0),
      lost: () => Object.assign(result, { code: "UPLOAD_FAILED", message: "The copy did not reach the cloud drive; the source was kept" }),
      uploaded: async () => {
        const finishCommit = controls.beginCommit?.(), tree = new FolderTree(plan.place.at, plan.manifest, { changed: sourceChanged });
        try { await removeCopiedSource(tree, plan.manifest); Object.assign(result, { state: "moved", code: null, message: null }); }
        catch (error) { sourceNotRemoved(result, error); }
        finally { finishCommit?.(); await tree.close(); }
      }
    };
  });
  try { await waitForUploads(items, { ...pace, ask: paths => uploads(drive.driveId, paths), folder: drive.folder, controls, onWaiting }); }
  catch (error) { if (error.code !== "CANCELLED") throw error; } // the copies are complete: only the originals stay
}
