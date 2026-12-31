// One file copied into a document's media/ folder (copyIntoMedia), or a finished video out of it (saveCopy): hashed while it is copied (one read of a large take, not two), with
// progress and an abort signal, and nothing left behind when it does not finish: the copy goes to a ".part" file that
// takes its final name only once every byte is on the disk. A part file whose copy died with the process is removed
// at the next import.
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, rename, rm, stat } from "node:fs/promises";
import { freeSpaceAt } from "@appmage/app-sdk/server";

const CHUNK = 4 * 1024 * 1024;
const FLUSH_EVERY = 64 * 1024 * 1024; // keeps the unwritten pages small, so a copy never stalls the rest of the session
const PART = /^\.import-[0-9a-f-]{36}\.part$/;
const live = new Set(); // the part files being written by this process

const fail = (code, message, details) => Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
const cancelled = () => fail("CANCELLED", "the copy was cancelled; nothing was added");
const megabytes = bytes => `${Math.max(1, Math.ceil(bytes / 1e6))} MB`;

/** Bytes free for this person at `dir`. */
const freeAt = async dir => (await freeSpaceAt(dir)).availableBytes;

/** A disk or permission failure in words a person can act on; anything else unchanged. */
export function importProblem(err, { file, bytes = 0 } = {}) {
  if (err?.code === "ENOSPC" || err?.code === "EDQUOT") return fail("STUDIO_DISK_FULL", `there is not enough free space to add ${path.basename(file)} (${megabytes(bytes)})`, { bytes });
  if (err?.code === "EACCES" || err?.code === "EPERM") return fail("STUDIO_FILE_UNREADABLE", `no permission to read ${file}, or to write into the video's folder`);
  if (err?.code === "ENOENT") return fail("STUDIO_FILE_NOT_FOUND", `not a file: ${file}`);
  if (err?.code === "EIO" || err?.code === "ENODEV") return fail("STUDIO_FILE_UNREADABLE", `${file} could not be read to its end; is its drive still connected?`);
  return err;
}

async function sweepParts(dir) {
  for (const name of await readdir(dir).catch(() => [])) if (PART.test(name) && !live.has(path.join(dir, name))) await rm(path.join(dir, name), { force: true });
}

/** sha256 of a file, read in pieces; stops at `signal`. */
async function hashFile(file, { signal } = {}) {
  const hash = createHash("sha256");
  const from = await open(file, constants.O_RDONLY);
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const { bytesRead } = await from.read(buffer, 0, CHUNK, null);
      if (!bytesRead) return hash.digest("hex");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await from.close(); }
}

/**
 * Copy `source` into `dir` as sha256-<hash><ext>.
 * @param {{ ext: string, signal?: AbortSignal, onProgress?: (p: {copied: number, total: number}) => void, free?: (dir: string) => Promise<number> }} options
 *   free: the free-space measure (tests)
 * @returns {Promise<{ name: string, sha256: string, bytes: number, existed: boolean }>}
 */
export async function copyIntoMedia(source, dir, { ext, signal, onProgress, free = freeAt } = {}) {
  let bytes = 0;
  try {
    if (signal?.aborted) throw cancelled();
    await sweepParts(dir);
    bytes = (await stat(source)).size;
    // the same file again: compared by content, not copied (it needs no space)
    const names = (await readdir(dir)).filter(name => name.startsWith("sha256-") && name.endsWith(ext));
    const sizes = await Promise.all(names.map(async name => (await stat(path.join(dir, name)).catch(() => null))?.size));
    if (sizes.includes(bytes)) {
      const sha256 = await hashFile(source, { signal });
      const name = `sha256-${sha256}${ext}`;
      if (names.includes(name)) return { name, sha256, bytes, existed: true };
    }
    if (await free(dir) < bytes) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return await copyHashed(source, dir, { bytes, signal, onProgress, commit: async (part, sha256) => {
      const name = `sha256-${sha256}${ext}`;
      await rename(part, path.join(dir, name));
      return name;
    } });
  } catch (err) { throw importProblem(err, { file: source, bytes }); }
}

/**
 * Copy a finished file into a folder of the person's as `name`, never over a file that is there: "name (2)" and on.
 * @returns {Promise<{ path: string, name: string, bytes: number }>}
 */
export async function saveCopy(source, dir, name, { signal, onProgress, free = freeAt } = {}) {
  let bytes = 0;
  try {
    bytes = (await stat(source)).size;
    if (await free(dir) < bytes) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    const { ext, name: stem } = path.parse(name);
    const saved = await copyHashed(source, dir, { bytes, signal, onProgress, commit: async (part) => {
      for (let n = 1; ; n++) {
        const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
        try { await (await open(target, "wx", 0o644)).close(); } catch (err) { if (err.code === "EEXIST" && n < 1000) continue; throw err; } // the name is ours now
        try { await rename(part, target); } catch (err) { await rm(target, { force: true }); throw err; }
        return path.basename(target);
      }
    } });
    return { path: path.join(dir, saved.name), name: saved.name, bytes: saved.bytes };
  } catch (err) { throw importProblem(err, { file: source, bytes }); }
}

async function copyHashed(source, dir, { bytes, signal, onProgress, commit }) {
  const part = path.join(dir, `.import-${randomUUID()}.part`);
  live.add(part);
  let from = null, to = null;
  try {
    from = await open(source, constants.O_RDONLY);
    to = await open(part, "wx", 0o644);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(CHUNK);
    let copied = 0, flushed = 0;
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const { bytesRead } = await from.read(buffer, 0, CHUNK, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      for (let at = 0; at < bytesRead;) at += (await to.write(chunk, at, bytesRead - at, null)).bytesWritten;
      copied += bytesRead;
      if (copied - flushed >= FLUSH_EVERY) { await to.datasync(); flushed = copied; }
      onProgress?.({ copied, total: Math.max(bytes, copied) });
    }
    await to.sync();
    await to.close(); to = null;
    if (signal?.aborted) throw cancelled();
    const sha256 = hash.digest("hex");
    return { name: await commit(part, sha256), sha256, bytes: copied, existed: false };
  } finally {
    await from?.close().catch(() => {});
    await to?.close().catch(() => {});
    await rm(part, { force: true }).catch(() => {});
    live.delete(part);
  }
}
