import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rename, statfs as fsStatfs, unlink } from "node:fs/promises";
import { chosenFiles } from "./chosen-files.js";
import { fileSystemType, freeSpaceAt, isPersonalDisk, mountOf, personalDisks } from "./storage-space.js";
import { publishNew, syncPublished } from "./publish-new.js";
import { approvedPlace } from "../permissions/ApprovedPlaces.js";
import { OpenPlaces, inodeNumbers, openFile, placeChanged, usingPlaces } from "./open-places.js";
import path from "node:path";
import { keepMode, Logger, readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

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
 *
 * Destinations are the person's home folder, a disk that they plugged in (isPersonalDisk), and exactly a file that they
 * chose in the save window (chosen-files.js). Outside the home folder no folder is made (a stick that was pulled out must
 * not become one) and nothing is kept for later: recover() publishes without a call, so it stays in the home folder.
 *
 * A replacing upload refuses with FILE_CHANGED when its file was changed while the pieces arrived.
 *
 * `keepPartial` is for content that can't be made again, such as a recording: what was written is never thrown away
 * unless the writer aborts. After a failed write the upload can still be finished with the pieces before it. When the
 * writer goes silent the file is published by itself, and when the session server ended first, recover() does it at the
 * next start. A list in the person's own state folder (KEPT_LIST) names these uploads while they run.
 */

const log = Logger.getLogger("os-core", "UploadSessions");

export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const UPLOAD_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_MAX_SESSIONS = 4;
export const UPLOAD_IDLE_MS = 120_000;
export const UPLOAD_FREE_RESERVE_BYTES = 64 * 1024 * 1024;
/** How often what a kept upload has written is forced to the disk, so that a power cut costs seconds. */
export const KEPT_SYNC_MS = 10_000;
export const KEPT_LIST = ".local/state/appmage/kept-uploads.json";
const KEPT_NAMES = 50;
const KEPT_MISSING_MS = 30 * 24 * 3600_000; // how long a recording is waited for whose folder is gone (a drive that is not connected)

/** Typed messages for every publication stage; they never carry a path or a temporary name. */
export const PUBLISH_MESSAGES = Object.freeze({
  PARENT_NOT_DIRECTORY: "A part of the destination path is a file, not a folder",
  PARENT_NOT_WRITABLE: "The destination folder cannot be written",
  READ_ONLY_FILESYSTEM: "The destination is on a read-only file system",
  NO_SPACE: "There is no space left for the file",
  NAME_TOO_LONG: "The destination file name or path is too long",
  PUBLISH_UNSUPPORTED: "This file system cannot publish a new file atomically",
  FILE_EXISTS: "The destination already exists",
  FILE_CHANGED: "The file was changed by another window or app while it was being saved",
  FILE_TOO_LARGE: "The disk's file system cannot hold a file this large",
  FOLDER_MISSING: "The destination folder does not exist",
  OTHER_DISK: "The upload can only be finished on the disk where it began",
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
  if (errno === "EFBIG") return typedPublishError("FILE_TOO_LARGE");
  if (errno === "ENAMETOOLONG") return typedPublishError("NAME_TOO_LONG");
  return typedPublishError(stageName === "write" ? "WRITE_FAILED" : "CREATE_FAILED");
}

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const sha256Of = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const FAT = 0x4d44, FAT_LARGEST_FILE = 0xffffffff;
const outsideHome = () => fail("PATH_OUTSIDE_HOME", "The destination must be in your home folder, on a disk you plugged in, or a file you chose in the save window");
const inside = (root, target) => target === root || target.startsWith(`${root}/`);

export class UploadSessions {
  constructor({ statfs = fsStatfs, now = () => Date.now(), later = setTimeout, idleMs = UPLOAD_IDLE_MS, reserveBytes = UPLOAD_FREE_RESERVE_BYTES, maxSessions = UPLOAD_MAX_SESSIONS, chosen = chosenFiles, mount = mountOf, disks = personalDisks() } = {}) {
    this.sessions = new Map();
    this.statfs = statfs;
    this.now = now;
    this.later = later;
    this.idleMs = idleMs;
    this.reserveBytes = reserveBytes;
    this.maxSessions = maxSessions;
    this.chosen = chosen;
    this.mount = mount;
    this.disks = disks;
  }

  /**
   * An absolute destination that may be written in pieces, with its folder held open: in the home folder by its name and in
   * fact, on a disk of the person's own by its name and in fact, or exactly the file they chose for this app.
   */
  async confine(home, resolved, places, { appId = "", keepPartial = false } = {}) {
    const root = path.resolve(home);
    if (!path.isAbsolute(resolved) || resolved === root) throw outsideHome();
    const name = path.basename(resolved);
    if (!name || name === "." || name === ".." || /[\x00-\x1f\x7f]/u.test(name) || Buffer.byteLength(name) > 255) throw typedPublishError("NAME_TOO_LONG");
    const real = await approvedPlace(resolved, "target").catch((error) => { throw error.code === "PLACE_NOT_APPROVED" ? error : publishStageError(error, "parent"); });
    const realHome = await realpath(root), atHome = inside(realHome, path.dirname(real));
    if ((inside(root, resolved) || inside(realHome, resolved)) && atHome) {
      const place = await this.openPlace(places, resolved, { make: { mode: 0o700 } });
      return { ...place, plugged: false };
    }
    // A link on a disk into the home folder is not the person's: whoever filled the disk made it.
    const onDisk = inside(this.disks, resolved) || inside(this.disks, real), chosen = this.chosen.has(appId, real);
    if (atHome || (!onDisk && !chosen)) throw outsideHome();
    const place = await this.openPlace(places, resolved);
    // Judged on the folder that is open now, not on its name: nothing mounted or swapped since can change it.
    const { mount, mounts } = await this.mount(place.folder).catch(() => ({}));
    const plugged = isPersonalDisk(mount, mounts, this.disks);
    if (!chosen && !(plugged && (inside(root, resolved) || inside(mount.mountPoint, resolved)))) throw outsideHome();
    if (keepPartial) throw fail("PATH_OUTSIDE_HOME", "An upload that keeps what it has must be inside your home folder");
    return { ...place, plugged };
  }

  async openPlace(places, resolved, options) {
    try {
      const place = await places.target(resolved, options);
      return { directory: `${place.folder}/.`, folder: place.folder, filePath: place.at, shown: place.real };
    } catch (error) {
      if (error.code === "ENOENT") throw typedPublishError("FOLDER_MISSING");
      throw ["PLACE_CHANGED", "PLACE_NOT_APPROVED"].includes(error.code) ? error : publishStageError(error, "parent");
    }
  }

  /** What tells whether a file is still the same one: its size, its time and, where that says something, its inode number. */
  async lookAt(filePath) {
    const info = await lstat(filePath, { bigint: true }).catch((error) => { if (error.code === "ENOENT") return null; throw publishStageError(error, "parent"); });
    if (!info) return "missing";
    const inode = await inodeNumbers()(info, path.dirname(filePath)).catch(() => null);
    return [info.size, info.mtimeNs, inode ?? ""].join(" ");
  }

  async sameDisk(session, folder) {
    const [began, now] = await Promise.all([session.folder, folder].map((view) => this.mount(view).catch(() => ({}))));
    return !began.mount || !now.mount || began.mount.id === now.mount.id;
  }

  async freeBytes(directory) {
    return (await freeSpaceAt(directory, { statfs: this.statfs })).availableBytes;
  }

  /** The reserve keeps the computer working; a disk that was plugged in may be filled. */
  async requireSpace({ directory, plugged }, bytes) {
    let free;
    try { free = await this.freeBytes(directory); } catch { return; }   // an unknown free space is decided by the write itself
    if (free - bytes < (plugged ? 0 : this.reserveBytes)) throw fail("NO_SPACE", "There is not enough free disk space to save the file", { freeBytes: Math.max(0, free) });
  }

  owned(uploadId, appId) {
    const session = this.sessions.get(uploadId);
    if (!session || session.gone || session.appId !== appId) throw fail("UPLOAD_NOT_FOUND", "There is no such upload in progress");
    return session;
  }

  touch(session) {
    clearTimeout(session.timer);
    session.lastActivity = this.now();
    session.timer = this.later(() => {
      log.warn("Idle upload expired", { uploadId: session.id, bytes: session.bytes, kept: session.keepPartial });
      return (session.keepPartial ? this.letGo(session) : this.discard(session)).catch(error => log.warn("Idle upload not closed", { uploadId: session.id, error: error?.message }));
    }, this.idleMs);
    session.timer.unref?.();
  }

  async discard(session) {
    clearTimeout(session.timer);
    session.gone = true;
    // Off the list before it counts as abandoned, or recover() could publish what is being thrown away.
    if (session.keepPartial) await this.forget(session);
    this.sessions.delete(session.id);
    if (session.handle) { try { await session.handle.close(); } catch { /* already failing */ } session.handle = null; }
    try { await unlink(session.temporary); } catch { /* absent */ }
    await session.places.close();
  }

  /** After a failure: a kept upload stays open with what it has, any other one is removed. */
  async giveUp(session) {
    if (session.keepPartial) this.touch(session);
    else await this.discard(session);
  }

  // ---- uploads that keep what they have ------------------------------------------------------------------

  /** Changes the list of kept uploads of one home folder, one change at a time. */
  async changeKept(home, change) {
    const file = path.join(home, KEPT_LIST);
    return withFileLock(file, async () => {
      const list = await readJsonSafe(file, []);
      const before = Array.isArray(list) ? list : [];
      const { next, result } = await change(before);
      if (next !== before) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(file, next, { mode: 0o600 });
      }
      return result;
    });
  }

  async forget(session) {
    await this.changeKept(session.home, list => ({ next: list.filter(entry => entry.id !== session.id) }))
      .catch(error => log.warn("Kept upload not taken off the list", { uploadId: session.id, error: error?.message }));
  }

  /** The writer is gone: publish what it had written. */
  async letGo(session) {
    this.sessions.delete(session.id);
    clearTimeout(session.timer);
    if (session.handle) { try { await session.handle.close(); } catch { /* recover() looks at the file */ } session.handle = null; }
    // The folder can have another name by now; it is still open here, so the list gets the name it has.
    try {
      const dir = await realpath(path.dirname(session.temporary));
      if (dir !== path.dirname(session.shown)) await this.changeKept(session.home, list => ({ next: list.map(entry => (entry?.id === session.id
        ? { ...entry, temporary: path.join(dir, path.basename(session.temporary)), filePath: path.join(dir, path.basename(session.shown)) } : entry)) }));
    } catch (error) { log.warn("The folder of a kept upload was not found", { uploadId: session.id, code: error?.code }); }
    await session.places.close();
    await this.recover({ home: session.home });
  }

  /**
   * Publishes every kept upload that nobody writes to any more, under its name or the next free one ("-2", "-3", ...).
   * With an `appId`, returns the files published for that app since it last asked: [{ filePath, bytes, at }].
   */
  async recover({ home, appId = null }) {
    return this.changeKept(home, async (list) => {
      if (!list.length) return { next: list, result: [] };
      const next = [], result = [];
      for (const entry of list) {
        if (this.sessions.has(entry?.id)) { next.push(entry); continue; }
        let published = entry?.published ? entry : null;
        if (!published) {
          try { published = await this.publishKept(home, entry); }
          catch (error) {
            log.warn("Kept upload could not be published yet", { uploadId: entry?.id, code: error?.code, error: error?.message });
            next.push(entry);
            continue;
          }
        }
        if (!published) continue;
        if (!published.published) { next.push(published); continue; }
        if (appId !== null && published.appId === appId) result.push({ filePath: published.published, bytes: published.bytes, at: published.at });
        else next.push(published);
      }
      return { next, result };
    });
  }

  /** The entry with where its file is now; null when there was nothing in it, the entry as it is while its folder is not there. The list says where, so no call had to name it. */
  async publishKept(home, entry) {
    const target = String(entry?.filePath || ""), part = `.appmage-upload-${entry?.id}.part`;
    const { dir, name, ext } = path.parse(target);
    if (!path.isAbsolute(target) || String(entry?.temporary || "") !== path.join(dir, part) || !inside(await realpath(home), target)) return null;
    return usingPlaces(async (places) => {
      const missing = (error) => { if (error?.code === "ENOENT") return null; throw error; };
      const folder = await places.ownFolder(dir).catch(missing);
      if (!folder) return this.now() - (Number(entry.begun) || 0) < KEPT_MISSING_MS ? entry : null;
      if (folder.real !== dir) throw placeChanged();
      const temporary = `${folder.at}/${part}`, info = await lstat(temporary).catch(missing);
      if (!info?.isFile()) return null;
      if (!info.size) { await unlink(temporary).catch(() => {}); return null; }
      for (let n = 1; n <= KEPT_NAMES; n += 1) {
        const candidate = n === 1 ? `${name}${ext}` : `${name}-${n}${ext}`;
        try { await publishNew(temporary, `${folder.at}/${candidate}`); }
        catch (error) { if (error?.code === "EEXIST") continue; throw publishStageError(error, "publish"); }
        await unlink(temporary).catch(() => {});
        log.info("Kept upload published", { uploadId: entry.id, bytes: info.size });
        return { id: entry.id, appId: entry.appId, published: path.join(dir, candidate), bytes: info.size, at: Math.round(info.mtimeMs) };
      }
      throw typedPublishError("FILE_EXISTS");
    });
  }

  /** What is written so far reaches the disk now and then; the writer never waits for it. */
  syncKept(session) {
    if (session.syncing || this.now() - session.syncedAt < KEPT_SYNC_MS) return;
    session.syncedAt = this.now();
    session.syncing = session.handle.datasync().catch(() => { /* finish() reports it */ }).finally(() => { session.syncing = null; });
  }

  /** All bytes, at the end of what is there: a disk that fills up can take only a part of one write. */
  async writeAll(session, bytes) {
    for (let done = 0; done < bytes.length;) {
      const { bytesWritten } = await session.handle.write(bytes, done, bytes.length - done, session.bytes + done);
      if (!bytesWritten) throw Object.assign(new Error("Nothing was written"), { code: "ENOSPC" });
      done += bytesWritten;
    }
  }

  async begin({ home, resolved, appId = "", maxBytes = UPLOAD_MAX_BYTES, expectedBytes = 0, createOnly = true, keepPartial = false }) {
    if (this.sessions.size >= this.maxSessions) throw fail("TOO_MANY_UPLOADS", "Too many uploads are in progress");
    const limit = Math.min(Math.max(1, Math.trunc(Number(maxBytes) || UPLOAD_MAX_BYTES)), UPLOAD_MAX_BYTES);
    const places = new OpenPlaces(); // the folder stays open until the upload has ended
    const id = randomUUID();
    let where, temporary, handle;
    try {
      where = await this.confine(home, resolved, places, { appId, keepPartial });
      const size = Math.max(0, Number(expectedBytes) || 0);
      if (size > FAT_LARGEST_FILE && (await fileSystemType(where.directory)) === FAT) throw typedPublishError("FILE_TOO_LARGE");
      await this.requireSpace(where, size);
      where.before = createOnly ? null : await this.lookAt(where.filePath);
      temporary = `${path.dirname(where.filePath)}/.appmage-upload-${id}.part`;
      try { handle = await open(temporary, "wx", 0o600); } catch (error) { throw publishStageError(error, "create"); }
    } catch (error) { await places.close(); throw error; }
    const session = { id, appId, home, ...where, places, temporary, handle, hash: createHash("sha256"), bytes: 0, next: 0, maxBytes: limit, createOnly, keepPartial: Boolean(keepPartial), busy: false, complete: false, timer: null, syncing: null, syncedAt: this.now() };
    this.sessions.set(id, session);
    if (session.keepPartial) {
      try { await this.changeKept(home, list => ({ next: [...list, { id, appId, temporary: path.join(path.dirname(where.shown), path.basename(temporary)), filePath: where.shown, begun: this.now() }] })); }
      catch (error) { await this.discard(session); throw publishStageError(error, "create"); }
    }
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
      await this.giveUp(session);
      throw fail("UPLOAD_TOO_LARGE", "The file is larger than the upload allows");
    }
    session.busy = true;
    try {
      await this.requireSpace(session, bytes.length);
      try { await this.writeAll(session, bytes); } catch (error) { throw publishStageError(error, "write"); }
    } catch (error) {
      if (session.keepPartial) await session.handle.truncate(session.bytes).catch(() => { /* finish() compares the size */ });
      await this.giveUp(session);
      log.warn("Upload failed while writing", { uploadId, code: error.code, bytes: session.bytes });
      throw error;
    } finally { session.busy = false; }
    session.hash.update(bytes);
    session.bytes += bytes.length;
    session.next += 1;
    if (session.keepPartial) this.syncKept(session);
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
    } catch (error) { await this.giveUp(session); throw publishStageError(error, "write"); }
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
        try { await session.syncing; await session.handle.sync(); await session.handle.close(); session.handle = null; }
        catch (error) { await this.giveUp(session); throw publishStageError(error, "write"); }
        session.complete = true;
        session.sha256 = `sha256:${session.hash.digest("hex")}`;
      }
      if (!session.bytes) { await this.discard(session); throw fail("UPLOAD_EMPTY", "Nothing was uploaded"); }
      if (expectedBytes != null && expectedBytes !== session.bytes) { await this.giveUp(session); throw fail("SIZE_MISMATCH", "The uploaded size differs from the expected size"); }
      if (expectedSha256 != null && expectedSha256 !== session.sha256) { await this.giveUp(session); throw fail("DIGEST_MISMATCH", "The uploaded content differs from the expected digest"); }
      const { filePath: target, shown, folder } = resolved ? await this.confine(session.home, resolved, session.places, session) : session;
      if (folder !== session.folder && !(await this.sameDisk(session, folder))) { this.touch(session); throw typedPublishError("OTHER_DISK"); }
      if (!session.createOnly) {
        await this.keepMode(session, target);
        // (What is written between this look and the rename is still replaced: no file system offers more.)
        if (target === session.filePath && (await this.lookAt(target)) !== session.before) { this.touch(session); throw typedPublishError("FILE_CHANGED"); }
      }
      try {
        if (session.createOnly) await publishNew(session.temporary, target);   // atomic no-replace; EEXIST also refuses a symlink
        else await rename(session.temporary, target);
      } catch (error) {
        const typed = publishStageError(error, "publish");
        if (typed.code === "FILE_EXISTS") this.touch(session);
        else await this.giveUp(session);
        throw typed;
      }
      clearTimeout(session.timer);
      published = true;
      if (session.keepPartial) await this.forget(session);
      this.sessions.delete(session.id);
      if (session.createOnly) {
        try { await unlink(session.temporary); } catch (error) { if (error?.code !== "ENOENT") throw Object.assign(typedPublishError("PUBLISHED_CLEANUP_FAILED"), { published: true }); }
      }
      try {
        await syncPublished(target);
      } catch { throw Object.assign(typedPublishError("PUBLISHED_NOT_DURABLE"), { published: true }); }
      const observed = await this.readBack(target);
      if (observed.sha256 !== session.sha256 || observed.size !== session.bytes) {
        throw fail("DURABLE_VERIFY_FAILED", "On-disk file digest differs from the uploaded bytes", { published: true });
      }
      log.info("Upload published", { uploadId, bytes: session.bytes });
      const dir = await realpath(path.dirname(target)).catch(() => path.dirname(shown)); // the folder's name now
      return { success: true, filePath: path.join(dir, path.basename(shown)), sha256: observed.sha256, bytes: observed.size, atomic: true };
    } finally { session.busy = false; if (published) await session.places.close(); }
  }

  /** `keep`: a keepPartial upload that can't be finished is published as far as it got; recover() then names the file. */
  async abort({ uploadId, appId = "", keep = false }) {
    const session = this.sessions.get(uploadId);
    if (!session || session.gone || session.appId !== appId) return { aborted: false };
    if (keep && session.keepPartial) {
      if (!session.busy) await this.letGo(session);   // else the running call ends first and the idle time does it
      return { aborted: true };
    }
    await this.discard(session);
    log.info("Upload aborted", { uploadId, bytes: session.bytes });
    return { aborted: true };
  }
}

export const uploadSessions = new UploadSessions();
