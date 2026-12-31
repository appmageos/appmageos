import { isNewTabUrl } from "./BrowserTabLifecycle.js";

const PREFIX = "appmage.browser.session_";
/** Where versions up to 0.3.1 kept one session for all windows; read once, then gone. */
const SHARED = "appmage.browser.session";
/** Windows that close within this time of each other closed together: log out, restart, shut down. */
export const CLOSED_TOGETHER = 10_000;
/** Windows of a crash that never came back (their profile was not opened again) do not pile up. */
const MOST_RECORDS = 30;
/** A window that was asked for has this long to come and take its tabs; after that they count as left behind. */
const OPENING = 30_000;

const nameOf = windowId => String(windowId || "window").replace(/[^a-zA-Z0-9]/gu, "_");
const time = record => record.closedAt || record.savedAt || 0;

/**
 * The saved tabs of every normal window of a profile, one record per window (B-TAB-9): a window writes
 * only its own, so two open windows never overwrite each other. A record without `closedAt` belongs to
 * a window that is open, or was when the Browser ended without closing it (crash, power cut).
 */
export class BrowserSessions {
  constructor({ storage, windowId }) {
    this.storage = storage;
    this.name = nameOf(windowId);
  }

  #read(key) {
    try {
      const record = JSON.parse(this.storage.getItem(key) || "null");
      return Array.isArray(record?.tabs) && record.tabs.length ? record : null;
    } catch {
      return null;
    }
  }

  save(state) {
    if (state.tabs.length) this.storage.setItem(PREFIX + this.name, JSON.stringify({ ...state, savedAt: Date.now() }));
  }

  /** The window closes: windows that closed earlier are no longer "the last session" (Reopen Closed Window has them). */
  close(state, now = Date.now()) {
    if (!state.tabs.length) return;
    this.storage.setItem(PREFIX + this.name, JSON.stringify({ ...state, savedAt: now, closedAt: now }));
    const records = this.records().sort((a, b) => time(b) - time(a));
    for (const [index, record] of records.entries()) {
      if (index >= MOST_RECORDS || (record.closedAt && record.closedAt < now - CLOSED_TOGETHER)) this.forget(record);
    }
  }

  records() {
    const keys = [...this.storage.keys(PREFIX), SHARED];
    return keys.flatMap(key => {
      const record = this.#read(key);
      return record ? [{ ...record, key, name: key === SHARED ? "" : key.slice(PREFIX.length) }] : [];
    });
  }

  /**
   * Of records read a moment ago, those no other window took since: two starts at once must not show the
   * same tabs twice. This window's own stay as they were read; a link opened here may have replaced them.
   */
  untaken(saved, now = Date.now()) {
    const stored = new Map(this.records().map(record => [record.key, record]));
    return saved.filter(record => {
      const current = stored.get(record.key);
      return record.name === this.name || (current?.savedAt === record.savedAt && !(now - current.openingAt < OPENING));
    });
  }

  /** A new window was asked for to show this record. */
  opening(name) {
    const { key, name: _, ...record } = this.find(name) || {};
    if (key) this.storage.setItem(key, JSON.stringify({ ...record, openingAt: Date.now() }));
  }

  /** That window did not come: the tabs wait for the next start again. */
  notOpened(name) {
    const { key, name: _, openingAt, ...record } = this.find(name) || {};
    if (key) this.storage.setItem(key, JSON.stringify(record));
  }

  /**
   * What a plain start of the Browser brings back: the windows nobody closed, and those that closed
   * together last unless an unclosed window was still used after that. `liveWindowIds` are open now and
   * keep their tabs. The first is for this window. An earlier version's session counts only by itself.
   */
  last(liveWindowIds = [], saved = this.records()) {
    const live = new Set(liveWindowIds.map(nameOf));
    const own = saved.filter(record => record.name && (record.name === this.name || !live.has(record.name)));
    const records = own.length ? own : saved.filter(record => !record.name);
    const newest = Math.max(...records.map(time));
    const closedLast = records.some(record => record.closedAt === newest);
    return records.filter(record => !record.closedAt || (closedLast && record.closedAt >= newest - CLOSED_TOGETHER))
      .sort((a, b) => (b.name === this.name) - (a.name === this.name) || time(b) - time(a))
      .filter((record, index) => index === 0 || record.tabs.some(tab => !isNewTabUrl(tab?.url)));
  }

  /** Saved tabs that go away when this window starts to save its own: its unclosed ones, and an earlier version's session. */
  replaced() { return this.records().filter(record => !record.name || (record.name === this.name && !record.closedAt)); }

  find(name) { return this.records().find(record => record.name === name) || null; }

  /** Keeps a closed window for the new window that will show it; answers its name. */
  put(state) {
    const name = nameOf(`reopen_${crypto.randomUUID()}`);
    this.storage.setItem(PREFIX + name, JSON.stringify({ tabs: state.tabs, activeTabId: state.activeTabId, savedAt: Date.now(), openingAt: Date.now() }));
    return name;
  }

  forget(record) { this.storage.removeItem(record.key || PREFIX + record.name); }

  clear() { for (const key of [...this.storage.keys(PREFIX), SHARED]) this.storage.removeItem(key); }
}
