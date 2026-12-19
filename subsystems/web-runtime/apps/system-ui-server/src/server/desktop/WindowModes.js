// WindowModes -- mini mode for any app window (design: mini-mode-and-one-assistant-surface.md).
//
// The app's own window resizes itself (a Wayland client may choose its size but never its
// position). This class does the compositor's part: always on top and on every workspace
// (wm-actions), and, when the compositor has our plugin's appmage/set-view-geometry, gliding the
// window to its place (one of nine anchors from Settings, or where the user last dragged it),
// growing it away from that anchor, and gliding it back afterwards.
import { MARGIN, anchorPoint, glideSteps, isAnchor, DEFAULT_MINI_ANCHOR } from "./anchors.js";

const SLACK = 40; // px: a window within this of the mini size is mini-sized
const VIEW_WAIT_MS = 1500; // how long a just-shown window may take to map
const VIEW_POLL_MS = 50;

export class WindowModes {
  /** @param {{ compositor: () => Promise<object>, emit?: Function, log?: object, anchorFor?: (appId) => Promise<string>, glide?: number, sleep?: Function }} options */
  constructor({ compositor, emit = () => {}, log = null, anchorFor = async () => DEFAULT_MINI_ANCHOR, glide = 6, reducedMotion = async () => false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.compositor = compositor;
    this.emit = emit;
    this.log = log;
    this.anchorFor = anchorFor;
    this.glide = Math.max(1, glide);
    this.reducedMotion = reducedMotion;
    this.sleep = sleep;
    this.windows = new Map(); // windowInstanceId -> { mode, viewId, appId, anchor, normal }
    this.lastMini = new Map(); // appId -> { x, y, anchor }: where the user last left its mini window
    this._methods = null;
  }

  async _hasGeometry(compositor) {
    if (!this._methods) {
      try { this._methods = new Set((await compositor.call("list-methods"))?.methods || []); } catch { this._methods = new Set(); }
    }
    return this._methods.has("appmage/set-view-geometry");
  }

  /** Component windows carry "| <instance> -" in their title; native-process ones only "AppMageOS - <appId>". */
  async _view(compositor, windowInstanceId, appId) {
    const views = await compositor.listViews();
    const byInstance = views.find((v) => typeof v.title === "string" && v.title.includes(`| ${windowInstanceId} - `));
    if (byInstance) return byInstance;
    if (!appId) return null;
    return views.find((v) => typeof v.title === "string" && v.toplevel !== false && v.title.endsWith(`AppMageOS - ${appId}`)) || null;
  }

  /** A window that was just asked to show (a resident window, a cold mini start) maps a moment
   * after the request: wait for its view instead of failing with "not open" and leaving it
   * below other windows (2026-12-06). */
  async _waitView(compositor, windowInstanceId, appId) {
    for (let waited = 0; ; waited += VIEW_POLL_MS) {
      const view = await this._view(compositor, windowInstanceId, appId);
      if (view || waited >= VIEW_WAIT_MS) return view;
      await this.sleep(VIEW_POLL_MS);
    }
  }

  async _move(compositor, id, from, to) {
    // Settings > Appearance > Reduce Motion: jump instead of gliding.
    const steps = glideSteps(from, to, (await this.reducedMotion().catch(() => false)) ? 1 : this.glide);
    for (let i = 0; i < steps.length; i++) {
      await compositor.call("appmage/set-view-geometry", { id, ...steps[i] });
      if (i < steps.length - 1) await this.sleep(28);
    }
  }

  mode(windowInstanceId) { return this.windows.get(windowInstanceId)?.mode || "normal"; }

  get(windowInstanceId) {
    const w = this.windows.get(windowInstanceId);
    return w ? { windowInstanceId, mode: w.mode, anchor: w.anchor, normalSize: w.normal ? { width: w.normal.width, height: w.normal.height } : null } : { windowInstanceId, mode: "normal", anchor: null, normalSize: null };
  }

  /** The mode of a window that is still open. A closed window's mode is forgotten, so
   * the app's next window does not start mini (the launcher opened the Assistant as a card). */
  async current(windowInstanceId, appId = null) {
    const w = this.windows.get(windowInstanceId);
    if (!w) return this.get(windowInstanceId);
    const view = await this._view(await this.compositor(), windowInstanceId, appId || w.appId).catch(() => undefined);
    if (view === null) { this.windows.delete(windowInstanceId); this.log?.info?.("WindowModes: forgot a closed window's mode", { windowInstanceId }); }
    return this.get(windowInstanceId);
  }

  /** An ordinary launch (launcher, panel applet, hotkey, dock) wants the normal window:
   * an open mini window goes back to normal (its own size, else the app's launch size); a closed
   * one's leftover mode is dropped. */
  async forLaunch(windowInstanceId, { appId = null, width = null, height = null } = {}) {
    const state = await this.current(windowInstanceId, appId);
    if (state.mode !== "mini") return state;
    const own = state.normalSize;
    return this.set(windowInstanceId, "normal", { appId, ...(own ? {} : { width, height }) });
  }

  async set(windowInstanceId, mode, { appId = null, anchor = null, width = null, height = null } = {}) {
    if (!windowInstanceId) throw Object.assign(new Error("windowInstanceId is required."), { code: "INVALID_INPUT" });
    if (mode !== "mini" && mode !== "normal") throw Object.assign(new Error("mode must be mini or normal."), { code: "INVALID_INPUT" });
    const compositor = await this.compositor();
    const view = await this._waitView(compositor, windowInstanceId, appId);
    if (!view) throw Object.assign(new Error("That window is not open."), { code: "WINDOW_NOT_FOUND" });
    const id = Number(view.id);
    const prior = this.windows.get(windowInstanceId);
    const key = appId || prior?.appId || windowInstanceId;
    const canPlace = await this._hasGeometry(compositor);
    let placed = false;

    // A hidden resident window that is shown again is a new compositor view: always-on-top and
    // sticky belong to the old one, so it goes through the full mini path (2026-12-06: the voice
    // card sat below other apps after its first hide).
    const sameView = prior?.viewId === id;
    if (mode === "mini" && prior?.mode === "mini" && sameView) {
      // Already mini: a new size grows it away from its anchor (top: down, bottom: up).
      if (canPlace) {
        const result = await compositor.call("appmage/set-view-geometry", { id, keep: prior.anchor, ...(width ? { width } : {}), ...(height ? { height } : {}) });
        placed = !result?.error;
      }
    } else if (mode === "mini") {
      const where = isAnchor(anchor) ? anchor : await this.anchorFor(appId).catch(() => DEFAULT_MINI_ANCHOR);
      // A window that is already about the mini size (it opened straight into mini, from
      // the wake word) has no normal size of its own; recording the card's size as "normal" made
      // restoring come back mini-sized.
      const miniish = view.width <= (Number(width) || 0) + SLACK && view.height <= (Number(height) || 0) + SLACK;
      const normal = prior?.mode === "mini" ? prior.normal
        : miniish ? null : { x: view.localX ?? view.x, y: view.localY ?? view.y, width: view.width, height: view.height };
      await compositor.call("wm-actions/set-always-on-top", { view_id: id, state: true });
      await compositor.call("wm-actions/set-sticky", { view_id: id, state: true });
      if (canPlace) {
        const now = await compositor.call("appmage/set-view-geometry", { id, query: true });
        const size = { width: width || now.width, height: height || now.height };
        const last = this.lastMini.get(key);
        // A dragged position wins until the user picks another place in Settings.
        const point = last && last.anchor === where ? { x: last.x, y: last.y } : anchorPoint(now.workarea, size, where, MARGIN);
        await this._move(compositor, id, { x: now.x, y: now.y, ...size }, { ...point, ...size });
        placed = true;
      }
      this.windows.set(windowInstanceId, { mode, viewId: id, appId: appId || null, anchor: where, normal });
    } else {
      if (canPlace && prior?.mode === "mini") {
        const now = await compositor.call("appmage/set-view-geometry", { id, query: true });
        if (now && !now.error && Number.isFinite(now.x)) {
          this.lastMini.set(key, { x: now.x, y: now.y, anchor: prior.anchor });
          const size = { width: width || prior.normal?.width, height: height || prior.normal?.height };
          // No normal place of its own (it opened mini): centred in the work area.
          const to = prior.normal ? { x: prior.normal.x, y: prior.normal.y, ...size }
            : size.width && size.height && now.workarea ? { ...anchorPoint(now.workarea, size, "center", 0), ...size } : null;
          if (to) {
            await this._move(compositor, id, { x: now.x, y: now.y, width: now.width, height: now.height }, to);
            placed = true;
          }
        }
      }
      await compositor.call("wm-actions/set-always-on-top", { view_id: id, state: false });
      await compositor.call("wm-actions/set-sticky", { view_id: id, state: false });
      this.windows.delete(windowInstanceId);
    }
    const entry = this.windows.get(windowInstanceId);
    const state = { windowInstanceId, appId: appId || prior?.appId || null, mode, placed, anchor: entry?.anchor || null, normalSize: entry?.normal ? { width: entry.normal.width, height: entry.normal.height } : null };
    this.log?.info?.("WindowModes: window mode set", { windowInstanceId, mode, placed, anchor: state.anchor });
    this.emit("desktop-window-mode-changed", state);
    return { ok: true, ...state };
  }

  forget(windowInstanceId) { this.windows.delete(windowInstanceId); }

  list() { return [...this.windows].map(([windowInstanceId, w]) => ({ windowInstanceId, appId: w.appId, mode: w.mode, anchor: w.anchor })); }
}
