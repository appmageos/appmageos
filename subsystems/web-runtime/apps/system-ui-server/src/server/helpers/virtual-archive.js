import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { chmod, lstat, mkdir, opendir, realpath, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { forChild } from "./open-places.js";

/**
 * Virtual archive layer for Files (browse, metadata, preview and open of a member without extracting the archive).
 *
 * One responsibility: turn "archive + virtual path" into either a bounded structured listing or a private cached copy of one
 * regular member. Everything about an archive comes from the out-of-process libarchive helper
 * (`appmage-archive-entry.py`): no shell, no member-name patterns, no parsing of human listings. The cache is user private,
 * its file names are derived from the archive identity and the entry index (never from a member name), every directory and
 * file in it is verified before it is trusted, and a replaced archive can never be served from an older cache entry.
 *
 * Resource model: at most `maxHelpers` helper processes at once, a bounded listing cache (LRU by archive count and total
 * entries), a hard cache byte budget that is reserved BEFORE extraction work starts, and a prune that never removes a folder
 * with an active read and reports when it cannot make room instead of overclaiming.
 */

export const ARCHIVE_SUFFIXES = [".zip", ".tar.gz", ".tar.xz", ".tgz", ".tar.bz2", ".tbz2", ".tar", ".7z", ".rar"];

const DEFAULTS = {
  maxEntries: 20_000,
  maxInferredEntries: 20_000,
  maxDepth: 64,
  maxMemberBytes: 1024 ** 3,
  maxCacheBytes: 4 * 1024 ** 3,
  cacheTtlMs: 24 * 60 * 60_000,
  maxCacheFolders: 2048,
  maxFolderFiles: 4096,
  listDeadlineMs: 60_000,
  readDeadlineMs: 10 * 60_000,
  listStdoutCap: 24 * 1024 * 1024,
  readStdoutCap: 64 * 1024,
  killWaitMs: 5000,
  maxHelpers: 2,
  slotWaitMs: 60_000,
  maxListings: 8,
  maxListingEntries: 60_000
};

export function isArchiveName(filePath) {
  const lower = String(filePath).toLowerCase();
  return ARCHIVE_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

function archiveError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** The first regular archive file on the way down a path, as { archivePath, virtualPath }, or null. Fully async. */
export async function findArchiveSegment(fullPath) {
  const resolved = path.resolve(String(fullPath));
  const parts = resolved.split(path.sep);
  let current = "";
  for (let index = 1; index < parts.length; index++) {
    current += path.sep + parts[index];
    let info;
    try { info = await stat(current); } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
      throw error;
    }
    if (info.isFile()) {
      if (!isArchiveName(current)) return null;
      return { archivePath: current, virtualPath: parts.slice(index + 1).join("/") };
    }
  }
  return null;
}

/** A member path is acceptable only as a relative, normalised, NUL-free, `..`-free sequence of segments. */
export function normalizeMemberName(raw) {
  if (typeof raw !== "string" || raw.includes("\0") || raw.includes("\\")) return null;
  let name = raw;
  while (name.startsWith("./")) name = name.slice(2);
  name = name.replace(/\/+$/u, "");
  if (!name || name.startsWith("/") || name === ".") return null;
  const segments = name.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) return null;
  return name;
}

export function normalizeVirtualPath(raw) {
  if (raw === "" || raw === "/" || raw === undefined || raw === null) return "";
  return normalizeMemberName(String(raw)) ?? null;
}

/**
 * Close a directory handle that a completed for-await may already have closed. Some runtimes (the installed Bun) return no
 * promise from close(), others reject ERR_DIR_CLOSED: only that already-closed outcome is expected, a real failure throws.
 */
export async function closeDirectory(directory) {
  try { await directory.close(); } catch (error) { if (error?.code !== "ERR_DIR_CLOSED") throw error; }
}

/** An archive is a path, or { path, at }: `at` leads to the opened file (open-places.js), whatever has its name now. */
const namedArchive = (archive) => (typeof archive === "string" ? { path: archive, at: archive } : archive);

const identityKey = identity => `${identity.dev}:${identity.ino}:${identity.size}:${identity.mtimeNs}:${identity.ctimeNs}`;
const decimal = /^\d{1,30}$/u;
const KINDS = new Set(["file", "dir", "symlink", "hardlink", "other"]);

/** Strict schema check of the helper's list result: anything malformed is an explicit failure, never partially trusted. */
function validateListing(raw, maxEntries) {
  const bad = what => archiveError("ARCHIVE_HELPER_FAILED", `The archive helper returned a malformed listing (${what})`);
  if (!raw || raw.success !== true || typeof raw.truncated !== "boolean" || !Array.isArray(raw.entries)) throw bad("shape");
  const identity = raw.identity;
  if (!identity || !["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => typeof identity[key] === "string" && decimal.test(identity[key]))) throw bad("identity");
  if (raw.entries.length > maxEntries) throw bad("too many entries");
  raw.entries.forEach((item, position) => {
    if (!item || item.index !== position) throw bad("index");
    if (typeof item.nameB64 !== "string" || typeof item.name !== "string" || typeof item.validUtf8 !== "boolean" || typeof item.nameTooLong !== "boolean") throw bad("name");
    if (!KINDS.has(item.type)) throw bad("type");
    if (item.size !== null && !(Number.isSafeInteger(item.size) && item.size >= 0)) throw bad("size");
    if (!Number.isSafeInteger(item.mtime) || typeof item.encrypted !== "boolean") throw bad("fields");
  });
  return raw;
}

export class VirtualArchiveStore {
  constructor({ cacheRoot = null, helperPath = "/usr/lib/appmage/appmage-archive-entry.py", uid = typeof process.getuid === "function" ? process.getuid() : null, opendir: openDirectory = opendir, ...limits } = {}) {
    this.openDirectory = openDirectory;
    this.cacheRoot = cacheRoot || path.join(process.env.XDG_RUNTIME_DIR && path.isAbsolute(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : path.join(os.homedir(), ".cache"), "appmage-archive-preview");
    this.helperPath = helperPath;
    this.uid = uid;
    this.limits = { ...DEFAULTS, ...limits };
    this.listings = new Map();      // archivePath -> { key, listing }, insertion order is the LRU order
    this.inFlight = new Map();      // single flight per listing / member / prune
    this.activeFolders = new Set(); // cache folders with a read in progress: never pruned
    this.reserved = 0;              // bytes promised to extractions that have not been published yet
    this.helperSlots = 0;
    this.helperWaiters = [];
    this.roomLock = Promise.resolve(); // budget decisions are serialised: each caller needs its own answer, not a shared one
  }

  async #serialised(work) {
    const previous = this.roomLock;
    let release;
    this.roomLock = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }

  async #singleFlight(key, work) {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = (async () => { try { return await work(); } finally { this.inFlight.delete(key); } })();
    this.inFlight.set(key, promise);
    return promise;
  }

  async #slot() {
    if (this.helperSlots >= this.limits.maxHelpers) {
      await new Promise((resolve, reject) => {
        const waiter = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          this.helperWaiters = this.helperWaiters.filter(item => item !== waiter);
          reject(archiveError("HELPER_BUSY", "All archive helper slots are in use (a stopped helper may not have exited yet)"));
        }, this.limits.slotWaitMs);
        this.helperWaiters.push(waiter);
      });
    } else this.helperSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.helperWaiters.shift();
      if (next) next(); else this.helperSlots -= 1;
    };
  }

  /**
   * One bounded helper run. Success is trusted only as: the process really exited (`close`), with status 0, having written
   * exactly one JSON line that says success. A timeout or output overflow kills the process and the call rejects only after
   * the exit is CONFIRMED; if it cannot be confirmed the error is STOP_UNCONFIRMED and the caller must not touch the output.
   */
  async #runHelper(args, { deadlineMs, stdoutCap }) {
    const release = await this.#slot();
    try {
      return await new Promise((resolve, reject) => {
        let exitedResolve;
        const exited = new Promise(done => { exitedResolve = done; });
        const given = forChild(args);
        const child = spawn("python3", ["-I", this.helperPath, ...given.args], { stdio: ["ignore", "pipe", "ignore", ...given.stdio], env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C.UTF-8" } });
        const chunks = [];
        let size = 0;
        let stopReason = null;
        let closed = false;
        let settled = false;
        let killTimer = null;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          clearTimeout(killTimer);
          if (error) reject(error); else resolve(value);
        };
        const stop = reason => {
          if (stopReason || closed) return;
          stopReason = reason;
          try { child.kill("SIGKILL"); } catch { /* the process is already gone or cannot be signalled */ }
          // the slot (and, for a read, the caller's reservation) stays held until the process REALLY closes: `exited` says when
          killTimer = setTimeout(() => finish(archiveError("STOP_UNCONFIRMED", "The archive helper could not be confirmed stopped", { reason, exited })), this.limits.killWaitMs);
        };
        const deadline = setTimeout(() => stop("deadline"), deadlineMs);
        child.stdout.on("data", chunk => {
          size += chunk.length;
          if (size > stdoutCap) { stop("overflow"); return; }
          if (!stopReason) chunks.push(chunk);
        });
        child.on("error", error => {
          // an error before a pid exists is a failed launch; once a child exists only its close settles the run
          if (!child.pid) { closed = true; release(); exitedResolve(); finish(archiveError("ARCHIVE_HELPER_UNAVAILABLE", `The archive helper could not start (${error.code || "error"})`)); }
        });
        child.on("close", (code, signal) => {
          closed = true;
          release();
          exitedResolve();
          if (stopReason === "deadline") return finish(archiveError("DEADLINE_EXCEEDED", "The archive helper did not finish in time"));
          if (stopReason === "overflow") return finish(archiveError("TOO_LARGE", "The archive helper output is too large"));
          const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
          let parsed = null;
          try { parsed = lines.length === 1 ? JSON.parse(lines[0]) : null; } catch { parsed = null; }
          if (!parsed || typeof parsed !== "object" || signal) return finish(archiveError("ARCHIVE_HELPER_FAILED", "The archive helper returned no single result"));
          // exit status and the reported outcome must agree: a "success" line from a process that failed is not trusted
          if ((code === 0) !== (parsed.success === true)) return finish(archiveError("ARCHIVE_HELPER_FAILED", "The archive helper status and result disagree"));
          return finish(null, parsed);
        });
      });
    } catch (error) {
      // a launch that never produced a process, or any failure before one existed, must not leak the slot; for a live
      // process the slot is released by its close event above (release is idempotent)
      if (error?.code !== "STOP_UNCONFIRMED") release();
      throw error;
    }
  }

  /** Private cache root: created 0700 and re-verified (real directory, ours, no group/other access) before every use. */
  async ensureRoot() {
    const verify = async () => {
      const info = await lstat(this.cacheRoot);
      if (!info.isDirectory() || info.isSymbolicLink()) throw archiveError("ARCHIVE_CACHE_UNSAFE", "The archive cache is not a plain directory");
      if (this.uid !== null && info.uid !== this.uid) throw archiveError("ARCHIVE_CACHE_UNSAFE", "The archive cache belongs to another user");
      if ((info.mode & 0o077) !== 0) {
        await chmod(this.cacheRoot, 0o700);
        const again = await lstat(this.cacheRoot);
        if ((again.mode & 0o077) !== 0) throw archiveError("ARCHIVE_CACHE_UNSAFE", "The archive cache is accessible to other users");
      }
    };
    try { await verify(); return this.cacheRoot; } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await mkdir(this.cacheRoot, { recursive: true, mode: 0o700 });
    await verify();
    return this.cacheRoot;
  }

  /** A cache folder is trusted only as a real directory owned by the session user with no group/other access. */
  async #verifyFolder(folder) {
    const info = await lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink() || (this.uid !== null && info.uid !== this.uid) || (info.mode & 0o077) !== 0) {
      throw archiveError("ARCHIVE_CACHE_UNSAFE", "An archive cache folder is not private to this user");
    }
    const rootReal = await realpath(this.cacheRoot);
    if (path.dirname(await realpath(folder)) !== rootReal) throw archiveError("ARCHIVE_CACHE_UNSAFE", "An archive cache folder is outside the cache root");
  }

  /** A cached member is trusted only as a plain, private, regular file of exactly the expected size. */
  async #cachedFileOk(file, expectedSize) {
    const info = await lstat(file).catch(() => null);
    if (!info) return false;
    if (!info.isFile() || info.isSymbolicLink() || (this.uid !== null && info.uid !== this.uid) || (info.mode & 0o077) !== 0 || info.nlink !== 1) return false;
    return expectedSize === null || info.size === expectedSize;
  }

  async #currentKey({ path: archivePath, at }) {
    // stat follows a symlinked archive exactly as the helper's descriptor does; identity is that of the real file
    const info = await stat(at, { bigint: true }).catch(error => {
      if (error?.code === "ENOENT") throw archiveError("ARCHIVE_NOT_FOUND", `Archive not found: ${archivePath}`);
      throw error;
    });
    if (!info.isFile()) throw archiveError("ARCHIVE_NOT_REGULAR", "The archive is not a regular file");
    return identityKey({ dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs });
  }

  #rememberListing(archivePath, record) {
    this.listings.delete(archivePath);
    this.listings.set(archivePath, record);
    let entries = 0;
    for (const item of this.listings.values()) entries += item.listing.entries.size;
    while (this.listings.size > this.limits.maxListings || (entries > this.limits.maxListingEntries && this.listings.size > 1)) {
      const oldest = this.listings.keys().next().value;
      entries -= this.listings.get(oldest).listing.entries.size;
      this.listings.delete(oldest);
    }
  }

  /** Bounded structured listing, normalised, with synthesised folders and explicit counts of what cannot be represented. */
  async listing(archive, { force = false } = {}) {
    const { path: archivePath, at } = namedArchive(archive);
    if (!isArchiveName(archivePath)) throw archiveError("ARCHIVE_UNSUPPORTED", `Unsupported archive format: ${archivePath}`);
    const current = await this.#currentKey({ path: archivePath, at });
    return this.#singleFlight(`list:${archivePath}\0${current}`, async () => {
      const cached = this.listings.get(archivePath);
      if (!force && cached && cached.key === current) { this.#rememberListing(archivePath, cached); return cached.listing; }
      this.listings.delete(archivePath);
      const raw = await this.#runHelper(["list", at, "--max-entries", String(this.limits.maxEntries)], { deadlineMs: this.limits.listDeadlineMs, stdoutCap: this.limits.listStdoutCap });
      if (!raw.success) throw archiveError(raw.code || "ARCHIVE_FAILED", `Failed to read archive: ${raw.code || "unknown error"}`);
      validateListing(raw, this.limits.maxEntries);
      // an incomplete membership is never cached or served: a partial listing would silently hide entries
      if (raw.truncated) throw archiveError("TOO_MANY_ENTRIES", `The archive has more entries than can be browsed (limit ${this.limits.maxEntries})`);
      const listing = this.#build(archivePath, raw);
      this.#rememberListing(archivePath, { key: identityKey(raw.identity), listing });
      return listing;
    });
  }

  #build(archivePath, raw) {
    const entries = new Map();
    const seen = new Map();
    let unsupported = 0;
    for (const item of raw.entries) {
      // the archive's own root folder entry (".", "./") names nothing and is not an unsupported member
      if (item.type === "dir" && /^(\.\/?)?$/u.test(item.name)) continue;
      const name = item.validUtf8 && !item.nameTooLong ? normalizeMemberName(item.name) : null;
      if (name === null || name.split("/").length > this.limits.maxDepth) { unsupported += 1; continue; }
      seen.set(name, (seen.get(name) || 0) + 1);
      entries.set(name, {
        name,
        index: item.index,
        nameB64: item.nameB64,
        type: item.type,
        isDir: item.type === "dir",
        size: item.size,                        // null = the archive does not declare it; reads are still byte-bounded
        sizeUnknown: item.size === null,
        mtime: item.mtime * 1000,
        encrypted: item.encrypted,
        ambiguous: false
      });
    }
    for (const [name, count] of seen) if (count > 1) entries.get(name).ambiguous = true;
    // folders implied by member paths ("sub/d.txt" without a "sub" entry); a member that is also a folder prefix is a collision
    let inferred = 0;
    let collisions = 0;
    for (const name of [...entries.keys()]) {
      const segments = name.split("/");
      for (let depth = 1; depth < segments.length; depth++) {
        const folder = segments.slice(0, depth).join("/");
        const existing = entries.get(folder);
        if (existing) {
          if (!existing.isDir && !existing.collision) { existing.collision = true; existing.ambiguous = true; collisions += 1; }
          continue;
        }
        if (++inferred > this.limits.maxInferredEntries) throw archiveError("TOO_MANY_ENTRIES", "The archive implies more folders than can be browsed");
        entries.set(folder, { name: folder, index: null, nameB64: null, type: "dir", isDir: true, size: 0, sizeUnknown: false, mtime: entries.get(name).mtime, encrypted: false, ambiguous: false, implied: true });
      }
    }
    return { archivePath, identity: raw.identity, key: identityKey(raw.identity), entries, truncated: false, unsupportedEntries: unsupported, collisions };
  }

  /** A member is reachable only when every ancestor is a real, unambiguous folder. */
  #reachable(entries, name) {
    const segments = name.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const ancestor = entries.get(segments.slice(0, depth).join("/"));
      if (!ancestor || !ancestor.isDir || ancestor.ambiguous) return false;
    }
    return true;
  }

  /** Direct children of one virtual folder as { name, path, size, mtime, isDir, type }. */
  async listDirectory(archive, virtualDir = "") {
    const { path: archivePath } = namedArchive(archive);
    const dir = normalizeVirtualPath(virtualDir);
    if (dir === null) throw archiveError("INVALID_PATH", "The archive path is not valid");
    const { entries, unsupportedEntries, collisions } = await this.listing(archive);
    if (dir) {
      const folder = entries.get(dir);
      if (!folder) throw archiveError("ENTRY_NOT_FOUND", `Folder not found in archive: ${virtualDir}`);
      if (folder.ambiguous) throw archiveError("ENTRY_AMBIGUOUS", "The archive has several different entries with this name");
      if (!folder.isDir) throw archiveError("ENTRY_NOT_REGULAR", "The archive entry is not a folder");
      if (!this.#reachable(entries, dir)) throw archiveError("ENTRY_AMBIGUOUS", "The folder is below a colliding archive entry");
    }
    const prefix = dir ? `${dir}/` : "";
    const children = [];
    for (const entry of entries.values()) {
      if (!entry.name.startsWith(prefix) || entry.name === dir) continue;
      if (entry.name.slice(prefix.length).includes("/")) continue;
      children.push({ name: entry.name.slice(prefix.length), path: path.join(archivePath, entry.name), size: entry.size ?? 0, sizeUnknown: Boolean(entry.sizeUnknown), mtime: entry.mtime, isDir: entry.isDir, type: entry.type, ambiguous: entry.ambiguous });
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    return { children, truncated: false, unsupportedEntries, collisions };
  }

  async statEntry(archive, virtualPath) {
    const name = normalizeVirtualPath(virtualPath);
    if (name === null) throw archiveError("INVALID_PATH", "The archive path is not valid");
    const { entries } = await this.listing(archive);
    if (name === "") return { name: "", isDir: true, size: 0, mtime: 0, type: "dir" };
    const entry = entries.get(name);
    if (!entry) throw archiveError("ENTRY_NOT_FOUND", `File not found in archive: ${virtualPath}`);
    if (entry.ambiguous) throw archiveError("ENTRY_AMBIGUOUS", "The archive has several different entries with this name");
    if (!this.#reachable(entries, name)) throw archiveError("ENTRY_AMBIGUOUS", "The entry is below a colliding archive entry");
    return { ...entry, size: entry.size ?? 0 };
  }

  /** The cache folder and member file for an entry of a listing (exposed for tests and diagnostics). */
  cachePathFor(archivePath, listing, entry) {
    // one folder per archive identity AND entry: budget accounting and pruning work on whole folders, never inside one
    const keyHash = crypto.createHash("sha256").update(`${archivePath}\0${listing.key}\0${entry.index}`).digest("hex").slice(0, 32);
    const extension = path.extname(path.basename(entry.name));
    const safeExtension = /^\.[A-Za-z0-9]{1,16}$/u.test(extension) ? extension : "";
    const directory = path.join(this.cacheRoot, keyHash);
    return { directory, file: path.join(directory, `member${safeExtension}`) };
  }

  /** A private cached copy of one regular member; the returned path is inside the verified cache root only. */
  async extract(archive, virtualPath) {
    const named = namedArchive(archive);
    const name = normalizeVirtualPath(virtualPath);
    if (name === null || name === "") throw archiveError("INVALID_PATH", "The archive path is not valid");
    for (let attempt = 0; attempt < 2; attempt++) {
      const listing = await this.listing(named, { force: attempt > 0 });
      const entry = listing.entries.get(name);
      if (!entry) throw archiveError("ENTRY_NOT_FOUND", `File not found in archive: ${virtualPath}`);
      if (entry.isDir) throw archiveError("ENTRY_NOT_REGULAR", "The archive entry is a folder");
      if (entry.ambiguous) throw archiveError("ENTRY_AMBIGUOUS", "The archive has several different entries with this name");
      if (!this.#reachable(listing.entries, name)) throw archiveError("ENTRY_AMBIGUOUS", "The entry is below a colliding archive entry");
      if (entry.type !== "file") throw archiveError("ENTRY_NOT_REGULAR", `The archive entry is a ${entry.type}, not a file`);
      if (entry.encrypted) throw archiveError("ENTRY_ENCRYPTED", "The archive entry is encrypted");
      if (entry.size !== null && entry.size > this.limits.maxMemberBytes) throw archiveError("TOO_LARGE", "The archive entry is too large to open");
      await this.ensureRoot();
      const { directory, file } = this.cachePathFor(named.path, listing, entry);
      try {
        return await this.#singleFlight(`read:${file}`, () => this.#materialise(named, listing, entry, directory, file));
      } catch (error) {
        if ((error?.code === "ARCHIVE_CHANGED" || error?.code === "ENTRY_CHANGED") && attempt === 0) continue;
        throw error;
      }
    }
    throw archiveError("ARCHIVE_CHANGED", "The archive changed while it was being read");
  }

  async #materialise(archive, listing, entry, directory, file) {
    const expected = entry.size;
    // 1. an existing cache folder must be trusted before anything inside it is
    const folderExists = await lstat(directory).then(() => true, error => { if (error?.code === "ENOENT") return false; throw error; });
    if (folderExists) {
      await this.#verifyFolder(directory);
      if (await this.#cachedFileOk(file, expected)) {
        if (await this.#currentKey(archive) !== listing.key) throw archiveError("ARCHIVE_CHANGED", "The archive changed while it was being read");
        await utimes(directory, new Date(), new Date()).catch(() => {});
        return file;
      }
      // a leftover that is not exactly a private regular file of the right size is removed by name, never followed
      await unlink(file).catch(error => { if (error?.code !== "ENOENT") throw archiveError("ARCHIVE_CACHE_UNSAFE", "A stale cache entry could not be removed"); });
    }
    // 2. reserve the byte budget BEFORE any extraction work; an impossible reservation fails explicitly
    const need = expected ?? this.limits.maxMemberBytes;
    this.activeFolders.add(directory);
    let staging = null;
    let reserved = false;
    let deferred = false;   // an unconfirmed writer keeps its slot, reservation and folder until it really exits
    try {
      await this.#makeRoom(need, directory);
      reserved = true;
      await mkdir(directory, { mode: 0o700 }).catch(error => { if (error?.code !== "EEXIST") throw error; });
      await this.#verifyFolder(directory);
      staging = path.join(directory, `.stage-${crypto.randomUUID()}`);
      let result;
      try {
        result = await this.#runHelper(["read", archive.at, "--index", String(entry.index), "--name-b64", entry.nameB64, "--out", staging, "--max-bytes", String(this.limits.maxMemberBytes), "--expect", listing.key], { deadlineMs: this.limits.readDeadlineMs, stdoutCap: this.limits.readStdoutCap });
      } catch (error) {
        // a writer that could not be confirmed stopped may still be writing: its staging file, byte reservation and active
        // folder stay protected (never pruned, never counted free) until the process really exits
        if (error?.code === "STOP_UNCONFIRMED" && error.exited) {
          deferred = true;
          const orphan = staging;
          const reservedBytes = reserved ? need : 0;
          staging = null;
          error.exited.then(async () => {
            await rm(orphan, { force: true }).catch(() => {});
            this.reserved -= reservedBytes;
            this.activeFolders.delete(directory);
          });
        }
        throw error;
      }
      if (!result.success) throw archiveError(result.code || "ARCHIVE_FAILED", `Failed to read the archive entry: ${result.code || "unknown error"}`);
      if (!Number.isSafeInteger(result.bytes) || result.bytes < 0 || (expected !== null && result.bytes !== expected)) throw archiveError("ARCHIVE_CORRUPT", "The extracted size does not match the archive entry");
      // independent verification of what is about to be published: type, owner, mode, size, and the archive still identical
      const produced = await lstat(staging);
      if (!produced.isFile() || produced.isSymbolicLink() || (this.uid !== null && produced.uid !== this.uid) || (produced.mode & 0o177) !== 0 || produced.size !== result.bytes || produced.nlink !== 1) {
        throw archiveError("ARCHIVE_CORRUPT", "The extracted file is not a private regular file of the reported size");
      }
      if (await this.#currentKey(archive) !== listing.key) throw archiveError("ARCHIVE_CHANGED", "The archive changed while it was being read");
      await rename(staging, file);
      staging = null;
      return file;
    } finally {
      if (!deferred) {
        if (staging) await rm(staging, { force: true }).catch(() => {});
        if (reserved) this.reserved -= need;
        this.activeFolders.delete(directory);
      }
    }
  }

  /**
   * Make `need` bytes available under the hard budget. Folders with an active read are never removed, the scan is bounded,
   * failures are not ignored, and a budget that cannot be met is an explicit ARCHIVE_CACHE_FULL, not a best effort.
   */
  async #makeRoom(need, ownFolder) {
    if (need > this.limits.maxCacheBytes) throw archiveError("ARCHIVE_CACHE_FULL", "The archive entry is larger than the whole cache budget");
    return this.#serialised(async () => {
      const root = await this.ensureRoot();
      const folders = [];
      let scanned = 0;
      const dir = await this.openDirectory(root);
      try {
        for await (const item of dir) {
          if (++scanned > this.limits.maxCacheFolders) throw archiveError("ARCHIVE_CACHE_FULL", "The archive cache holds too many folders to account for");
          // only folders that are exactly ours are ever accounted or removed: anything else is reported and left untouched
          if (!/^[0-9a-f]{32}$/u.test(item.name)) throw archiveError("ARCHIVE_CACHE_UNSAFE", "The archive cache contains an unexpected entry");
          const full = path.join(root, item.name);
          const info = await lstat(full).catch(error => { if (error?.code === "ENOENT") return null; throw error; });
          if (!info) continue;
          if (!info.isDirectory() || info.isSymbolicLink() || (this.uid !== null && info.uid !== this.uid) || (info.mode & 0o077) !== 0) {
            throw archiveError("ARCHIVE_CACHE_UNSAFE", "An archive cache folder is not private to this user");
          }
          let bytes = 0;
          let files = 0;
          const inner = await this.openDirectory(full);
          try {
            for await (const member of inner) {
              if (++files > this.limits.maxFolderFiles) throw archiveError("ARCHIVE_CACHE_FULL", "An archive cache folder holds too many files to account for");
              if (!/^(member(\.[A-Za-z0-9]{1,16})?|\.stage-[0-9a-f-]{36})$/u.test(member.name)) throw archiveError("ARCHIVE_CACHE_UNSAFE", "An archive cache folder contains an unexpected entry");
              // a lost race with a removal is fine; any other failure would under-account the budget, so it propagates
              const meta = await lstat(path.join(full, member.name)).catch(error => { if (error?.code === "ENOENT") return null; throw error; });
              if (!meta) continue;
              if (!meta.isFile() || meta.isSymbolicLink()) throw archiveError("ARCHIVE_CACHE_UNSAFE", "An archive cache folder contains a non-file entry");
              bytes += meta.size;
            }
          } finally { await closeDirectory(inner); }
          folders.push({ full, bytes, time: info.mtimeMs, active: this.activeFolders.has(full) });
        }
      } finally { await closeDirectory(dir); }
      const now = Date.now();
      // folders with a read in progress are accounted by their reservation, not by the partial bytes already on disk;
      // this request's own bytes are added up front, so two reads can never both be promised the same last bytes
      const onDisk = folders.reduce((sum, item) => sum + (item.active ? 0 : item.bytes), 0);
      let used = onDisk + this.reserved + need;
      const removable = folders.filter(item => !item.active && item.full !== ownFolder).sort((a, b) => a.time - b.time);
      for (const folder of removable) {
        const expired = now - folder.time > this.limits.cacheTtlMs;
        if (!expired && used <= this.limits.maxCacheBytes) continue;
        try {
          await rm(folder.full, { recursive: true, force: true });
        } catch (error) {
          throw archiveError("ARCHIVE_CACHE_FULL", "An archive cache folder could not be removed to make room", { cause: error?.code });
        }
        used -= folder.bytes;
      }
      if (used > this.limits.maxCacheBytes) throw archiveError("ARCHIVE_CACHE_FULL", "The archive cache budget cannot be met right now");
      this.reserved += need;   // inside the serialised section: the reservation is part of the same decision
    });
  }

  /** Test and diagnostics hook: the realpath of the verified cache root. */
  async rootRealpath() {
    return realpath(await this.ensureRoot());
  }
}
