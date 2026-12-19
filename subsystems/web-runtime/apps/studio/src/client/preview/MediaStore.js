// The preview's own file store ("if the asset is not downloaded, it either buffers or replays the
// same frame"): whole files kept in IndexedDB by their id, which names their content (a proxy's name is its take's
// hash; a document file's id is its path, size and time: PreviewLive.fileId), so an id never changes meaning and an
// edit fetches only files with new ids. A stored file plays from a blob: URL, which the browser reads from disk with
// ranges and seeks like any other, without the network and without the HTTP cache (which evicts large files, and which
// is all a plain-http LAN link has: Cache API, OPFS and Service Workers exist only in secure contexts; IndexedDB works
// in both, so this is the one store for the LAN link, an https link through the portal, and Studio's own window).
// Least recently used files go first once the store is over its budget; files the playing plan uses are never evicted.
// Framework-free; the IndexedDB factory is injectable, and MemoryStore stands in where there is none (tests, a browser
// that refuses storage), keeping blobs in memory for the session.

const DB_VERSION = 1;
const DEFAULT_BUDGET = 2 * 1024 ** 3;          // without storage.estimate (plain http): 2 GB
const MIN_BUDGET = 256 * 1024 ** 2, MAX_BUDGET = 8 * 1024 ** 3;
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };

const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error ?? new Error("aborted")); });

/** The files to drop to fit `budget`: least recently used first, never one in `pinned`. Pure (for the tests). */
export function evictionOrder(entries, budget, pinned = new Set()) {
  let total = entries.reduce((n, e) => n + (e.bytes || 0), 0);
  const out = [];
  for (const e of [...entries].sort((a, b) => a.usedAt - b.usedAt)) {
    if (total <= budget) break;
    if (pinned.has(e.id)) continue;
    out.push(e.id);
    total -= e.bytes || 0;
  }
  return out;
}

/** The store's budget: half the origin's quota where the browser says it, within 256 MB..8 GB; else 2 GB. */
export async function storeBudget(nav = globalThis.navigator) {
  try {
    const est = await nav?.storage?.estimate?.();
    if (est?.quota) return Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, Math.floor(est.quota * 0.5)));
  } catch { /* not offered (plain http) */ }
  return DEFAULT_BUDGET;
}

class StoreBase {
  constructor({ log = NOOP_LOG, budget = null } = {}) {
    this.log = log;
    this.budget = budget;
    this.index = new Map();   // id -> {id, bytes, type, usedAt}: what is stored (read once at open)
    this.urls = new Map();    // id -> blob: URL made this session
    this.pinned = new Set();  // ids the playing plan uses
  }

  has(id) { return this.index.has(id); }
  bytes() { let n = 0; for (const e of this.index.values()) n += e.bytes || 0; return n; }

  /** A blob: URL for a stored file (made once per session, from the stored blob), or null when it is not stored. */
  async url(id) {
    if (this.urls.has(id)) return this.urls.get(id);
    const blob = await this.get(id);
    if (!blob) return null;
    if (this.urls.has(id)) return this.urls.get(id);
    const u = URL.createObjectURL(blob);
    this.urls.set(id, u);
    return u;
  }

  /** URLs for many stored files at once (one read); resolves with the ids that got one. */
  async urlsFor(ids) {
    const out = [];
    for (const id of ids) if (await this.url(id).catch(() => null)) out.push(id);
    return out;
  }

  /** The URL made for a stored file, if one was made (synchronous, for mounting). */
  urlNow(id) { return this.urls.get(id) ?? null; }
  /** Treat a file as not stored (it could not be opened): fetched again, its entry replaced then. */
  forget(id) { this.revoke(id); this.index.delete(id); }

  /** Pin what the plan uses (never evicted) and evict down to the budget. */
  async pin(ids) { this.pinned = new Set(ids); return this.evict(); }

  async evict() {
    const drop = evictionOrder([...this.index.values()], this.budget ?? DEFAULT_BUDGET, this.pinned);
    for (const id of drop) await this.delete(id);
    if (drop.length) this.log.info("preview store evicted", { files: drop.length, bytes: this.bytes() });
    return drop;
  }

  revoke(id) { const u = this.urls.get(id); if (u) { URL.revokeObjectURL(u); this.urls.delete(id); } }
  close() { for (const id of [...this.urls.keys()]) this.revoke(id); }
  state() { return { kind: this.kind, files: this.index.size, bytes: this.bytes(), budget: this.budget, persisted: this.persisted ?? false }; }
}

/** The session-only stand-in: blobs in memory, nothing kept across visits. */
export class MemoryStore extends StoreBase {
  constructor(o = {}) { super(o); this.kind = "memory"; this.blobs = new Map(); this.budget ??= 512 * 1024 ** 2; }
  async open() { return this; }
  async get(id) { const b = this.blobs.get(id) ?? null; if (b) this.touch(id); return b; }
  async put(id, blob, { type = blob.type } = {}) {
    this.blobs.set(id, blob);
    this.index.set(id, { id, bytes: blob.size, type, usedAt: Date.now() });
    await this.evict();
    return this.has(id);
  }
  touch(id) { const e = this.index.get(id); if (e) e.usedAt = Date.now(); }
  async delete(id) { this.revoke(id); this.blobs.delete(id); this.index.delete(id); }
}

const OPEN_TIMEOUT_MS = 3000;
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(what)), ms))]);

/** Whole files in IndexedDB: "blobs" (id -> Blob) and "meta" (id -> {id, bytes, type, usedAt}). */
export class MediaStore extends StoreBase {
  constructor({ name = "studio-preview-media", idb = globalThis.indexedDB, nav = globalThis.navigator, ...o } = {}) {
    super(o);
    this.kind = "indexeddb";
    this.name = name;
    this.idb = idb;
    this.nav = nav;
    this.touched = new Map(); // id -> usedAt not written yet (written in batches)
  }

  /** Open (or create) the store and read its index. Rejects when the browser refuses storage: use MemoryStore then. */
  async open() {
    if (!this.idb) throw new Error("no IndexedDB");
    const r = this.idb.open(this.name, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "id" });
    };
    // (blocked by another page holding an older version, or a browser that never answers: not waited for)
    this.db = await withTimeout(req(r), OPEN_TIMEOUT_MS, "the preview store did not open");
    this.db.onversionchange = () => this.db.close();
    const tx = this.db.transaction("meta", "readonly");
    for (const e of await req(tx.objectStore("meta").getAll())) this.index.set(e.id, e);
    this.budget ??= await withTimeout(storeBudget(this.nav), 1000, "no storage estimate").catch(() => DEFAULT_BUDGET);
    // kept through storage pressure where the browser grants it (a secure context; plain http has no StorageManager).
    // Never awaited: a browser may hold the request for a permission answer nobody gives.
    this.persisted = false;
    Promise.resolve(this.nav?.storage?.persist?.()).then(v => { this.persisted = Boolean(v); }, () => {});
    return this;
  }

  async get(id) {
    if (!this.index.has(id)) return null;
    const tx = this.db.transaction("blobs", "readonly");
    const blob = await req(tx.objectStore("blobs").get(id));
    if (!blob) { this.index.delete(id); return null; }
    this.touch(id);
    return blob;
  }

  /** URLs for many stored files in one transaction (a second visit opens with a few hundred files in the store). */
  async urlsFor(ids) {
    const todo = ids.filter(id => this.index.has(id) && !this.urls.has(id));
    if (todo.length) {
      const tx = this.db.transaction("blobs", "readonly");
      const s = tx.objectStore("blobs");
      const blobs = await Promise.all(todo.map(id => req(s.get(id)).catch(() => null)));
      todo.forEach((id, i) => {
        if (!blobs[i]) { this.index.delete(id); return; }
        if (!this.urls.has(id)) this.urls.set(id, URL.createObjectURL(blobs[i]));
        this.touch(id);
      });
    }
    return ids.filter(id => this.urls.has(id));
  }

  /** Keep a whole file. Resolves true when it is stored (false when the browser refused the write, e.g. its quota). */
  async put(id, blob, { type = blob.type } = {}) {
    const meta = { id, bytes: blob.size, type, usedAt: Date.now() };
    try {
      const tx = this.db.transaction(["blobs", "meta"], "readwrite", { durability: "relaxed" });
      tx.objectStore("blobs").put(blob, id);
      tx.objectStore("meta").put(meta);
      await done(tx);
    } catch (err) {
      this.log.warn("preview store write refused", { id, bytes: blob.size, error: err?.message ?? String(err) });
      // over the browser's quota: make room once, then give up on keeping this one (it still plays from memory)
      if (err?.name === "QuotaExceededError" && this.budget > MIN_BUDGET) { this.budget = Math.max(MIN_BUDGET, Math.floor(this.bytes() * 0.8)); await this.evict(); }
      return false;
    }
    this.index.set(id, meta);
    await this.evict();
    return this.has(id);
  }

  /** Mark a file used (its place in the eviction order); written to the store in batches. */
  touch(id) {
    const e = this.index.get(id);
    if (!e) return;
    e.usedAt = Date.now();
    this.touched.set(id, e.usedAt);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 5000);
  }

  async flush() {
    this.flushTimer = 0;
    const batch = [...this.touched]; this.touched.clear();
    if (!batch.length || !this.db) return;
    try {
      const tx = this.db.transaction("meta", "readwrite", { durability: "relaxed" });
      const s = tx.objectStore("meta");
      for (const [id] of batch) { const e = this.index.get(id); if (e) s.put(e); }
      await done(tx);
    } catch (err) { this.log.debug("preview store: use times not written", { error: err?.message }); }
  }

  async delete(id) {
    this.revoke(id);
    this.index.delete(id);
    try {
      const tx = this.db.transaction(["blobs", "meta"], "readwrite", { durability: "relaxed" });
      tx.objectStore("blobs").delete(id);
      tx.objectStore("meta").delete(id);
      await done(tx);
    } catch (err) { this.log.debug("preview store: a file was not deleted", { id, error: err?.message }); }
  }

  close() { super.close(); clearTimeout(this.flushTimer); this.db?.close(); }
}

/** The store a page uses: IndexedDB when the browser allows it, else the in-memory one. */
export async function openStore({ log = NOOP_LOG, ...o } = {}) {
  try { return await new MediaStore({ log, ...o }).open(); }
  catch (err) {
    log.warn("preview store unavailable; files are kept for this visit only", { error: err?.message ?? String(err) });
    return new MemoryStore({ log }).open();
  }
}
