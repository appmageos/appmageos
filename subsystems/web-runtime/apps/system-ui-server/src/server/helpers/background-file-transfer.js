import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const fsp = fs.promises;
const CHUNK = 256 * 1024;
const MAX_ENTRIES = 200_000;
const MAX_SOURCES = 512;

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const identity = info => ({ dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode });
// device and inode make an entry unique; size and mtime say it was not rewritten
const sameIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;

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

/** Snapshot every entry below a source without following symlinks; bounded and free of any mutation. */
async function snapshotTree(root, limit = MAX_ENTRIES) {
  const entries = [];
  const stack = [{ absolute: root, relative: "" }];
  while (stack.length) {
    const { absolute, relative } = stack.pop();
    const info = await fsp.lstat(absolute);
    if (entries.length >= limit) throw fail("TOO_MANY_ENTRIES", `More than ${limit} entries; refusing to transfer`);
    const kind = info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : info.isFile() ? "file" : "special";
    entries.push({ relative, kind, ...identity(info) });
    if (kind === "directory") {
      for (const name of await fsp.readdir(absolute)) stack.push({ absolute: path.join(absolute, name), relative: relative ? path.join(relative, name) : name });
    }
  }
  return entries;
}

/**
 * Copy one regular file. The source is opened with O_NOFOLLOW and its identity is re-checked on the open descriptor, so a
 * path swapped for a symlink or another file after planning is never read; the byte count is bounded by the planned size
 * and a write that makes no progress is an error rather than a loop.
 */
async function copyFileChunked(source, destination, expected, controls, onBytes) {
  const input = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = await input.stat();
    if (!opened.isFile() || !sameIdentity(identity(opened), expected)) throw fail("SOURCE_CHANGED", "The source changed after it was planned; it was not copied", { relative: path.basename(source) });
    const output = await fsp.open(destination, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      let total = 0;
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
        onBytes(bytesRead);
      }
      const after = await input.stat();
      if (total !== expected.size || !sameIdentity(identity(after), expected)) throw fail("SOURCE_CHANGED", "The source changed while it was being copied", { relative: path.basename(source) });
      // a failed flush is a failed copy: durability is part of the finalization, never best effort
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
}

/** Copy one source tree to a not-yet-existing staging path. Symlinks stay links; special files are refused. */
async function copyTree(source, stage, manifest, controls, onBytes) {
  for (const entry of manifest) {
    await controls.checkpoint();
    const from = entry.relative ? path.join(source, entry.relative) : source;
    const to = entry.relative ? path.join(stage, entry.relative) : stage;
    if (entry.kind === "directory") {
      await fsp.mkdir(to, { mode: 0o700 });
    } else if (entry.kind === "symlink") {
      const linkNow = await fsp.lstat(from);
      if (!linkNow.isSymbolicLink() || !sameIdentity(identity(linkNow), entry)) throw fail("SOURCE_CHANGED", "A link in the source changed after it was planned", { relative: entry.relative });
      await fsp.symlink(await fsp.readlink(from), to);
    } else if (entry.kind === "file") {
      await copyFileChunked(from, to, entry, controls, onBytes);
      await fsp.chmod(to, entry.mode & 0o7777);
      await fsp.utimes(to, new Date(), new Date(entry.mtimeMs));
    } else {
      throw fail("UNSUPPORTED_ENTRY", `Cannot transfer a special file: ${entry.relative || path.basename(source)}`);
    }
  }
  // directory modes last, so a read-only source folder does not block writing its own children
  for (const entry of manifest.filter(item => item.kind === "directory").reverse()) {
    const to = entry.relative ? path.join(stage, entry.relative) : stage;
    await fsp.chmod(to, entry.mode & 0o7777);
  }
}

/**
 * Remove exactly the entries that were copied, only while each is unchanged. Everything is verified BEFORE the first
 * removal (extra, missing or changed entries keep the source fully intact); an error after removal started is reported
 * as a partial removal with a count, never as an intact source.
 */
async function removeCopiedSource(source, manifest) {
  const current = new Map();
  for (const entry of await snapshotTree(source)) current.set(entry.relative, entry);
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
      await fsp.unlink(entry.relative ? path.join(source, entry.relative) : source);
      removed += 1;
    }
    const dirs = manifest.filter(entry => entry.kind === "directory").sort((a, b) => b.relative.length - a.relative.length);
    for (const entry of dirs) {
      await fsp.rmdir(entry.relative ? path.join(source, entry.relative) : source);
      removed += 1;
    }
  } catch (error) {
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

/** Remove our own staging tree; a failure is returned, never swallowed. */
async function removeStage(stage) {
  try {
    await fsp.rm(stage, { recursive: true, force: true });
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
 * tree and `refuse` never replaces anything. A cross-device move removes the source only after publication and only
 * entry by entry while each entry is unchanged.
 */
export async function transferEntries({ sources, destinationDirectory, move = false, onConflict = "refuse", publish, controls = transferControls(), onProgress = () => {}, onItem = () => {} }) {
  if (!["refuse", "replace"].includes(onConflict)) throw fail("INVALID_CONFLICT_POLICY", "onConflict must be refuse or replace");
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > MAX_SOURCES) throw fail("INVALID_ARGUMENT", `Between 1 and ${MAX_SOURCES} sources are required`);
  if (typeof publish !== "function") throw fail("INVALID_ARGUMENT", "A publication primitive is required");
  const destInfo = await fsp.stat(destinationDirectory).catch(() => null);
  if (!destInfo?.isDirectory()) throw fail("DESTINATION_MISSING", "The destination folder does not exist");

  // total bytes for progress
  const plans = [];
  let totalBytes = 0;
  for (const source of sources) {
    const plan = { source, base: path.basename(source), manifest: null, error: null };
    try {
      if (!path.isAbsolute(source)) throw fail("INVALID_ARGUMENT", "Sources must be absolute paths");
      plan.manifest = await snapshotTree(source);
      for (const entry of plan.manifest) if (entry.kind === "file") totalBytes += entry.size;
    } catch (error) {
      plan.error = error.code === "ENOENT" ? fail("SOURCE_MISSING", "Source path does not exist") : error;
    }
    plans.push(plan);
  }

  const results = [];
  let processed = 0;
  const onBytes = bytes => { processed += bytes; onProgress({ processed, total: totalBytes }); };

  for (const plan of plans) {
    const result = { source: plan.source, target: null, state: "failed", code: null, message: null };
    results.push(result);
    let finishCommit = null;
    try {
      if (controls.cancelled()) throw fail("CANCELLED", "Operation cancelled by user");
      if (plan.error) throw plan.error;
      const rootKind = plan.manifest[0].kind;
      // compare resolved real paths so a symlinked alias of a folder inside the source is recognised as inside it
      const realDestination = await fsp.realpath(destinationDirectory);
      const realSourceParent = await fsp.realpath(path.dirname(plan.source));
      const realSource = path.join(realSourceParent, path.basename(plan.source));
      const sameDirectory = realSourceParent === realDestination;
      if (rootKind === "directory" && (realDestination === realSource || realDestination.startsWith(`${realSource}${path.sep}`))) {
        throw fail("MOVE_INTO_SELF", "A folder cannot be copied or moved into itself");
      }
      if (move && sameDirectory) throw fail("SAME_PATH", "The item is already in that folder");
      let target = path.join(destinationDirectory, plan.base);
      let attempt = 0;
      // a copy into its own folder gets a free "(Copy)" name; the free name is claimed by the publication itself
      const candidate = () => {
        if (!(sameDirectory && !move)) return target;
        const ext = rootKind === "directory" ? "" : path.extname(plan.base);
        const stem = rootKind === "directory" ? plan.base : path.basename(plan.base, ext);
        return path.join(destinationDirectory, attempt === 0 ? `${stem} (Copy)${ext}` : `${stem} (Copy ${attempt + 1})${ext}`);
      };

      let published = false;
      let crossDevice = false;
      for (;;) {
        target = candidate();
        if (move) {
          // rename() of one hard link onto another link of the same inode succeeds without removing the source:
          // that is not a move, so it is refused up front and verified again after every publication
          const targetInfo = await fsp.lstat(target).catch(() => null);
          const sourceInfo = plan.manifest[0];
          if (targetInfo && targetInfo.dev === sourceInfo.dev && targetInfo.ino === sourceInfo.ino) {
            throw fail("SAME_FILE", "The source and the destination are the same file");
          }
          try {
            await controls.checkpoint();
            finishCommit = controls.beginCommit?.() || null;
            await publish(plan.source, target, { onConflict });
            const leftover = await fsp.lstat(plan.source).catch(() => null);
            if (leftover && leftover.dev === sourceInfo.dev && leftover.ino === sourceInfo.ino) {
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
        const stage = path.join(destinationDirectory, `.appmage-transfer-${randomUUID()}.part`);
        try {
          await copyTree(plan.source, stage, plan.manifest, controls, onBytes);
          await controls.checkpoint();
          finishCommit = controls.beginCommit?.() || null;
          // the source must still be exactly what was planned and copied BEFORE anything is published
          await assertSourceUnchanged(plan.source, plan.manifest);
          await publish(stage, target, { onConflict });
          published = true;
          result.state = move ? "moved" : "copied";
          break;
        } catch (error) {
          const cleanupError = await removeStage(stage);
          if (cleanupError) error.cleanup = { ok: false, code: cleanupError.code || "CLEANUP_FAILED", stage: path.basename(stage) };
          if (error.code === "TARGET_EXISTS" && sameDirectory && !move && attempt < 99 && !cleanupError) { finishCommit?.(); finishCommit = null; attempt += 1; continue; }
          throw error;
        }
      }
      result.target = target;
      if (published && move && crossDevice) {
        try {
          await removeCopiedSource(plan.source, plan.manifest);
        } catch (error) {
          // an intact source is "kept"; once removal started the result says exactly how much is gone
          result.state = error.code === "SOURCE_PARTIALLY_REMOVED" ? "copied-source-partially-removed" : "copied-source-kept";
          result.code = error.code || "SOURCE_REMOVE_FAILED";
          result.message = String(error.message || "").slice(0, 300);
          if (Number.isInteger(error.removed)) result.removed = error.removed;
        }
      }
    } catch (error) {
      result.state = error.code === "CANCELLED" ? "cancelled" : "failed";
      result.code = error.code || "TRANSFER_FAILED";
      result.message = String(error.message || "Transfer failed").slice(0, 300);
      if (error.cleanup) result.cleanup = error.cleanup;
    } finally {
      finishCommit?.();
    }
    onItem({ ...result }, results.length, plans.length);
    if (result.state === "cancelled") {
      for (const rest of plans.slice(results.length)) results.push({ source: rest.source, target: null, state: "cancelled", code: "CANCELLED", message: "Operation cancelled by user" });
      break;
    }
  }
  return { results, bytes: processed, total: totalBytes };
}
