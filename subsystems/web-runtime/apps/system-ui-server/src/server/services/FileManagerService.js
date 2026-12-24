import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import fs from "fs";
import fsPromises from "node:fs/promises";
import path from "path";
import crypto from "crypto";
import { spawn as spawnProcess } from "node:child_process";
import chokidar from "chokidar";
import { cachedUserDirectories, readUserDirectories } from "../helpers/user-dirs.js";
import { VirtualArchiveStore, findArchiveSegment as findVirtualArchiveSegment } from "../helpers/virtual-archive.js";

export default class FileManagerService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.activeWatches = new Map(); // path -> { watcher, clients: Set<socketId> }
    // user-private, identity-keyed virtual archive layer; the helper path override exists for host tests only
    this.virtualArchives = new VirtualArchiveStore({
      ...(process.env.APPMAGE_TEST_ENV === "1" && process.env.APPMAGE_TEST_ARCHIVE_HELPER ? { helperPath: process.env.APPMAGE_TEST_ARCHIVE_HELPER } : {}),
      ...(process.env.APPMAGE_TEST_ENV === "1" && process.env.APPMAGE_TEST_ARCHIVE_CACHE ? { cacheRoot: process.env.APPMAGE_TEST_ARCHIVE_CACHE } : {})
    });
  }

  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.configuration = await this.appServer.getService("OSConfigurationService");
    this.processService = await this.appServer.getService("OSProcessService");
    
    // Register zero-copy local HTTP Range-Request file streaming endpoint
    const fileServer = this.appServer.getFileServer();
    if (fileServer && typeof fileServer.registerHandler === "function") {
      this.log.info("FileManagerService: Registering local HTTP range-request file streaming endpoint at /api/files/stream");
      fileServer.registerHandler("/api/files/stream", { access: "session", bytes: "user" }, async (req, res) => {
        try {
          const filePath = req.query.path;
          if (!filePath) {
            return res.status(400).send("Path query parameter is required");
          }

          // Resolve ~ using process env — HTTP routes run in the same process as the
          // session server (UID 1000), so process.env.HOME is always the user home.
          // We intentionally avoid requireCurrentUser() here since HTTP requests have
          // no associated socket session context.
          const userHome = process.env.HOME || `/home/${process.env.USER || "appmage"}`;
          let resolvedPath = path.resolve(filePath.replace(/^~/, userHome));

          // Check if inside virtual archive
          const archiveInfo = await this.findArchiveSegment(resolvedPath);
          if (archiveInfo) {
            try {
              resolvedPath = await this.extractVirtualFile(archiveInfo.archivePath, archiveInfo.virtualPath);
            } catch (error) {
              const missing = ["ENTRY_NOT_FOUND", "ARCHIVE_NOT_FOUND"].includes(error?.code);
              return res.status(missing ? 404 : (error?.code === "TOO_LARGE" ? 413 : 400)).send(error?.message || "The archive entry cannot be opened");
            }
          }

          let statVal;
          try { statVal = await fsPromises.stat(resolvedPath); } catch { return res.status(404).send("File not found"); }
          if (!statVal.isFile()) {
            return res.status(400).send("Path is not a file");
          }

          const ext = path.extname(resolvedPath).toLowerCase();
          const mimeTypes = {
            ".mp3": "audio/mpeg",
            ".wav": "audio/wav",
            ".flac": "audio/flac",
            ".ogg": "audio/ogg",
            ".m4a": "audio/mp4",
            ".aac": "audio/aac",
            ".opus": "audio/opus",
            ".webm": "video/webm",
            ".mp4": "video/mp4",
            ".mkv": "video/x-matroska",
            ".mov": "video/quicktime",
            ".avi": "video/x-msvideo",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".svg": "image/svg+xml"
          };
          const mimeType = mimeTypes[ext] || "application/octet-stream";

          // Set CORS-safe headers and MIME type so browser can decode and seek media
          res.set("Content-Type", mimeType);
          // A user file is data, never an OS page: opened directly it runs in an opaque sandbox without scripts,
          // and the browser never re-guesses its type (Files usage: S2). <img>/<video>/fetch users are unaffected.
          res.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
          res.set("X-Content-Type-Options", "nosniff");
          res.set("Accept-Ranges", "bytes");
          res.set("Cache-Control", "no-cache");

          // res.sendFile() in our framework automatically handles
          // HTTP Range Requests (206 Partial Content) for seeking/scrubbing media!
          res.sendFile(resolvedPath);
        } catch (err) {
          this.log.error(`FileManagerService: Error streaming file: ${err.message}`);
          res.status(500).send(err.message);
        }
      });
    }
  }

  /**
   * The person's standard folders: the one resolver every app uses (user-home-persistence.md, User folders U2).
   * XDG-aware (~/.config/user-dirs.dirs), falling back to the standard name, never bare home. Synchronous callers get
   * the last map read; refreshUserDirectories() re-reads the file when it changed (the RPCs call it first).
   */
  getUserDirectories(user = this.identity.requireCurrentUser()) {
    return cachedUserDirectories(user.home || `/home/${user.username}`);
  }

  async refreshUserDirectories(user = this.identity.requireCurrentUser()) {
    return readUserDirectories(user.home || `/home/${user.username}`);
  }

  // --- Directory Watcher Management ---

  async watchDirectory(socketId, directoryPath, { pinned = null } = {}) {
    const resolvedPath = path.resolve(directoryPath);
    if (pinned) return this.#watchPinned(socketId, resolvedPath, pinned);
    // async existence check (no sync I/O on the RPC path); the map is consulted only after it, so two racing calls
    // still share one watcher
    if (!(await fsPromises.stat(resolvedPath).catch(() => null))) return;

    if (this.activeWatches.has(resolvedPath)) {
      const entry = this.activeWatches.get(resolvedPath);
      entry.clients.add(socketId);
    } else {
      this.log.info(`FileManagerService: Starting watcher on ${resolvedPath}`);
      const watcher = chokidar.watch(resolvedPath, {
        ignoreInitial: true,
        depth: 0,
        awaitWriteFinish: {
          stabilityThreshold: 300,
          pollInterval: 100
        }
      });

      const entry = { watcher, clients: new Set([socketId]) };
      this.activeWatches.set(resolvedPath, entry);

      const notifyChange = (event, itemPath) => {
        this.log.debug(`FileManagerService: File change (${event}) detected in ${resolvedPath}: ${itemPath}`);
        if (this.appServer?.io) {
          // Notify only clients watching this path
          for (const sId of entry.clients) {
            this.appServer.io.to(sId).emit("directory-changed", {
              directoryPath: resolvedPath,
              event,
              itemPath
            });
          }
        }
      };

      watcher.on("add", (p) => notifyChange("add", p));
      watcher.on("change", (p) => notifyChange("change", p));
      watcher.on("unlink", (p) => notifyChange("unlink", p));
      watcher.on("addDir", (p) => notifyChange("addDir", p));
      watcher.on("unlinkDir", (p) => notifyChange("unlinkDir", p));
      watcher.on("error", (err) => this.log.error(`FileManagerService watcher error: ${err.message}`));
    }
  }

  /**
   * Watches an open folder (open-places.js) and never lists it by its name again: for an installed app, which may not learn
   * the names in a folder that took this one's place. Closes the places when it ends.
   */
  #watchPinned(socketId, resolvedPath, { places, at }) {
    const key = `${resolvedPath}\0${socketId}`;
    const before = this.activeWatches.get(key);
    if (before) return places.close();
    const pending = new Map();
    const watcher = fs.watch(`${at}/.`, (kind, name) => {
      if (!name) return;
      clearTimeout(pending.get(name));
      pending.set(name, setTimeout(async () => {
        pending.delete(name);
        const there = await fsPromises.lstat(`${at}/${name}`).catch(() => null);
        if (!this.activeWatches.has(key)) return;
        const event = !there ? "unlink" : kind === "change" ? "change" : there.isDirectory() ? "addDir" : "add";
        this.appServer?.io?.to(socketId).emit("directory-changed", { directoryPath: resolvedPath, event, itemPath: path.join(resolvedPath, String(name)) });
      }, 300));
    });
    watcher.on("error", (error) => this.log.error(`FileManagerService watcher error: ${error.message}`));
    this.activeWatches.set(key, { clients: new Set([socketId]), watcher: { close: () => { for (const timer of pending.values()) clearTimeout(timer); watcher.close(); places.close().catch(() => {}); } } });
  }

  unwatchDirectory(socketId, directoryPath) {
    const pinned = `${path.resolve(directoryPath)}\0${socketId}`;
    const resolvedPath = this.activeWatches.has(pinned) ? pinned : path.resolve(directoryPath);
    if (!this.activeWatches.has(resolvedPath)) return;

    const entry = this.activeWatches.get(resolvedPath);
    entry.clients.delete(socketId);

    if (entry.clients.size === 0) {
      this.log.info(`FileManagerService: Stopping watcher on ${resolvedPath} (no clients left)`);
      entry.watcher.close();
      this.activeWatches.delete(resolvedPath);
    }
  }

  unwatchAllForClient(socketId) {
    for (const [dirPath, entry] of this.activeWatches.entries()) {
      if (entry.clients.has(socketId)) {
        this.unwatchDirectory(socketId, dirPath.split("\0")[0]);
      }
    }
  }

  // --- Virtual Archive Filesystem Layer ---
  // Everything below is a thin adapter over VirtualArchiveStore: structured libarchive helper, private identity-keyed cache,
  // bounded async work. Nothing here shells out, parses human listings or touches the file system synchronously.

  // The first regular archive file on the way down a path, as { archivePath, virtualPath }, or null.
  async findArchiveSegment(fullPath) {
    return findVirtualArchiveSegment(fullPath);
  }

  // Structured, normalised entries of an archive: [{ name, size, mtime, isDir, type }]
  async getArchiveFiles(archivePath) {
    const { entries } = await this.virtualArchives.listing(archivePath);
    return [...entries.values()].map(({ name, size, mtime, isDir, type }) => ({ name, size, mtime, isDir, type }));
  }

  // Direct children of one virtual folder, honest about what could not be represented.
  async listArchiveDirectory(archive, virtualDirPath) {
    const { children } = await this.virtualArchives.listDirectory(archive, virtualDirPath);
    return children;
  }

  async statArchiveEntry(archive, virtualPath) {
    return this.virtualArchives.statEntry(archive, virtualPath);
  }

  // A private cached copy of one regular member.
  async extractVirtualFile(archive, virtualFilePath) {
    return this.virtualArchives.extract(archive, virtualFilePath);
  }
}

function moveError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const ERRNO = { ENOENT: 2, EEXIST: 17, EXDEV: 18, EINVAL: 22, ENOSYS: 38, ENOTEMPTY: 39, EOPNOTSUPP: 95 };

/**
 * The one atomic no-replace primitive is the shared `publishEntry` helper (renameat2 RENAME_NOREPLACE). This adapter maps
 * its outcome to an errno-style number so the policy code stays independent of the transport; an unconfirmed outcome is
 * thrown, never guessed.
 */
async function defaultRenameNoReplace(source, destination) {
  const { publishEntry } = await import("../helpers/file-entry-publication.js");
  try {
    // production always uses the installed helper; host tests (APPMAGE_TEST_ENV=1) may point at the repository copy
    const helperPath = process.env.APPMAGE_TEST_ENV === "1" ? process.env.APPMAGE_TEST_FILE_ENTRY_HELPER : undefined;
    await publishEntry(source, destination, { onConflict: "refuse", ...(helperPath ? { helperPath } : {}) });
    return 0;
  } catch (error) {
    const byCode = { TARGET_EXISTS: ERRNO.EEXIST, EEXIST: ERRNO.EEXIST, ENOENT: ERRNO.ENOENT, EXDEV: ERRNO.EXDEV, ENOTEMPTY: ERRNO.ENOTEMPTY, EINVAL: ERRNO.EINVAL, ENOSYS: ERRNO.ENOSYS, EOPNOTSUPP: ERRNO.EOPNOTSUPP };
    if (error?.code in byCode) return byCode[error.code];
    throw moveError(error?.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "MOVE_FAILED", error?.message || "The atomic move failed", { cause: error?.code });
  }
}

const sameFileIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;

/** Remove the source of a copy-based move only while it is still exactly the object that was copied. */
async function removeCopiedSource(fsp, source, before) {
  const now = await fsp.lstat(source).catch(() => null);
  if (!now) return;
  if (!sameFileIdentity(before, now)) {
    throw moveError("SOURCE_CHANGED", "The source changed while it was being moved; it was kept and the copy was left at the destination", { source });
  }
  await fsp.unlink(source);
}

/**
 * Move one entry to an exact destination name with an explicit conflict policy.
 *
 * `refuse` is atomic against a competing writer through the shared renameat2(RENAME_NOREPLACE) publication helper for
 * files, symlinks and directories; without that primitive files fall back to link()+unlink() (still atomic no-replace) and directories fail
 * closed. `replace` is POSIX rename() and still fails truthfully for a non-empty directory or a type mismatch.
 * Across devices only a single file or symlink can be moved: it is published under a temporary name in the destination
 * folder and then linked (refuse) or renamed (replace) into place, and the source is removed only if it is unchanged;
 * a directory across devices is refused with CROSS_DEVICE_DIRECTORY, never copied-and-deleted here.
 */
export async function moveEntry(source, destination, { onConflict = "refuse", renameNoReplace } = {}) {
  const fsp = fs.promises;
  if (!["refuse", "replace"].includes(onConflict)) throw moveError("INVALID_CONFLICT_POLICY", "onConflict must be refuse or replace");
  if (source === destination) throw moveError("SAME_PATH", "Source and destination are the same");
  const sourceInfo = await fsp.lstat(source).catch(() => null);
  if (!sourceInfo) throw moveError("SOURCE_MISSING", "Source path does not exist");
  if (sourceInfo.isDirectory() && destination.startsWith(`${source}${path.sep}`)) {
    throw moveError("MOVE_INTO_SELF", "A folder cannot be moved into itself");
  }
  const parentInfo = await fsp.stat(path.dirname(destination)).catch(() => null);
  if (!parentInfo?.isDirectory()) throw moveError("DESTINATION_PARENT_MISSING", "The destination folder does not exist");
  const taken = () => moveError("TARGET_EXISTS", `"${path.basename(destination)}" already exists`, { path: destination });
  const isDirectory = sourceInfo.isDirectory();

  // publish a file or symlink on the destination device under a temporary name, then put it in place
  const crossDevice = async () => {
    if (isDirectory) throw moveError("CROSS_DEVICE_DIRECTORY", "A folder cannot be moved across devices here; copy it and remove the original instead", { path: destination });
    const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${crypto.randomUUID()}.part`);
    try {
      if (sourceInfo.isSymbolicLink()) await fsp.symlink(await fsp.readlink(source), temporary);
      else {
        const { openFile } = await import("../helpers/open-places.js");
        const input = await openFile(source); // the file that was looked at, not what has its name by now
        try {
          if (!sameFileIdentity(sourceInfo, await input.stat())) throw moveError("SOURCE_CHANGED", "The source changed while it was being moved", { source });
          await fsp.copyFile(`/proc/self/fd/${input.fd}`, temporary, fs.constants.COPYFILE_EXCL);
        } finally { await input.close(); }
      }
      if (onConflict === "replace") {
        await fsp.rename(temporary, destination);
      } else {
        try {
          await fsp.link(temporary, destination);
        } catch (error) {
          if (error.code === "EEXIST") throw taken();
          throw error;
        }
        await fsp.unlink(temporary);
      }
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      throw error;
    }
    await removeCopiedSource(fsp, source, sourceInfo);
    return { moved: true, replaced: onConflict === "replace" ? "possible" : false, crossDevice: true };
  };

  if (onConflict === "replace") {
    try {
      await fsp.rename(source, destination);
      return { moved: true, replaced: "possible", crossDevice: false };
    } catch (error) {
      if (error.code === "EXDEV") return crossDevice();
      throw error;
    }
  }

  const primitive = renameNoReplace === undefined ? defaultRenameNoReplace : renameNoReplace;
  if (primitive) {
    const errno = await primitive(source, destination);
    if (errno === 0) return { moved: true, replaced: false, crossDevice: false };
    if (errno === ERRNO.EEXIST || errno === ERRNO.ENOTEMPTY) throw taken();
    if (errno === ERRNO.ENOENT) throw moveError("SOURCE_MISSING", "Source path does not exist");
    if (errno === ERRNO.EXDEV) return crossDevice();
    if (errno !== ERRNO.EINVAL && errno !== ERRNO.ENOSYS && errno !== ERRNO.EOPNOTSUPP) {
      throw moveError("MOVE_FAILED", `The move failed (errno ${errno})`, { errno });
    }
    // the filesystem has no NOREPLACE support: fall through to the link based file path below
  }
  if (isDirectory) throw moveError("ATOMIC_MOVE_UNAVAILABLE", "No atomic no-replace rename is available for folders on this system", { path: destination });
  try {
    if (sourceInfo.isSymbolicLink()) await fsp.symlink(await fsp.readlink(source), destination);
    else await fsp.link(source, destination);
  } catch (error) {
    if (error.code === "EEXIST") throw taken();
    if (error.code === "EXDEV") return crossDevice();
    throw error;
  }
  await removeCopiedSource(fsp, source, sourceInfo);
  return { moved: true, replaced: false, crossDevice: false };
}

/**
 * Run one archive tool as the current (non-root) user with an owned child handle: no shell, no unit, no quoting.
 * Completion is the child's real exit (`close`); an `error` event is never exit proof for a spawned child. stop() signals
 * exactly that handle and resolves only after the exit is confirmed (SIGTERM, then a bounded SIGKILL).
 * `monitor` runs single-flight, one pass after another, and fails CLOSED: a monitor error stops the tool with the reason
 * MONITOR_FAILED, and a named limit stops it with that limit. Callers also run a final check after the exit.
 */
export function runOwnedTool({ command, args, stdio = [], expectedUid = null, deadlineMs = 10 * 60_000, stderrCap = 64 * 1024, monitor = null, monitorMs = 500, termWaitMs = 5000, killWaitMs = 2000 }) {
  if (typeof process.getuid === "function") {
    const uid = process.getuid();
    if (uid === 0) throw Object.assign(new Error("Archive tools do not run as root"), { code: "ROOT_NOT_ALLOWED" });
    if (expectedUid !== null && Number(expectedUid) !== uid) throw Object.assign(new Error("The session user does not match the requested user"), { code: "IDENTITY_MISMATCH" });
  }
  const child = spawnProcess(command, args, { stdio: ["ignore", "ignore", "pipe", ...stdio], shell: false, env: childEnvironment() });
  let stderr = "";
  let exited = false;
  let exitInfo = null;
  let reason = null;
  let spawnError = null;
  const waiters = [];
  const settle = () => { if (exited) return; exited = true; for (const waiter of waiters.splice(0)) waiter(); };
  child.stderr?.on("data", chunk => { if (stderr.length < stderrCap) stderr = `${stderr}${chunk}`.slice(0, stderrCap); });
  child.on("close", (code, signal) => { exitInfo = { code, signal }; settle(); });
  child.on("error", error => {
    spawnError = error;
    // a process that never started is gone; for a started child only 'close' proves the exit
    if (child.pid === undefined) { exitInfo = { code: null, signal: null }; settle(); }
  });
  const waitExit = ms => (exited ? Promise.resolve(true) : new Promise(resolve => {
    const timer = setTimeout(() => { const index = waiters.indexOf(done); if (index >= 0) waiters.splice(index, 1); resolve(false); }, ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    waiters.push(done);
  }));
  const stop = async (why = "cancelled") => {
    reason ||= why;
    if (exited) return;
    try { child.kill("SIGTERM"); } catch { /* the confirmed exit below is what counts */ }
    if (await waitExit(termWaitMs)) return;
    try { child.kill("SIGKILL"); } catch { /* the confirmed exit below is what counts */ }
    if (!(await waitExit(killWaitMs))) throw Object.assign(new Error("The archive tool did not confirm its exit"), { code: "STOP_UNCONFIRMED" });
  };
  const deadline = setTimeout(() => { stop("deadline").catch(() => {}); }, deadlineMs);
  let monitoring = true;
  if (monitor) {
    (async () => {
      while (monitoring && !exited && !reason) {
        await new Promise(resolve => setTimeout(resolve, monitorMs));
        if (!monitoring || exited || reason) break;
        try {
          const exceeded = await monitor();
          if (exceeded) { await stop(exceeded).catch(() => {}); break; }
        } catch {
          // an unreadable limit is a limit that cannot be shown to hold: stop rather than run unbounded
          await stop("MONITOR_FAILED").catch(() => {});
          break;
        }
      }
    })();
  }
  const done = (async () => {
    // no timer here: a huge setTimeout delay overflows to 1 ms, which once made "done" resolve before the tool exited
    if (!exited) await new Promise(resolve => waiters.push(resolve));
    monitoring = false;
    clearTimeout(deadline);
    return { code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, spawnError, stderr: stderr.trim(), stopReason: reason };
  })();
  return { child, done, stop, get exited() { return exited; } };
}

/**
 * Bounded lstat walk: entry count and total file bytes below a folder. Directories are read entry by entry (opendir) so a
 * huge folder is never loaded whole, the entry cap is enforced while reading, and any I/O failure is thrown, not skipped.
 */
export async function measureTree(root, { maxEntries = 200_000, maxBytes = 20 * 1024 ** 3, opendir = null } = {}) {
  const fsp = fs.promises;
  let entries = 0;
  let bytes = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    const info = await fsp.lstat(current);
    entries += 1;
    if (entries > maxEntries) return { entries, bytes, exceeded: "TOO_MANY_ENTRIES" };
    if (info.isFile()) {
      bytes += info.size;
      if (bytes > maxBytes) return { entries, bytes, exceeded: "TOO_LARGE" };
    }
    if (info.isDirectory()) {
      const directory = await (opendir || fsp.opendir.bind(fsp))(current);
      try {
        for await (const entry of directory) {
          // the queue itself is bounded by the cap: stop reading names the moment the total would pass it
          if (entries + pending.length >= maxEntries) return { entries: entries + pending.length + 1, bytes, exceeded: "TOO_MANY_ENTRIES" };
          pending.push(path.join(current, entry.name));
        }
      } finally {
        // a completed for-await already closed the Dir: only that outcome is expected, and some runtimes return no promise
        // from close() at all (installed Bun). A real I/O failure is still thrown, never swallowed.
        try { await directory.close(); } catch (error) { if (error?.code !== "ERR_DIR_CLOSED") throw error; }
      }
    }
  }
  return { entries, bytes, exceeded: null };
}
