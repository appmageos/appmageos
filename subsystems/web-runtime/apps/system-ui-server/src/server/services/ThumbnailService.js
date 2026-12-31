// Small previews of pictures and videos for every app: made only when asked for, a few at a time, confined
// (helpers/preview-tool.js) and kept in the account's cache. Rules: project/docs/architecture/specs/picture-previews.md.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BaseService, writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { linkedPlaces, protectedAt } from "../ai/permissions/ProtectedPlaces.js";
import { inodeNumbers, usingPlaces } from "../helpers/open-places.js";
import { LIMITS, jpegLook, makePreview, previewKind } from "../helpers/preview-tool.js";
import { fileSystemType } from "../helpers/storage-space.js";
import { userCacheHome } from "../helpers/user-data-paths.js";

const DAY = 86_400_000;
export const CACHE = Object.freeze({ bytes: 256 * 1024 * 1024, unusedMs: 60 * DAY, cleanAfter: 500, againMs: 10 * 60_000, soonMs: 60_000 });
const MOST_WAITING = 256;
const TOLD = Object.freeze({ lines: 20, everyMs: 3_600_000 }); // log lines per reason and hour
// File systems where reading a file fetches it from elsewhere, or that may be an opened vault: FUSE, NFS, SMB, 9p, Ceph, AFS, and one that is not known.
const ELSEWHERE = new Set([0x65735546, 0x6969, 0xff534d42, 0xfe534d42, 0x517b, 0x01021997, 0x00c36400, 0x5346414f, 0]);

export default class ThumbnailService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.make = config.make || makePreview;
    this.fileSystem = config.fileSystem || ((at) => fileSystemType(at));
    this.limits = { ...CACHE, ...config.cache };
    this.atOnce = config.atOnce || Math.max(1, Math.min(4, Math.floor((os.availableParallelism?.() || os.cpus().length) / 2)));
    this.running = 0;
    this.waiting = [];
    this.making = new Map(); // key -> the making of it, so that two windows wait for one
    this.failed = new Map(); // key -> { reason, until }
    this.made = 0;
    this.told = new Map(); // reason -> { since, lines, left }
  }

  get folder() { return this.config?.folder || path.join(userCacheHome(), "appmage", "file-previews"); }
  get home() { return process.env.HOME || os.homedir(); }

  async initialize() {}

  async destroy() {
    this.ended = true;
    for (const next of this.waiting.splice(0)) next(false);
    for (const { stop } of this.making.values()) stop.abort();
    await super.destroy?.();
  }

  /** { picture: WebP bytes } or { picture: null, reason }. A file the caller may not read throws, as reading it would. */
  async preview(file) {
    const kind = previewKind(file);
    if (!kind) return { picture: null, reason: "kind" };
    return usingPlaces(async (places) => {
      const place = await places.file(file), info = await place.handle.stat({ bigint: true });
      const really = previewKind(place.real);
      if (!really) return { picture: null, reason: "kind" };
      if (!info.size || (really === "picture" && info.size > BigInt(LIMITS.pictureBytes))) return { picture: null, reason: "size" };
      if (await this.#isPrivate(file, place.real)) return { picture: null, reason: "private" };
      if (ELSEWHERE.has(Number(await this.fileSystem(place.at)) >>> 0)) return { picture: null, reason: "elsewhere" };
      const inode = await inodeNumbers()(info, place.at);
      const key = createHash("sha256").update(["1", place.real, info.dev, inode ?? "", info.size, info.mtimeNs, info.ctimeNs].join("\0")).digest("hex");
      const home = await this.#realHome(), stays = place.real.startsWith(`${home}/`);
      const kept = stays && await this.#kept(key);
      if (kept) return { picture: kept };
      const failure = this.failed.get(key);
      if (failure && failure.until > Date.now()) return { picture: null, reason: failure.reason };
      const known = this.making.get(key);
      if (known) return known.done;
      const stop = new AbortController();
      // (awaited in here: the open file is closed afterwards)
      const done = this.#makeOne(place, really, key, stays, stop.signal, info);
      this.making.set(key, { done, stop });
      try { return await done; } finally { this.making.delete(key); }
    });
  }

  async #makeOne(place, kind, key, stays, signal, info) {
    const file = { type: path.extname(place.real).slice(1).toLowerCase(), bytes: Number(info.size), inode: String(info.ino) };
    if (!(await this.#turn())) { if (!this.ended) this.#tell("busy", file); return { picture: null, reason: "busy" }; }
    let result;
    const began = Date.now();
    try {
      const how = { signal };
      if (/\.jpe?g$/iu.test(place.real)) {
        const head = Buffer.alloc(128 * 1024), { bytesRead } = await place.handle.read(head, 0, head.length, 0);
        Object.assign(how, jpegLook(head.subarray(0, bytesRead)));
      }
      result = await this.make(place.at, kind, { ...how, ...(kind === "video" ? { seek: 1 } : {}) });
      if (kind === "video" && result.reason === "unreadable") result = await this.make(place.at, kind, how); // shorter than a second
    } finally { this.#next(); }
    if (!result.bytes) {
      if (result.reason !== "ended") {
        this.#tell(result.reason, { ...file, ms: Date.now() - began, exitCode: result.code, signal: result.signal, detail: result.detail });
        this.#remember(key, result.reason);
      }
      return { picture: null, reason: result.reason };
    }
    if (stays) await this.#keep(key, result.bytes);
    return { picture: result.bytes };
  }

  /** Why a file has no preview, found again by its inode number: a log names no file of a person. */
  #tell(reason, fields) {
    let told = this.told.get(reason);
    if (!told || Date.now() - told.since > TOLD.everyMs) {
      if (told?.left) fields = { ...fields, notLogged: told.left };
      this.told.set(reason, told = { since: Date.now(), lines: 0, left: 0 });
    }
    if (told.lines >= TOLD.lines) { told.left += 1; return; }
    told.lines += 1;
    this.log.warn("No preview was made for a file", { reason, ...fields });
  }

  #remember(key, reason) {
    if (this.failed.size >= 5000) this.failed.delete(this.failed.keys().next().value);
    // A busy or full computer can fail a good file too, so no failure is for ever, and one that is not the file's is short.
    this.failed.set(key, { reason, until: Date.now() + (reason === "unreadable" ? this.limits.againMs : this.limits.soonMs) });
  }

  // ---- taking turns: the latest request first, it is what is on screen now ------------------------

  async #turn() {
    if (this.ended) return false;
    if (this.running < this.atOnce) { this.running += 1; return true; }
    if (this.waiting.length >= MOST_WAITING) this.waiting.shift()(false);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  #next() {
    const next = this.waiting.pop();
    if (next) next(true); else this.running -= 1;
  }

  // ---- places -------------------------------------------------------------------------------------

  async #realHome() {
    if (this._home?.of !== this.home) this._home = { of: this.home, real: await usingPlaces(async (places) => (await places.ownFolder(this.home)).real) };
    return this._home.real;
  }

  async #isPrivate(named, real) {
    if (!this._linked || this._linked.until < Date.now()) this._linked = { until: Date.now() + 10_000, places: linkedPlaces(this.home) };
    const linked = await this._linked.places, home = await this.#realHome();
    return [named, real].some((file) => protectedAt(file, this.home, { linked }) || protectedAt(file, home, { linked }));
  }

  // ---- the cache ----------------------------------------------------------------------------------

  #place(key) { return path.join(this.folder, key.slice(0, 2), `${key}.webp`); }

  async #kept(key) {
    const file = this.#place(key);
    try {
      const bytes = await readFile(file);
      const { mtimeMs } = await stat(file);
      if (Date.now() - mtimeMs > DAY) await utimes(file, new Date(), new Date()); // when it was last used, by the day
      return bytes.length ? bytes : null;
    } catch { return null; }
  }

  async #keep(key, bytes) {
    try {
      await mkdir(path.dirname(this.#place(key)), { recursive: true, mode: 0o700 });
      await writeAtomic(this.#place(key), bytes, { mode: 0o600, preserveMode: false, rebuildable: true });
      if (this.made++ % this.limits.cleanAfter === 0) void this.clean().catch((error) => this.log.warn("Old previews were not removed", { error: error.message }));
    } catch (error) {
      if (!this._full) this.log.warn("Previews can't be kept", { code: error.code });
      this._full = true;
    }
  }

  /** Brings the cache under its limits; runs with the first new preview of a session and after every 500. */
  async clean() {
    const all = [];
    for (const folder of await readdir(this.folder).catch(() => [])) {
      for (const name of await readdir(path.join(this.folder, folder)).catch(() => [])) {
        const file = path.join(this.folder, folder, name), info = await stat(file).catch(() => null);
        if (info?.isFile()) all.push({ file, used: info.mtimeMs, bytes: Math.ceil(info.size / 4096) * 4096 });
      }
    }
    all.sort((a, b) => b.used - a.used);
    let bytes = 0, removed = 0;
    const oldest = Date.now() - this.limits.unusedMs, most = all.reduce((sum, item) => sum + item.bytes, 0) > this.limits.bytes ? this.limits.bytes * 0.8 : Infinity;
    for (const item of all) {
      bytes += item.bytes;
      if (bytes > most || item.used < oldest) { await unlink(item.file).catch(() => {}); removed += 1; }
    }
    return { kept: all.length - removed, removed };
  }
}
