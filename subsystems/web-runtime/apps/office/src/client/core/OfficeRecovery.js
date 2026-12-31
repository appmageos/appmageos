import { UTF8 } from "@appmage/app-sdk";
import { base64ToBytes, digestBytes, extensionOf, formatOf, saveAsExtensions } from "./OfficeFormats.js";

const IDLE_MS = 3_000, LONGEST_WAIT_MS = 20_000;
const DATABASE = "appmage-office-recovery", STORE = "documents", WINDOW_LOCK = "appmage-office-window:";

/** The copies themselves, in the app's own storage on this computer. */
class RecoveryStore {
  async _run(mode, action) {
    this._database ||= new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = (await this._database).transaction(STORE, mode), request = action(transaction.objectStore(STORE));
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error("The recovery copy was not stored"));
    });
  }
  put(entry) { return this._run("readwrite", store => store.put(entry)); }
  delete(id) { return this._run("readwrite", store => store.delete(id)); }
  get(id) { return this._run("readonly", store => store.get(id)); }
  /** ENTRY in place of the one called ID: both happen, or neither. */
  replace(id, entry) { return this._run("readwrite", store => { store.delete(id); return store.put(entry); }); }
  all() { return this._run("readonly", store => store.getAll()); }
}

/**
 * Unsaved work survives a crash: a few seconds after a change the whole document is copied aside, and the copy goes when
 * the work is saved or given up. After a crash the next Office window opens it again as unsaved work; the person's file
 * is never written here. A copy of a window that is still open is left alone.
 */
export class OfficeRecovery {
  constructor(app, { store = new RecoveryStore(), locks = globalThis.navigator?.locks } = {}) {
    Object.assign(this, { app, store, locks, waiting: new Map(), givenUp: new Map(), found: [], windowId: crypto.randomUUID() });
  }

  /** Finds the copies that windows which are gone have left. */
  async start(leftovers = []) {
    try {
      this.locks?.request(WINDOW_LOCK + this.windowId, () => new Promise(resolve => { this._leave = resolve; })).catch(() => {});
      const claim = async () => {
        const held = new Set(((await this.locks?.query())?.held || []).map(lock => lock.name));
        this.found = (await this.store.all()).filter(entry => !held.has(WINDOW_LOCK + entry.owner));
        for (const entry of [...this.found, ...await this._emptiedFiles(leftovers)]) {
          entry.owner = this.windowId;
          await this.store.put(entry);
          if (!this.found.includes(entry)) this.found.push(entry);
        }
      };
      await (this.locks ? this.locks.request("appmage-office-recovery", claim) : claim());
    } catch (error) { this.app.log.warn("Office could not look for unsaved work of an earlier window", { message: error?.message }); }
  }

  /**
   * Office before 0.3.1 could save an empty file while closing. When its own list of open tabs still has the content of
   * a file that is empty now, that content is offered back.
   */
  async _emptiedFiles(tabs) {
    const entries = [];
    for (const { path, title, originalContent } of tabs) {
      if (!path || typeof originalContent !== "string" || !originalContent || this.found.some(entry => entry.path === path)) continue;
      const file = await this.app.rpc("FileManagerRpc.getFileMetadata", { filePath: path }).catch(() => null);
      if (file?.size !== 0) continue;
      const { extension, text } = formatOf(path);
      try {
        const bytes = text ? new TextEncoder().encode(originalContent) : base64ToBytes(originalContent);
        entries.push({ id: crypto.randomUUID(), path, title, docType: formatOf(path).type, extension, bytes, baseline: await digestBytes(new Uint8Array()), reason: "emptied" });
      } catch { /* not the content of a file */ }
    }
    return entries;
  }

  /** The copy that belongs to this tab, if there is one; it is the tab's from now on. */
  take(tab) {
    const index = this.found.findIndex(entry => tab.path ? entry.path === tab.path : !entry.path && entry.title === tab.title);
    return index < 0 ? null : this._give(this.found.splice(index, 1)[0], tab);
  }

  _give(entry, tab) {
    const { id } = entry;
    entry.id = tab.id;
    this._settled = Promise.resolve(this._settled).then(() => this.store.put(entry)).then(() => id !== tab.id && this.store.delete(id)).catch(error => this.app.log.warn("A recovery copy could not be moved", { message: error?.message }));
    return entry;
  }

  /** The document of this tab changed. */
  changed(tab, delay = null) {
    if (!tab?.dirty || this._stopped) return;
    this.givenUp.delete(tab.id);   // the person goes on with it
    const now = Date.now(), wait = this.waiting.get(tab.id) || { since: now };
    clearTimeout(wait.timer);
    // a document that takes long to copy is copied less often, so typing stays smooth
    const idle = delay ?? Math.max(IDLE_MS, (wait.cost || 0) * 10);
    wait.timer = setTimeout(() => this.app._queueForTab(tab, () => this.keep(tab)), delay === null ? Math.max(0, Math.min(idle, wait.since + Math.max(LONGEST_WAIT_MS, idle) - now)) : idle);
    this.waiting.set(tab.id, wait);
  }

  async keep(tab) {
    const adapter = this.app.tabAdapters.get(tab.id), wait = this.waiting.get(tab.id);
    const isKept = () => tab.dirty && !this.givenUp.has(tab.id) && this.app.documentTabs.includes(tab);
    if (!adapter || this._stopped || !isKept()) return;
    const started = performance.now();
    try {
      const own = extensionOf(tab.path), extension = own && formatOf(tab.path).writes && adapter.canSave(own) ? own : saveAsExtensions(tab).find(item => adapter.canSave(item));
      if (!extension) return;
      const { textFile } = adapter;
      if (textFile) adapter.textFile = { ...textFile, ...UTF8 };   // the copy can hold every character
      let bytes;
      try { bytes = await adapter.exportBytes(extension); } finally { if (textFile) Object.assign(adapter.textFile, { encoding: textFile.encoding, bom: textFile.bom }); }
      const baseline = tab.path ? this.app._diskBaseline.get(tab.path) : undefined;
      const copy = { id: tab.id, owner: this.windowId, path: tab.path, title: tab.title, docType: tab.docType, extension, bytes, acceptedLoss: tab.acceptedLoss || null, keepOther: Boolean(tab.keepOther),
        losses: await adapter.losses || null, encoding: textFile ? { encoding: textFile.encoding, bom: textFile.bom } : null, reason: tab.recovered || "stopped",
        baseline: baseline === undefined ? null : await digestBytes(base64ToBytes(baseline)) };
      await this._settled;
      if (!isKept()) return;   // nothing may wait between this and the storing
      await this.store.put(copy);
      if (wait) Object.assign(wait, { since: Date.now(), cost: performance.now() - started });
    } catch (error) { this.app.log.warn("Unsaved work could not be copied aside", { code: error?.code, message: error?.message }); }
  }

  /** A copy that could not be opened is never thrown away: it leaves the tab's place before new work can be stored there, and the next start tries it again. Answers how to give it up. */
  async setAside(entry) {
    const kept = { ...entry, id: crypto.randomUUID(), owner: this.windowId };
    const moved = Promise.resolve(this._settled).then(() => this.store.replace(entry.id, kept));
    this._settled = moved.catch(() => {});
    await moved;
    return { giveUp: () => this.store.delete(kept.id) };
  }

  /** The work is saved or given up. */
  async forget(tab) {
    clearTimeout(this.waiting.get(tab.id)?.timer);
    this.waiting.delete(tab.id);
    await this._settled;
    await this.store.delete(tab.id).catch(error => this.app.log.warn("A recovery copy could not be removed", { message: error?.message }));
  }

  /** "Don't Save": the copies go, so that the work does not come back. They are remembered until the tab or the window has gone. */
  async giveUp(tabs) {
    for (const { id } of tabs) this.givenUp.set(id, null);
    await this._settled;
    await Promise.all(tabs.map(async tab => {
      const copy = await this.store.get(tab.id).catch(() => null);
      if (this.givenUp.has(tab.id)) this.givenUp.set(tab.id, copy);
      await this.forget(tab);
    }));
  }

  /** The tab has gone, and with it what was remembered of it. */
  async closed(tab) {
    await this.forget(tab);
    this.givenUp.delete(tab.id);
  }

  /** The window stays open after all: the copies are back at once, and then follow what is on screen. */
  async keepAgain() {
    const tabs = this.app.documentTabs.filter(tab => tab.dirty && this.givenUp.has(tab.id)), copies = tabs.map(tab => this.givenUp.get(tab.id)).filter(Boolean);
    this.givenUp.clear();
    this._settled = Promise.resolve(this._settled).then(() => Promise.all(copies.map(copy => this.store.put(copy)))).catch(error => this.app.log.warn("A recovery copy could not be put back", { message: error?.message }));
    for (const tab of tabs) this.changed(tab, 0);
    await this._settled;
  }

  stop() {
    this._stopped = true;
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this._leave?.();
  }
}
