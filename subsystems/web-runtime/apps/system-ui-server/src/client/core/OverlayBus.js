// Which menu is open, and what was chosen in a context menu, told between the desktop's pages (panel,
// overlay, desktop, apps). These are messages, not settings: until 2026-12-17 they went through
// localStorage, and every opening and closing of a menu was a synced save to the disk. Nothing here
// is stored. A page that opens late asks the others once and gets the current menu.
const CHANNEL = "appmage.overlay";
const SHARED = Symbol.for("appmage.overlayBus");
/** Left behind in localStorage by older versions. */
const OLD_KEYS = ["activeOverlay", "appmage.context_menu.click", "appmage.context_menu.close", "appmage.dock.contextMenu"];

export class OverlayBus {
  constructor({ channel = openChannel(), id = Math.random().toString(36).slice(2), now = Date.now } = {}) {
    this._channel = channel;
    this._id = id;
    this._now = now;
    this._menu = { name: "", at: 0, by: "" };
    this._menuListeners = new Set();
    this._actionListeners = new Set();
    if (!channel) return;
    channel.onmessage = (event) => this._receive(event?.data);
    channel.unref?.(); // Node (tests): an open channel must not keep the process running
    this._send({ type: "ask" });
  }

  /** The open menu's component name, or "". */
  openMenu() { return this._menu.name; }

  setOpenMenu(name) {
    // Later than everything seen, also when the clock was set back.
    this._take({ name: String(name || ""), at: Math.max(this._now(), this._menu.at + 1), by: this._id });
    this._send({ type: "menu", menu: this._menu });
  }

  /** Calls fn(name, { own }) when the open menu changes, here (own) or in another page. Returns the unsubscribe function. */
  onOpenMenu(fn) { return subscribe(this._menuListeners, fn); }

  /** Tells the other pages which context menu entry was chosen. */
  sendMenuAction(action) { this._send({ type: "action", action }); }

  /** Calls fn(action) for an entry chosen in another page's context menu. Returns the unsubscribe function. */
  onMenuAction(fn) { return subscribe(this._actionListeners, fn); }

  close() {
    this._menuListeners.clear();
    this._actionListeners.clear();
    this._channel?.close?.();
    this._channel = null;
  }

  _receive(message) {
    if (message?.type === "ask") { if (this._menu.at) this._send({ type: "menu", menu: this._menu }); }
    else if (message?.type === "menu" && Number.isFinite(message.menu?.at)) this._take(message.menu);
    else if (message?.type === "action" && message.action) notify(this._actionListeners, message.action);
  }

  /** The latest write wins in every page; two at the same moment are ordered by page, so no two pages disagree. */
  _take(menu) {
    const last = this._menu;
    if (menu.at < last.at || (menu.at === last.at && menu.by <= last.by)) return;
    this._menu = { name: menu.name, at: menu.at, by: menu.by };
    if (menu.name !== last.name) notify(this._menuListeners, menu.name, { own: menu.by === this._id });
  }

  _send(message) { try { this._channel?.postMessage(message); } catch { /* the page is going away */ } }
}

function openChannel() {
  try { return typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null; } catch { return null; }
}

function subscribe(listeners, fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(listeners, ...args) {
  for (const fn of [...listeners]) {
    try { fn(...args); } catch (error) { globalThis.window?.Logger?.getLogger?.("OverlayBus")?.warn("A menu listener failed", { error: error?.message }); }
  }
}

/** The page's one bus, opened at first use and shared by every bundle in the page. */
export function overlayBus() {
  if (!globalThis[SHARED]) {
    globalThis[SHARED] = new OverlayBus();
    try { for (const key of OLD_KEYS) if (globalThis.localStorage?.getItem?.(key) != null) globalThis.localStorage.removeItem(key); } catch { /* no page storage */ }
  }
  return globalThis[SHARED];
}
