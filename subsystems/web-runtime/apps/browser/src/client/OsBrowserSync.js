/**
 * The Browser's side of sync across the person's computers on one AppMage Account.
 * Its own class (not more state on OsBrowserApp): it hands the browser's bookmarks, open tabs and
 * (when allowed) history to AccountSyncRpc.reconcile, which encrypts and syncs them, and stores
 * what comes back. When sync is off, or the account isn't signed in, it stays quiet.
 *
 * When it runs: shortly after the window opens, a few seconds after bookmarks change, half a
 * minute after the open tabs change, every five minutes, and when another computer's changes
 * arrive (account-sync-changed). Never in an incognito window.
 */
import { BrowserSyncMarks } from "./BrowserSyncMarks.js";

const FIRST_SYNC_MS = 4000;
const EVERY_MS = 5 * 60_000;
const BOOKMARKS_DELAY_MS = 3000;
const TABS_DELAY_MS = 30_000;
const HISTORY_SYNCED = 1000;
const TABS_SYNCED = 50;
/** AccountSyncRpc.reconcile takes no more. */
export const BOOKMARKS_SYNCED = 5000;

// A stable record id for a history entry: two 32-bit FNV-1a hashes of the URL plus its length.
export function historyIdOf(url) {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < url.length; i += 1) {
    const c = url.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `h${a.toString(36)}${b.toString(36)}${url.length.toString(36)}`;
}

/**
 * Remote bookmarks merged into the local list: local order first, new ones after, one per URL. Only those in
 * `deleted` go; one the answer does not name was added meanwhile. `twins` learns which records hide behind the
 * one that is shown (id -> ids): deleting it means them too.
 */
export function mergeBookmarks(local, synced, deleted = [], twins = new Map()) {
  const byId = new Map(synced.map((item) => [item.id, { id: item.id, title: item.data?.title || item.data?.url || "", url: item.data?.url || "", folder: item.data?.folder || "", ...(item.data?.icon ? { icon: item.data.icon } : {}) }]));
  const out = [];
  const urls = new Map(), gone = new Set(deleted);
  const hide = (url, id) => { const shown = urls.get(url); twins.set(shown, [...(twins.get(shown) || []), id]); };
  twins.clear();
  for (const bm of local) {
    if (gone.has(bm.id)) continue; // deleted on another computer
    const next = byId.get(bm.id) || bm;
    byId.delete(bm.id);
    if (urls.has(next.url)) { hide(next.url, bm.id); continue; }
    urls.set(next.url, bm.id);
    out.push({ ...bm, ...next });
  }
  for (const bm of byId.values()) {
    if (!bm.url) continue;
    if (urls.has(bm.url)) { hide(bm.url, bm.id); continue; }
    urls.set(bm.url, bm.id);
    out.push(bm);
  }
  return out;
}

/** Remote history merged in: per URL the newest visit wins, newest first. */
export function mergeHistory(local, synced) {
  const byUrl = new Map(local.map((entry) => [entry.url, entry]));
  for (const item of synced) {
    const entry = item.data;
    if (!entry?.url) continue;
    const here = byUrl.get(entry.url);
    if (!here || (Number(entry.lastVisitTime) || 0) > (Number(here.lastVisitTime) || 0)) {
      byUrl.set(entry.url, { url: entry.url, title: entry.title || entry.url, favicon: here?.favicon || null, visitCount: Math.max(Number(entry.visitCount) || 1, here?.visitCount || 1), lastVisitTime: Number(entry.lastVisitTime) || Date.now() });
    }
  }
  return [...byUrl.values()].sort((x, y) => (y.lastVisitTime || 0) - (x.lastVisitTime || 0));
}

export class OsBrowserSync {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /** @param {object} app  the OsBrowserApp */
  constructor(app) {
    this.app = app;
    this.timers = {};
    this.otherComputers = [];
    this.applying = false;
    this.stopped = false;
    this.marks = new BrowserSyncMarks(app.profileStorage);
    this.twins = new Map();
    this.bookmarksProblem = null; // "TOO_MANY", "NO_ROOM": they do not sync, and the Bookmark Manager says so
    this.historyGiven = 0; // when the history last went to the account
    this.quiet = false; // off / not signed in: stop asking until something changes
  }

  // The existing account protocol has no profile namespace.
  get localOnly() {
    return this.app.isIncognito || (this.app.profileId ?? "default") !== "default";
  }

  start(socket) {
    if (this.localOnly) return;
    this.timers.first = setTimeout(() => this.syncAll(), FIRST_SYNC_MS);
    this.timers.every = setInterval(() => this.syncAll(), EVERY_MS);
    if (socket?.on) {
      const onChanged = (event) => {
        const kind = event?.kind;
        // Settings, Wi-Fi, clipboard, apps and key requests are not the Browser's to reconcile.
        if (kind && !["bookmarks", "tabs", "history"].includes(kind)) return;
        this.quiet = false;
        if (kind && kind !== "tabs") this.later(kind, 500);
        else this.later("all", 500);
      };
      socket.on("account-sync-changed", onChanged);
      this.offSocket = () => socket.off?.("account-sync-changed", onChanged);
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timers.first);
    clearInterval(this.timers.every);
    for (const key of Object.keys(this.timers)) clearTimeout(this.timers[key]);
    this.offSocket?.();
  }

  later(kind, ms) {
    if (this.stopped || this.localOnly) return;
    clearTimeout(this.timers[`k:${kind}`]);
    this.timers[`k:${kind}`] = setTimeout(() => (kind === "all" ? this.syncAll() : this.syncKind(kind)), ms);
  }

  bookmarksChanged() { if (!this.applying) this.later("bookmarks", BOOKMARKS_DELAY_MS); }
  /** The person deleted these here; only this makes sync delete them. */
  bookmarksDeleted(ids) { if (!this.localOnly) this.marks.deleted("bookmarks", ids.flatMap(id => [id, ...(this.twins.get(id) || [])])); }
  /** Changed here: the same page's records that hide behind it go, or the old one would show up again. */
  bookmarkEdited(id) { if (!this.localOnly) this.marks.deleted("bookmarks", this.twins.get(id) || []); }
  historyDeleted(urls) { if (!this.localOnly) { this.marks.deleted("history", urls.map(historyIdOf)); this.historyChanged(); } }
  /** A load that failed is no visit. Only one that may have reached the account is named: an older visit elsewhere stays. */
  visitTakenBack(url, at) { if (at <= this.historyGiven) this.historyDeleted([url]); }
  historyCleared(from = 0) { if (!this.localOnly) { this.marks.cleared(from); this.historyChanged(); } }
  tabsChanged() { this.later("tabs", TABS_DELAY_MS); }
  historyChanged() { this.later("history", TABS_DELAY_MS); }

  async syncAll() {
    if (this.quiet) return;
    for (const kind of ["bookmarks", "tabs", "history"]) {
      if (await this.syncKind(kind) === "quiet") return;
    }
  }

  itemsFor(kind) {
    if (kind === "bookmarks") return this.app.bookmarks.map((bm) => ({ id: bm.id, data: { title: bm.title || "", url: bm.url || "", folder: bm.folder || "", icon: bm.icon || null } }));
    if (kind === "tabs") return (this.app.tabs || []).filter((tab) => /^https?:/iu.test(tab.url || "")).slice(0, TABS_SYNCED).map((tab) => ({ title: tab.title || "", url: tab.url }));
    return this.app.historyStore.get().filter((e) => /^https?:/iu.test(e.url || "")).slice(0, HISTORY_SYNCED)
      .map((e) => ({ id: historyIdOf(e.url), data: { url: e.url, title: e.title || "", visitCount: e.visitCount || 1, lastVisitTime: e.lastVisitTime || 0 } }));
  }

  async syncKind(kind) {
    if (this.stopped || this.localOnly) return "stopped";
    let result;
    if (kind === "bookmarks") this.app.refreshBookmarks?.();
    if (kind === "history") this.historyGiven = Date.now();
    const items = this.itemsFor(kind), named = kind === "tabs" ? {} : this.marks.of(kind);
    if (kind === "bookmarks" && items.length > BOOKMARKS_SYNCED) {
      const sync = await this.app.rpc("AccountSyncRpc.status").catch(() => null);
      this.bookmarksProblem = sync?.on && sync.signedIn && sync.kinds?.bookmarks ? "TOO_MANY" : null;
      return "failed";
    }
    try {
      result = await this.app.rpc("AccountSyncRpc.reconcile", { kind, items, ...named });
    } catch (error) {
      this.log.debug("Browser sync call failed", { kind, message: error?.message });
      return "failed";
    }
    if (result?.off) return "off";
    if (!result?.ok) {
      // Not signed in / sign in again / needs the sync code: Settings shows it; stop asking.
      if (/^SYNC_(SIGN_IN|SIGN_IN_AGAIN|NEEDS_CODE|KEY_MISMATCH)$/u.test(result?.code || "")) { this.quiet = true; return "quiet"; }
      this.log.debug("Browser sync refused", { kind, code: result?.code });
      return "failed";
    }
    if (kind !== "tabs") this.marks.settle(kind, named);
    try { this.apply(kind, result); } catch (error) {
      // Not kept here. The account keeps its own: what is missing here is not deleted there.
      this.log.warn("What came from the account was not saved", { kind, code: error?.code });
      if (kind === "bookmarks") this.bookmarksProblem = "NO_ROOM";
      return "failed";
    }
    if (kind === "bookmarks") this.bookmarksProblem = null;
    return "ok";
  }

  apply(kind, result) {
    // Deleted here while the account was answering: the next hand-over says it.
    const later = kind === "tabs" ? {} : this.marks.of(kind), named = new Set((later.deleted || []).map((mark) => mark.id));
    const cleared = (entry) => (later.cleared || []).some(({ from, at }) => entry?.lastVisitTime >= from && entry.lastVisitTime <= at);
    const items = (Array.isArray(result.items) ? result.items : []).filter((item) => !named.has(item.id) && !cleared(item.data));
    if (kind === "bookmarks") {
      this.app.refreshBookmarks?.(); // another window can have stored newer ones meanwhile
      const merged = mergeBookmarks(this.app.bookmarks, items, result.deleted, this.twins);
      if (JSON.stringify(merged) === JSON.stringify(this.app.bookmarks)) return;
      this.applying = true;
      try { this.app.bookmarks = merged; this.app._bookmarksChanged(); } finally { this.applying = false; }
    } else if (kind === "history") {
      const store = this.app.historyStore;
      const merged = mergeHistory(store.get(), items);
      if (JSON.stringify(merged) !== JSON.stringify(store.get())) store._save(merged);
    } else if (kind === "tabs") {
      this.otherComputers = items.filter((item) => item.id !== result.device).map((item) => ({
        computer: String(item.data?.name || item.id),
        updatedAt: item.data?.updatedAt || null,
        tabs: (Array.isArray(item.data?.tabs) ? item.data.tabs : []).filter((tab) => /^https?:/iu.test(tab.url || "")),
      })).filter((c) => c.tabs.length);
      this.app._updateMenu?.();
    }
  }
}
