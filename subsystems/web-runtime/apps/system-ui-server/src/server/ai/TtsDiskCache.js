import { access, stat, readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { userCacheHome } from "../helpers/user-data-paths.js";
import path from "node:path";
import crypto from "node:crypto";

const DEFAULT_MAX_ENTRIES = 100;

// Per-account since 0.3 (user-home-persistence.md section 1b): what the Assistant said to one person
// is cached in that person's cache folder, private to them -- not in a shared, world-writable folder.
export class TtsDiskCache {
  constructor({ dir = path.join(userCacheHome(), "appmage", "tts-cache"), maxEntries = DEFAULT_MAX_ENTRIES, log = null } = {}) {
    this.dir = dir;
    this.indexPath = path.join(dir, "index.json");
    this.maxEntries = maxEntries;
    this.log = log;
    this._index = null;
    this.initPromise = this._initDir();
  }

  async _initDir() {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      this.log?.warn?.("TtsDiskCache: could not create cache dir", { operation: "init", error: err?.message });
    }
  }

  _fileFor(key) {
    return `${crypto.createHash("sha256").update(key).digest("hex")}.audio`;
  }

  async _loadIndex() {
    if (this._index) return this._index;
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw);
      this._index = Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      this._index = [];
    }
    return this._index;
  }

  async _saveIndex() {
    try {
      await writeFile(this.indexPath, JSON.stringify({ entries: this._index }, null, 2), { mode: 0o600 });
    } catch (err) {
      this.log?.warn?.("TtsDiskCache: failed to persist index", { operation: "save", error: err?.message });
    }
  }

  async get(key) {
    await this.initPromise;
    const index = await this._loadIndex();
    const pos = index.findIndex((e) => e.key === key);
    if (pos === -1) return null;
    const entry = index[pos];
    const filePath = path.join(this.dir, entry.file);
    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch {
      index.splice(pos, 1);
      await this._saveIndex();
      return null;
    }
    index.splice(pos, 1);
    index.push(entry);
    await this._saveIndex();
    return { audioBase64: bytes.toString("base64"), mimeType: entry.mimeType };
  }

  async set(key, { audioBase64, mimeType }) {
    await this.initPromise;
    const index = await this._loadIndex();
    const file = this._fileFor(key);
    try {
      const filePath = path.join(this.dir, file);
      await writeFile(filePath, Buffer.from(audioBase64, "base64"), { mode: 0o600 });
    } catch (err) {
      this.log?.warn?.("TtsDiskCache: failed to write cache entry", { operation: "set", error: err?.message });
      return;
    }
    const existingPos = index.findIndex((e) => e.key === key);
    if (existingPos !== -1) index.splice(existingPos, 1);
    index.push({ key, file, mimeType, createdAt: Date.now() });
    while (index.length > this.maxEntries) {
      const oldest = index.shift();
      try { await unlink(path.join(this.dir, oldest.file)); } catch {}
    }
    await this._saveIndex();
  }
}
