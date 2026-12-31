// DocumentDrafts -- unsaved work of document apps, kept on this computer so a crash, a power cut or a
// killed window does not lose it. An app switches it on with `crashDrafts: true`; OsAppShellBase does
// the rest (app-spec.md, "Closing never loses work").
//
// One draft per changed tab, owned by its window. A window holds a lock for as long as it lives, so
// another window takes over only the drafts of windows that are gone. A draft goes away when its tab
// is saved, closed or given up; nothing else deletes one.

const DATABASE = "appmage-document-drafts";
const lockName = (windowId) => `appmage-draft-window:${windowId}`;

/** The page's IndexedDB as a small key-value store. */
class DraftDatabase {
  _open() {
    return this._opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { this._opening = null; reject(request.error); };
    });
  }
  async _run(mode, work) {
    const transaction = (await this._open()).transaction("drafts", mode, { durability: "strict" });
    const request = work(transaction.objectStore("drafts"));
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("The draft was not stored"));
    });
  }
  /** All of it or none of it. `values` maps keys to values; undefined deletes. */
  write(values) {
    return this._run("readwrite", (store) => { for (const [key, value] of values) if (value === undefined) store.delete(key); else store.put(value, key); });
  }
  read(key) { return this._run("readonly", (store) => store.get(key)); }
  keys() { return this._run("readonly", (store) => store.getAllKeys()); }
}

export class DocumentDrafts {
  /** @param {object} options appId, and for tests database and locks */
  constructor({ appId, database = new DraftDatabase(), locks = globalThis.navigator?.locks, windowId = crypto.randomUUID() }) {
    Object.assign(this, { appId, database, locks, windowId });
    /** tabId -> the parts as last stored, to write only what changed. */
    this.kept = new Map();
    this.turn = Promise.resolve();
  }

  /** From here on other windows see that this one lives. */
  start() {
    if (!this.locks) return;
    void this.locks.request(lockName(this.windowId), () => new Promise((resolve) => { this._release = resolve; })).catch(() => {});
  }

  stop() { this._release?.(); }

  _key(tabId, windowId = this.windowId) { return `${this.appId}|${windowId}|${tabId}`; }

  /** One change after another, so an older draft never lands on a newer one. */
  _next(work) {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  /** Stores a tab's draft: `about` is small, each of `parts` (text or bytes) is written only when it is another value than before. */
  keep(tabId, about, parts) {
    return this._next(async () => {
      const before = this.kept.get(tabId) || {}, key = this._key(tabId), values = [[key, { ...about, tabId, parts: Object.keys(parts), keptAt: Date.now() }]];
      for (const name of new Set([...Object.keys(before), ...Object.keys(parts)])) if (before[name] !== parts[name]) values.push([`${key}|${name}`, parts[name]]);
      await this.database.write(values);
      this.kept.set(tabId, { ...parts });
    });
  }

  drop(tabId) {
    if (!this.kept.has(tabId)) return this.turn;
    return this._next(async () => {
      const parts = this.kept.get(tabId);
      if (!parts) return;
      const key = this._key(tabId);
      await this.database.write([[key, undefined], ...Object.keys(parts).map((name) => [`${key}|${name}`, undefined])]);
      this.kept.delete(tabId);
    });
  }

  /**
   * Takes over the drafts of windows that are gone. `open(draft)` puts one back on screen and answers
   * with its new tab id; only then does the draft belong to this window. One that can't be opened stays,
   * and so does one that can't be stored again (`notKept(error)`): it is on screen, and safe where it was.
   */
  async takeOver(open, notKept = () => {}) {
    if (!this.locks) return [];   // no way to tell a dead window from a living one: leave them for later
    return this.locks.request(`appmage-draft-recovery:${this.appId}`, async () => {
      const alive = new Set((await this.locks.query()).held.map((lock) => lock.name));
      const opened = [];
      for (const key of await this.database.keys()) {
        const [appId, windowId, tabId, part] = String(key).split("|");
        if (appId !== this.appId || part !== undefined || windowId === this.windowId || alive.has(lockName(windowId))) continue;
        const about = await this.database.read(key), parts = {};
        for (const name of about?.parts || []) parts[name] = await this.database.read(`${key}|${name}`);
        const newId = about && await open({ ...about, tabId, parts });
        if (!newId) continue;
        opened.push(newId);
        const { parts: names, ...rest } = about;
        try {
          await this.keep(newId, rest, parts);
          await this.database.write([[key, undefined], ...names.map((name) => [`${key}|${name}`, undefined])]);
        } catch (error) { notKept(error); }
      }
      return opened;
    });
  }
}
