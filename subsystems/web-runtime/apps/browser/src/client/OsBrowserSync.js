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
const FIRST_SYNC_MS = 4000;
const EVERY_MS = 5 * 60_000;
const BOOKMARKS_DELAY_MS = 3000;
const TABS_DELAY_MS = 30_000;
const HISTORY_SYNCED = 1000;
const TABS_SYNCED = 50;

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

/** Remote bookmarks merged into the local list: local order first, new ones after, one per URL. */
export function mergeBookmarks(local, synced) {
  const byId = new Map(synced.map((item) => [item.id, { id: item.id, title: item.data?.title || item.data?.url || "", url: item.data?.url || "", folder: item.data?.folder || "", ...(item.data?.icon ? { icon: item.data.icon } : {}) }]));
  const out = [];
  const urls = new Set();
  for (const bm of local) {
    const next = byId.get(bm.id);
    if (!next) continue; // deleted on another computer
    byId.delete(bm.id);
    if (urls.has(next.url)) continue;
    urls.add(next.url);
    out.push({ ...bm, ...next });
  }
  for (const bm of byId.values()) {
    if (!bm.url || urls.has(bm.url)) continue;
    urls.add(bm.url);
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
    try {
      result = await this.app.rpc("AccountSyncRpc.reconcile", { kind, items: this.itemsFor(kind) });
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
    this.apply(kind, result);
    return "ok";
  }

  apply(kind, result) {
    const items = Array.isArray(result.items) ? result.items : [];
    if (kind === "bookmarks") {
      const merged = mergeBookmarks(this.app.bookmarks, items);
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
