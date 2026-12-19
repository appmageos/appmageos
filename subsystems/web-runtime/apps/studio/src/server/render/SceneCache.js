// Content-addressed store for encoded scene parts. A part's file name is its key: the hash of the exact
// ffmpeg arguments with every input replaced by its content hash, plus the engine version (OfflineRenderer). The same
// key therefore means the same picture, in any document. Each document keeps its parts under renders/cache/scenes;
// parts of scenes marked `shared` (intros, logo reveals, chapter cards, outros) go to one per-user cache that every
// document reads. Both are bounded: least recently used parts are evicted after each render, never ones in use.
import path from "node:path";
import { readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { ensureDir, Logger } from "@appmage/app-sdk/server";

const log = Logger.fromComponent("studio:scene-cache");
const GiB = 2 ** 30;
export const DEFAULT_DOCUMENT_CACHE_BYTES = 12 * GiB;
export const DEFAULT_SHARED_CACHE_BYTES = 4 * GiB;

/** Cache kinds kept in a document's renders/cache folder, and how each is recognised. */
export const CACHE_KINDS = {
  scenes: { dir: "scenes", match: n => n.endsWith(".mp4") },
  audio: { dir: "audio", match: n => n.endsWith(".m4a") },
  proxies: { dir: "proxies", match: n => n.endsWith(".mp4") },
  overlays: { dir: "", match: n => /^ov-.*\.(mkv|html|json)$/.test(n) || /^ov-.*\.mkv\.layout\.json$/.test(n) },
};

export class SceneCache {
  /**
   * @param {{documentCacheDir: string, sharedDir?: string|null, documentBytes?: number, sharedBytes?: number}} options
   */
  constructor({ documentCacheDir, sharedDir = null, documentBytes = DEFAULT_DOCUMENT_CACHE_BYTES, sharedBytes = DEFAULT_SHARED_CACHE_BYTES }) {
    this.root = documentCacheDir;
    this.sceneDir = path.join(documentCacheDir, "scenes");
    this.sharedDir = sharedDir;
    this.documentBytes = documentBytes;
    this.sharedBytes = sharedBytes;
  }

  dir(kind) { return path.join(this.root, CACHE_KINDS[kind].dir); }

  /** The cached part for this key (document cache first, then the shared one), touched as used; or null. */
  async find(key) {
    for (const [dir, shared] of [[this.sceneDir, false], ...(this.sharedDir ? [[this.sharedDir, true]] : [])]) {
      const file = path.join(dir, `${key}.mp4`);
      if (await touch(file)) return { file, shared };
    }
    return null;
  }

  /** Where a new part is written before it is committed. */
  async temporary(key) {
    await ensureDir(this.sceneDir);
    return path.join(this.sceneDir, `${key}.partial-${process.pid}.mp4`);
  }

  /** Moves a finished part into the cache under its key and returns its path. */
  async commit(tmp, key, { shared = false } = {}) {
    const dir = shared && this.sharedDir ? this.sharedDir : this.sceneDir;
    await ensureDir(dir);
    const file = path.join(dir, `${key}.mp4`);
    try {
      await rename(tmp, file);
      return file;
    } catch (err) {
      if (err.code !== "EXDEV") throw err;
      // the shared cache may be on another filesystem: keep the part in the document cache instead
      const local = path.join(this.sceneDir, `${key}.mp4`);
      await rename(tmp, local);
      return local;
    }
  }

  async remove(file) { await rm(file, { force: true }); }

  /** Evicts least recently used parts until each cache is under its limit; files in `keep` are never removed. */
  async evict(keep = new Set()) {
    const removed = [];
    for (const [dir, limit] of [[this.sceneDir, this.documentBytes], ...(this.sharedDir ? [[this.sharedDir, this.sharedBytes]] : [])]) {
      const files = (await list(dir, n => n.endsWith(".mp4") && !n.includes(".partial-"))).sort((a, b) => a.mtimeMs - b.mtimeMs);
      let total = files.reduce((n, f) => n + f.size, 0);
      for (const f of files) {
        if (total <= limit) break;
        if (keep.has(f.file)) continue;
        await rm(f.file, { force: true });
        total -= f.size;
        removed.push(f.file);
      }
    }
    if (removed.length) log.info("scene cache evicted", { count: removed.length });
    return removed;
  }

  /** Counts and sizes of this document's caches and the shared scene cache. */
  async stats() {
    const document = {};
    for (const [kind, { match }] of Object.entries(CACHE_KINDS)) {
      const files = await list(this.dir(kind), match);
      document[kind] = { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) };
    }
    const shared = this.sharedDir ? await list(this.sharedDir, n => n.endsWith(".mp4")) : [];
    return {
      document: { dir: this.root, limitBytes: this.documentBytes, ...document },
      shared: this.sharedDir ? { dir: this.sharedDir, limitBytes: this.sharedBytes, scenes: { files: shared.length, bytes: shared.reduce((n, f) => n + f.size, 0) } } : null,
    };
  }

  /** Removes cached files of the given kinds from this document; `shared` also empties the shared scene cache. */
  async clear({ kinds = Object.keys(CACHE_KINDS), shared = false } = {}) {
    let files = 0, bytes = 0;
    for (const kind of kinds) {
      if (!CACHE_KINDS[kind]) throw Object.assign(new Error(`unknown cache kind '${kind}' (${Object.keys(CACHE_KINDS).join(", ")})`), { code: "STUDIO_INVALID_INPUT" });
      for (const f of await list(this.dir(kind), CACHE_KINDS[kind].match)) { await rm(f.file, { force: true }); files++; bytes += f.size; }
    }
    if (shared && this.sharedDir) {
      for (const f of await list(this.sharedDir, n => n.endsWith(".mp4"))) { await rm(f.file, { force: true }); files++; bytes += f.size; }
    }
    return { files, bytes };
  }
}

async function list(dir, match) {
  const names = await readdir(dir).catch(() => []);
  const out = [];
  for (const name of names.filter(match)) {
    const file = path.join(dir, name);
    const s = await stat(file).catch(() => null);
    if (s?.isFile()) out.push({ file, size: s.size, mtimeMs: s.mtimeMs });
  }
  return out;
}

/** Marks a file as just used (eviction is least recently used); false when it does not exist. */
async function touch(file) {
  const now = new Date();
  try { await utimes(file, now, now); return true; } catch { return false; }
}
