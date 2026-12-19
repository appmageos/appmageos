// The magnifier follows the text caret in first-party surfaces. A surface reports its
// caret over its socket ("a11y:caret" {rect, viewport}, CSS pixels in its own viewport; see
// client/core/CaretFollow.js); this adds where that surface is on screen and sends the point to
// the appmage-a11y plugin as {center} (global layout coordinates). Only while the magnifier is on
// and follows focus; otherwise surfaces are told to stop and reports are dropped.
//
// Where a surface is:
// - An app window (its UI Controller registration has a windowInstanceId): the compositor view
//   whose title carries "| <windowInstanceId> - AppMageOS - " (appmage/list-views gives global
//   layout x/y). Only the window with keyboard focus (activated) counts, so a caret blinking in a
//   background window never moves the view. A native title bar above the page (the installer's
//   GTK header bar) is the view's height minus the page's.
// - A layer-shell surface (desktop, panel, overlays): output-relative, so the output's layout
//   origin, plus the panel insets for the shared transient host that sits below the panel.
// CSS pixels are logical pixels (WebKit draws at the output scale itself), which is what Wayfire's
// layout uses, so no scale factor applies.
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

const VIEWS_TTL_MS = 300;
const MAX_COORD = 100_000;

const finite = (value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORD;

/** The caret's centre in the surface's own viewport, or null for a malformed report. */
export function caretPoint(payload) {
  const r = payload?.rect;
  if (!r || ![r.x, r.y, r.width, r.height].every(finite) || r.width < 0 || r.height < 0) return null;
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

/** True when this compositor view is the window of that windowInstanceId. */
export function viewForInstance(view, windowInstanceId) {
  return Boolean(windowInstanceId) && view?.toplevel !== false && String(view?.title || "").includes(`| ${windowInstanceId} - AppMageOS - `);
}

/**
 * The caret point in global layout coordinates, or null when the surface is not where the
 * keyboard is (or not found).
 * - point: {x, y} in the surface viewport (caretPoint)
 * - windowInstanceId: the reporting app window, or null for a layer-shell surface
 * - viewport: {width, height} of the page
 * - views: appmage/list-views views (global x/y, activated)
 * - targets: appmage/get-state targets (output, layoutX/Y)
 * - insets: {top, left, ...} of the transient host, when the report came from it
 */
export function globalCaretPoint({ point, windowInstanceId = null, viewport = null, views = [], targets = [], insets = null }) {
  if (!point) return null;
  if (windowInstanceId) {
    const view = views.find((v) => viewForInstance(v, windowInstanceId));
    if (!view || !view.activated || view.minimized) return null;
    const vh = Number(viewport?.height) || 0;
    const vw = Number(viewport?.width) || 0;
    // Native chrome above the page (a GTK header bar); none for our in-page title bars.
    const top = vh > 0 ? Math.min(Math.max(0, view.height - vh), 120) : 0;
    const left = vw > 0 ? Math.min(Math.max(0, (view.width - vw) / 2), 16) : 0;
    const x = Math.min(Math.max(view.x + left + point.x, view.x), view.x + view.width);
    const y = Math.min(Math.max(view.y + top + point.y, view.y), view.y + view.height);
    return { x: Math.round(x), y: Math.round(y) };
  }
  // A layer-shell surface: on the output of the focused window (the one people are working on).
  const focused = views.find((v) => v?.activated && v.output);
  const output = (focused && targets.find((t) => t.output === focused.output)) || targets.find((t) => t.current) || targets[0];
  if (!output) return null;
  const x = (Number(output.layoutX) || 0) + (Number(insets?.left) || 0) + point.x;
  const y = (Number(output.layoutY) || 0) + (Number(insets?.top) || 0) + point.y;
  return { x: Math.round(x), y: Math.round(y) };
}

export default class CaretFollow extends BaseClass {
  constructor(appServer, { now = () => Date.now() } = {}) {
    super(appServer);
    this.appServer = appServer;
    this.now = now;
    this.active = false;
    this.last = null;
    this.pending = null;
    this.busy = null;
    this.viewsCache = null;
    this.sockets = new WeakSet();
  }

  /** Listens on every session socket (now and later). Retries until the socket server exists. */
  attach() {
    if (this._attached) return;
    const io = this.appServer?.io;
    if (!io) {
      this._attachTimer = setTimeout(() => this.attach(), 1000);
      this._attachTimer.unref?.();
      return;
    }
    this._attached = true;
    io.on("connection", (socket) => this.watch(socket));
    for (const socket of io.sockets?.sockets?.values?.() || []) this.watch(socket);
  }

  watch(socket) {
    if (!socket?.on || this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.on("a11y:caret-follow:query", () => {
      if (this.active) socket.emit("a11y:caret-follow", { active: true });
    });
    socket.on("a11y:caret", (payload) => this.report(socket, payload));
  }

  /** On while the magnifier is on and follows focus; tells every surface when this changes. */
  setActive(active) {
    const next = Boolean(active);
    if (next === this.active) return;
    this.active = next;
    this.last = null;
    this.pending = null;
    this.appServer?.io?.emit?.("a11y:caret-follow", { active: next });
  }

  /** Latest report wins: one in flight, at most one waiting. */
  report(socket, payload) {
    if (!this.active) return null;
    const point = caretPoint(payload);
    if (!point) return null;
    // refocus: the surface got the keyboard again; send even an unchanged point, since the
    // compositor may have centred the window (or followed the pointer) since the last one.
    this.pending = { socket, point, viewport: payload?.viewport || null, refocus: payload?.refocus === true || Boolean(this.pending?.refocus) };
    if (!this.busy) {
      this.busy = this._drain().finally(() => { this.busy = null; });
    }
    return this.busy;
  }

  async _drain() {
    while (this.pending) {
      const next = this.pending;
      this.pending = null;
      try {
        await this.deliver(next);
      } catch (error) {
        this.log.debug?.("Caret not sent to the magnifier", { error: error?.message });
      }
    }
  }

  async _views(compositor) {
    const at = this.now();
    if (this.viewsCache && at - this.viewsCache.at < VIEWS_TTL_MS) return this.viewsCache.views;
    const views = await compositor.listViews();
    this.viewsCache = { at, views };
    return views;
  }

  async deliver({ socket, point, viewport, refocus = false }) {
    if (!this.active) return false;
    const controller = await this.appServer.getService("UiControllerService");
    const registration = controller?.clients?.get?.(socket.id);
    if (!registration) return false;
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const views = await this._views(compositor);
    const windowInstanceId = registration.windowInstanceId || null;
    let targets = [];
    let insets = null;
    if (!windowInstanceId) {
      targets = compositor.getState?.()?.targets || (await compositor.refresh())?.targets || [];
      const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
      if (windows && (socket.id === windows.transientHostSocketId || socket.id === windows.dialogHostSocketId)) insets = windows.transientViewportInsets;
    }
    const center = globalCaretPoint({ point, windowInstanceId, viewport, views, targets, insets });
    if (!center) return false;
    if (!refocus && this.last && this.last.x === center.x && this.last.y === center.y) return false;
    if (!this.active) return false;
    const result = await compositor.call("appmage-a11y/set", { center });
    if (result?.result !== "ok") throw new Error(result?.error || "the compositor did not take the caret");
    this.last = center;
    return true;
  }

  stop() {
    clearTimeout(this._attachTimer);
  }
}
