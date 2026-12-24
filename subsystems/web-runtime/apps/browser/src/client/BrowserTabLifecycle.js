// Timed eviction is opt-in. The controller handles pressure separately.
export const DEFAULT_IDLE_DISCARD_MINUTES = 10;
export const TICK_MS = 30_000;

// Count the active tab even if its timestamp has not been published yet.
// Stable sort uses tab order for tied timestamps, including restored tabs.
export function recentTabIds(tabs, activeTabId) {
  const live = tabs.filter(tab => tab && !tab.discarded);
  const active = live.find(tab => tab.id === activeTabId) ?? live.find(tab => tab.active);
  const recent = new Set(active ? [active.id] : []);
  const background = live.filter(tab => tab !== active);
  background.sort((a, b) => (b.lastActivatedAt || 0) - (a.lastActivatedAt || 0));
  for (const tab of background.slice(0, 3 - recent.size)) recent.add(tab.id);
  return recent;
}

/** The ids of hidden tabs idle for at least `idleMs`, longest-hidden first. */
export function idleDiscardCandidates(tabs, { activeTabId, now, idleMs, isProtected = () => false }) {
  if (!(idleMs > 0)) return [];
  const recent = recentTabIds(tabs, activeTabId);
  return tabs
    .filter(tab => tab && !recent.has(tab.id) && !tab.discarded && !tab.discardRequested
      && !tab.pinned && !tab.keepActive && !isProtected(tab))
    .map(tab => ({ id: tab.id, hiddenSince: Number(tab.hiddenSince ?? tab.lastActivatedAt) || now }))
    .filter(entry => now - entry.hiddenSince >= idleMs)
    .sort((a, b) => a.hiddenSince - b.hiddenSince)
    .map(entry => entry.id);
}

/** Idle threshold in ms for a minutes setting; 0 or negative disables idle discard. */
export function idleThresholdMs(minutes) {
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}

export class BrowserTabLifecycle {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  constructor({ getTabs, getActiveTabId, isProtected, requestDiscard, getIdleMinutes, now = () => Date.now(), tickMs = TICK_MS }) {
    Object.assign(this, { getTabs, getActiveTabId, isProtected, requestDiscard, getIdleMinutes, now, tickMs });
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** A tab stopped being the visible one. */
  noteHidden(tab) {
    if (tab) tab.hiddenSince = this.now();
  }

  tick() {
    const now = this.now();
    const idleMs = idleThresholdMs(this.getIdleMinutes());
    const ids = idleDiscardCandidates(this.getTabs(), {
      activeTabId: this.getActiveTabId(), now, idleMs, isProtected: this.isProtected
    });
    for (const id of ids) this.requestDiscard(id, "idle");
    return ids;
  }
}

// A normal content view, outside the user's tab list until it is claimed.
// Off unless `preparedNewTab` is set: it keeps one more page in memory, and until 2026-12-17 it never
// ran in practice, because nothing started the service that sends the memory level.
// The server sends the memory level once when the window registers, then only when it changes.
// TODO: pass this value to browser.rs instead of duplicating the native routes.
export const NEW_TAB_PAGE_URL = "http://localhost:7070/desktop?overlay=OsBrowserNewTab";

/** Whether a tab address is our New Tab page: compared by origin, path and parameter, never by text inside it. */
export function isNewTabUrl(address) {
  if (!address || address === "about:newtab" || address === "about:blank") return true;
  let url;
  try { url = new URL(address); } catch { return false; }
  const page = new URL(NEW_TAB_PAGE_URL);
  const overlays = url.searchParams.getAll("overlay");
  return url.origin === page.origin && url.pathname === page.pathname && overlays.length === 1 && overlays[0] === page.searchParams.get("overlay");
}

/** The address a Browser window starts on, from its own address; null for script and inline documents. */
export function startAddress(value) {
  const address = String(value || "").trim();
  return address && !/^(?:javascript|vbscript|data|blob|filesystem|view-source):/iu.test(address) ? address : null;
}

export class BrowserNewTabSpare {
  constructor(browser) {
    this.browser = browser;
    const route = new URL(NEW_TAB_PAGE_URL);
    if (browser.profileId && browser.profileId !== "default") {
      route.searchParams.set("browserProfileId", browser.profileId);
    }
    if (browser.isIncognito) route.searchParams.set("incognito", "true");
    this.pageUrl = route.href;
    this.allowed = false;
    this.id = null;
    this.ready = false;
  }

  sample(snapshot) {
    this.allowed = snapshot?.level === "normal";
    if (this.allowed) this.schedule();
    else this.stop();
  }

  eligible() {
    return this.allowed && this.browser._getBrowserSettings().preparedNewTab === true && !document.hidden && this.browser.tabs.length > 0 &&
      !this.browser._getBrowserSettings().memorySaver;
  }

  schedule() {
    if (this.id || this.timer || !this.eligible()) return;
    this.timer = setTimeout(() => this.prepare(), 120);
  }

  prepare() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.id || !this.eligible()) return;
    const tabId = "spare_" + crypto.randomUUID();
    this.id = tabId;
    this.browser.bus.send("new_tab", {
      tabId, url: "about:newtab", active: false, incognito: this.browser.isIncognito
    });
    this.loadTimeout = setTimeout(() => this.stop(), 4000);
  }

  navigation(tabId, url) {
    if (this.id && tabId === this.id && url !== this.pageUrl) this.stop();
  }

  async loaded(tabId) {
    if (!this.id || tabId !== this.id) return;
    const script = 'location.href === ' + JSON.stringify(this.pageUrl) +
      ' && document.hidden && !!document.querySelector(".oba-newtab-search-input")';
    // The overlay can mount after WebKit reports load-finished.
    for (let attempt = 0; attempt < 6; attempt++) {
      const reply = await this.browser.bus.request("evaluate_js", { tabId, script }, 500);
      if (tabId !== this.id) return;
      if (reply?.ok && reply.result === true) {
        clearTimeout(this.loadTimeout);
        this.ready = true;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 60));
      if (tabId !== this.id) return;
    }
    this.stop();
  }

  take() {
    if (!this.ready || !this.eligible()) {
      this.schedule(); // an earlier one was given up: have one for next time
      return null;
    }
    const id = this.id;
    this.id = null;
    this.ready = false;
    this.schedule();
    return id;
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.loadTimeout);
    this.timer = null;
    const id = this.id;
    this.id = null;
    this.ready = false;
    if (id) this.browser.bus.closeTab(id);
  }
}
