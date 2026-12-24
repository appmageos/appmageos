import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, realpath, rename, statfs as fsStatfs, unlink } from "node:fs/promises";
import { freeSpaceAt } from "./storage-space.js";
import { approvedPlace } from "../permissions/ApprovedPlaces.js";
import { OpenPlaces, openFile } from "./open-places.js";
import path from "node:path";
import { keepMode, Logger } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Chunked, ordered file writes for content too large to send in one RPC (Camera recordings were capped at
 * about 40 s by the 8 MB verified write). A writer opens a session, appends pieces in order while it produces them, and
 * finishes: the bytes go into a private temporary file in the destination folder and are published under the final
 * name only at the end, atomically (a no-replace hard link, or a rename for a replacing save). Nothing is held whole in
 * memory, and a crash or abort leaves no partial file under the final name.
 *
 * Sessions live in the session server process (one Unix user); an RPC instance is created per request, so the registry
 * is a module singleton. A session belongs to the app that opened it, expires when idle, and is bounded in size, count
 * and piece size. Free disk space is checked when a session opens and before every piece, keeping a reserve so a long
 * write cannot fill the disk; running out is the typed NO_SPACE.
 */

const log = Logger.getLogger("os-core", "UploadSessions");

export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const UPLOAD_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_MAX_SESSIONS = 4;
export const UPLOAD_IDLE_MS = 120_000;
export const UPLOAD_FREE_RESERVE_BYTES = 64 * 1024 * 1024;

/** Typed messages for every publication stage; they never carry a path or a temporary name. */
export const PUBLISH_MESSAGES = Object.freeze({
  PARENT_NOT_DIRECTORY: "A part of the destination path is a file, not a folder",
  PARENT_NOT_WRITABLE: "The destination folder cannot be written",
  READ_ONLY_FILESYSTEM: "The destination is on a read-only file system",
  NO_SPACE: "There is no space left for the file",
  NAME_TOO_LONG: "The destination file name or path is too long",
  PUBLISH_UNSUPPORTED: "This file system cannot publish a new file atomically",
  FILE_EXISTS: "The destination already exists",
  WRITE_FAILED: "The file content could not be written",
  PUBLISHED_CLEANUP_FAILED: "The file was created but its temporary entry could not be removed",
  PUBLISHED_NOT_DURABLE: "The file was created but could not be confirmed as stored durably",
  CREATE_FAILED: "The file could not be created"
});

export const typedPublishError = code => Object.assign(new Error(PUBLISH_MESSAGES[code]), { code });

/** Map an errno from one publication stage (parent, create, write, publish) to its typed code. */
export function publishStageError(error, stageName) {
  const errno = String(error?.code || "");
  // EEXIST means a destination collision ONLY at the publish stage; on the private temporary name it is not one, and on the
  // parent chain it means a component is a file
  if (errno === "EEXIST") return typedPublishError(stageName === "publish" ? "FILE_EXISTS" : stageName === "parent" ? "PARENT_NOT_DIRECTORY" : "CREATE_FAILED");
  if (errno === "ENOTDIR") return typedPublishError("PARENT_NOT_DIRECTORY");
  if (errno === "EACCES") return typedPublishError("PARENT_NOT_WRITABLE");
  if (errno === "EPERM") return typedPublishError(stageName === "publish" ? "PUBLISH_UNSUPPORTED" : "PARENT_NOT_WRITABLE");
  if (errno === "ENOTSUP" || errno === "EOPNOTSUPP" || errno === "EXDEV") return typedPublishError("PUBLISH_UNSUPPORTED");
  if (errno === "EROFS") return typedPublishError("READ_ONLY_FILESYSTEM");
  if (errno === "ENOSPC" || errno === "EDQUOT") return typedPublishError("NO_SPACE");
  if (errno === "ENAMETOOLONG") return typedPublishError("NAME_TOO_LONG");
  return typedPublishError(stageName === "write" ? "WRITE_FAILED" : "CREATE_FAILED");
}

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const sha256Of = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const inside = (root, target) => target === root || target.startsWith(`${root}/`);

export class UploadSessions {
  constructor({ statfs = fsStatfs, now = () => Date.now(), idleMs = UPLOAD_IDLE_MS, reserveBytes = UPLOAD_FREE_RESERVE_BYTES, maxSessions = UPLOAD_MAX_SESSIONS } = {}) {
    this.sessions = new Map();
    this.statfs = statfs;
    this.now = now;
    this.idleMs = idleMs;
    this.reserveBytes = reserveBytes;
    this.maxSessions = maxSessions;
  }

  /** An absolute destination inside the user's home, with its real parent folder also inside the real home. */
  async confine(home, resolved, places) {
    const root = path.resolve(home);
    if (!path.isAbsolute(resolved) || !inside(root, resolved) || resolved === root) throw fail("PATH_OUTSIDE_HOME", "The destination must be a file inside your home folder");
    const name = path.basename(resolved);
    if (!name || name === "." || name === ".." || /[\x00-\x1f\x7f]/u.test(name) || Buffer.byteLength(name) > 255) throw typedPublishError("NAME_TOO_LONG");
    const real = await approvedPlace(resolved, "target").catch((error) => { throw error.code === "PLACE_NOT_APPROVED" ? error : publishStageError(error, "parent"); });
    if (!inside(await realpath(root), path.dirname(real))) throw fail("PATH_OUTSIDE_HOME", "The destination must be a file inside your home folder");
    try {
      const place = await places.target(resolved, { make: { mode: 0o700 } });
      return { directory: `${place.folder}/.`, filePath: place.at, shown: place.real };
    } catch (error) { throw ["PLACE_CHANGED", "PLACE_NOT_APPROVED"].includes(error.code) ? error : publishStageError(error, "parent"); }
  }

  async freeBytes(directory) {
    return (await freeSpaceAt(directory, { statfs: this.statfs })).availableBytes;
  }

  async requireSpace(directory, bytes) {
    let free;
    try { free = await this.freeBytes(directory); } catch { return; }   // an unknown free space is decided by the write itself
    if (free - bytes < this.reserveBytes) throw fail("NO_SPACE", "There is not enough free disk space to save the file", { freeBytes: Math.max(0, free) });
  }

  owned(uploadId, appId) {
    const session = this.sessions.get(uploadId);
    if (!session || session.appId !== appId) throw fail("UPLOAD_NOT_FOUND", "There is no such upload in progress");
    return session;
  }

  touch(session) {
    clearTimeout(session.timer);
    session.lastActivity = this.now();
    session.timer = setTimeout(() => {
      log.warn("Idle upload expired", { uploadId: session.id, bytes: session.bytes });
      this.discard(session).catch(() => {});
    }, this.idleMs);
    session.timer.unref?.();
  }

  async discard(session) {
    this.sessions.delete(session.id);
    clearTimeout(session.timer);
    if (session.handle) { try { await session.handle.close(); } catch { /* already failing */ } session.handle = null; }
    try { await unlink(session.temporary); } catch { /* absent */ }
    await session.places.close();
  }

  async begin({ home, resolved, appId = "", maxBytes = UPLOAD_MAX_BYTES, expectedBytes = 0, createOnly = true }) {
    if (this.sessions.size >= this.maxSessions) throw fail("TOO_MANY_UPLOADS", "Too many uploads are in progress");
    const limit = Math.min(Math.max(1, Math.trunc(Number(maxBytes) || UPLOAD_MAX_BYTES)), UPLOAD_MAX_BYTES);
    const places = new OpenPlaces(); // the folder stays open until the upload has ended
    const id = randomUUID();
    let where, temporary, handle;
    try {
      where = await this.confine(home, resolved, places);
      await this.requireSpace(where.directory, Math.max(0, Number(expectedBytes) || 0));
      temporary = `${path.dirname(where.filePath)}/.appmage-upload-${id}.part`;
      try { handle = await open(temporary, "wx", 0o600); } catch (error) { throw publishStageError(error, "create"); }
    } catch (error) { await places.close(); throw error; }
    const session = { id, appId, home, ...where, places, temporary, handle, hash: createHash("sha256"), bytes: 0, next: 0, maxBytes: limit, createOnly, busy: false, complete: false, timer: null };
    this.sessions.set(id, session);
    this.touch(session);
    log.info("Upload opened", { uploadId: id, maxBytes: limit });
    return { uploadId: id, maxBytes: limit, chunkMaxBytes: UPLOAD_CHUNK_MAX_BYTES };
  }

  async append({ uploadId, appId = "", index, contentBase64, chunkSha256 }) {
    const session = this.owned(uploadId, appId);
    if (session.complete) throw fail("UPLOAD_COMPLETE", "This upload is already finished");
    if (session.busy) throw fail("UPLOAD_BUSY", "The previous piece is still being written");
    if (index !== session.next) throw fail("OUT_OF_ORDER", "Upload pieces must arrive in order", { expectedIndex: session.next });
    if (contentBase64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(contentBase64)) throw fail("INVALID_BASE64", "Piece content must be canonical base64");
    const bytes = Buffer.from(contentBase64, "base64");
    if (!bytes.length || bytes.length > UPLOAD_CHUNK_MAX_BYTES || bytes.toString("base64") !== contentBase64) throw fail("INVALID_BASE64", "Piece content exceeds the piece limit");
    if (sha256Of(bytes) !== chunkSha256) throw fail("DIGEST_MISMATCH", "Piece digest does not match its bytes");
    if (session.bytes + bytes.length > session.maxBytes) {
      await this.discard(session);
      throw fail("UPLOAD_TOO_LARGE", "The file is larger than the upload allows");
    }
    session.busy = true;
    try {
      await this.requireSpace(session.directory, bytes.length);
      try { await session.handle.write(bytes); } catch (error) { throw publishStageError(error, "write"); }
    } catch (error) {
      await this.discard(session);
      log.warn("Upload failed while writing", { uploadId, code: error.code, bytes: session.bytes });
      throw error;
    } finally { session.busy = false; }
    session.hash.update(bytes);
    session.bytes += bytes.length;
    session.next += 1;
    this.touch(session);
    return { index, bytes: session.bytes };
  }

  /** Stream the file back from disk and compare it to what was written. */
  async readBack(filePath) {
    const checksum = createHash("sha256");
    let size = 0;
    const handle = await openFile(filePath);
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        checksum.update(buffer.subarray(0, bytesRead)); size += bytesRead;
      }
    } finally { await handle.close(); }
    return { sha256: `sha256:${checksum.digest("hex")}`, size };
  }

  /** A replacing save keeps the permission bits of the file it replaces. `target` is that file: a link was followed to it. */
  async keepMode(session, target) {
    try {
      const before = await lstat(target).catch((error) => { if (error?.code === "ENOENT") return null; throw error; });
      if (!before?.isFile()) return;
      const handle = await open(session.temporary, "r");
      try { await keepMode(handle, before.mode & 0o777); } finally { await handle.close(); }
    } catch (error) { await this.discard(session); throw publishStageError(error, "write"); }
  }

  /**
   * Flush, then publish under the final name. A different destination may be named here (it is confined the same way).
   * FILE_EXISTS keeps the finished bytes so the writer can finish again under another name, or abort.
   */
  async finish({ uploadId, appId = "", resolved = null, expectedBytes = null, expectedSha256 = null }) {
    const session = this.owned(uploadId, appId);
    if (session.busy) throw fail("UPLOAD_BUSY", "The previous piece is still being written");
    session.busy = true;
    let published = false;
    try {
      if (!session.complete) {
        try { await session.handle.sync(); await session.handle.close(); session.handle = null; }
        catch (error) { await this.discard(session); throw publishStageError(error, "write"); }
        session.complete = true;
        session.sha256 = `sha256:${session.hash.digest("hex")}`;
      }
      if (!session.bytes) { await this.discard(session); throw fail("UPLOAD_EMPTY", "Nothing was uploaded"); }
      if (expectedBytes != null && expectedBytes !== session.bytes) { await this.discard(session); throw fail("SIZE_MISMATCH", "The uploaded size differs from the expected size"); }
      if (expectedSha256 != null && expectedSha256 !== session.sha256) { await this.discard(session); throw fail("DIGEST_MISMATCH", "The uploaded content differs from the expected digest"); }
      const { filePath: target, shown } = resolved ? await this.confine(session.home, resolved, session.places) : session;
      if (!session.createOnly) await this.keepMode(session, target);
      try {
        if (session.createOnly) await link(session.temporary, target);   // atomic no-replace; EEXIST also refuses a symlink
        else await rename(session.temporary, target);
      } catch (error) {
        const typed = publishStageError(error, "publish");
        if (typed.code !== "FILE_EXISTS") await this.discard(session);
        else this.touch(session);
        throw typed;
      }
      this.sessions.delete(session.id);
      clearTimeout(session.timer);
      published = true;
      if (session.createOnly) {
        try { await unlink(session.temporary); } catch (error) { if (error?.code !== "ENOENT") throw Object.assign(typedPublishError("PUBLISHED_CLEANUP_FAILED"), { published: true }); }
      }
      try {
        const parent = await open(`${path.dirname(target)}/.`, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      } catch { throw Object.assign(typedPublishError("PUBLISHED_NOT_DURABLE"), { published: true }); }
      const observed = await this.readBack(target);
      if (observed.sha256 !== session.sha256 || observed.size !== session.bytes) {
        throw fail("DURABLE_VERIFY_FAILED", "On-disk file digest differs from the uploaded bytes", { published: true });
      }
      log.info("Upload published", { uploadId, bytes: session.bytes });
      return { success: true, filePath: shown, sha256: observed.sha256, bytes: observed.size, atomic: true };
    } finally { session.busy = false; if (published) await session.places.close(); }
  }

  async abort({ uploadId, appId = "" }) {
    const session = this.sessions.get(uploadId);
    if (!session || session.appId !== appId) return { aborted: false };
    await this.discard(session);
    log.info("Upload aborted", { uploadId, bytes: session.bytes });
    return { aborted: true };
  }
}

export const uploadSessions = new UploadSessions();
