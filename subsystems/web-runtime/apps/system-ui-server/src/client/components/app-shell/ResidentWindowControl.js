// ResidentWindowControl -- the page's side of a resident app (design:
// mini-mode-and-one-assistant-surface.md §1b, app spec "Window modes and resident windows").
//
// An app whose manifest says `launch.window.resident: true` is created once, hidden, and kept:
//   - the close button hides the window instead of closing it (Quit and Alt+F4 still close);
//   - "show in a mode" (app:resident-show) is answered while still hidden: the mode's layout and
//     size first, then the window maps itself, so it appears already right;
//   - the server is told each change (DesktopAppRegistryRpc.reportResidentWindow), so a launch
//     knows a warm window exists, and the budget can let hidden ones go.
// Nothing here knows about a particular app: OsAppShellBase wires it for any resident app.

import { recordTiming, afterNextPaint } from "../../core/OpenTiming.js";

export class ResidentWindowControl {
  /**
   * @param {{ appId: string, windowInstanceId: string, rpc: Function, socket?: object,
   *   modeControl: () => object|null, mountMode?: (mode: string, request: object) => any, onHidden?: Function, onShown?: Function,
   *   now?: () => number }} options
   */
  constructor({ appId, windowInstanceId, rpc, socket = null, modeControl, mountMode = null, onHidden = null, onShown = null, now = () => performance.now() }) {
    this.appId = appId;
    this.windowInstanceId = windowInstanceId;
    this.rpc = rpc;
    this.socket = socket;
    this.modeControl = modeControl;
    this.mountMode = mountMode;
    this.onHidden = onHidden;
    this.onShown = onShown;
    this.now = now;
    this.hidden = false;
    this.lastShowMs = null;
    this._showHandler = null;
  }

  get log() { return this._log || (this._log = new window.Logger("ResidentWindowControl")); }

  _desktop(properties) {
    const desktop = window.webkit?.messageHandlers?.desktop;
    if (!desktop) return false;
    desktop.postMessage(JSON.stringify({ action: "configure_window", id: this.windowInstanceId, properties }));
    return true;
  }

  async _report(state) {
    try {
      await this.rpc("DesktopAppRegistryRpc.reportResidentWindow", { appId: this.appId, windowInstanceId: this.windowInstanceId, ...state });
    } catch (error) {
      this.log.warn("Resident window: report failed", { error: error?.message, state });
    }
  }

  /** Called once the page is up. `warm`: created hidden at login (or after a hide). */
  async start({ warm = false } = {}) {
    this.hidden = Boolean(warm);
    // The close button hides; anything else the app asks before closing still runs first.
    const previous = window.__appRequestClose;
    window.__appRequestClose = async () => {
      if (typeof previous === "function" && (await previous()) === false) return false;
      await this.hide();
      return false;
    };
    // A real close (Quit, Alt+F4, a crash cleanup): the warm window is gone.
    this._offClose = window.AppMageWindow?.onClose?.(() => this._report({ gone: true }));
    this._showHandler = (payload = {}) => {
      if (payload.appId !== this.appId || (payload.windowInstanceId && payload.windowInstanceId !== this.windowInstanceId)) return;
      this.show(payload).catch((error) => this.log.warn("Resident window: show failed", { error: error?.message }));
    };
    this.socket?.on?.("app:resident-show", this._showHandler);
    // Shown some other way (an ordinary launch re-creating the window maps it): say so.
    this._visibility = () => {
      if (document.visibilityState === "visible" && this.hidden) { this.hidden = false; this.onShown?.(null); this._report({ hidden: false }); }
    };
    document.addEventListener?.("visibilitychange", this._visibility);
    // The session server restarted: tell it again that this warm window exists.
    this._reconnect = () => this._report({ hidden: this.hidden });
    this.socket?.on?.("connect", this._reconnect);
    await this._report({ hidden: this.hidden });
  }

  /** Show in a mode: lay out and size for it while hidden, then map. Resolves with the time taken. */
  async show(request = {}) {
    const { mode = "normal", width = null, height = null } = request;
    const started = this.now();
    const control = this.modeControl?.();
    await this.mountMode?.(mode, request);
    if (control) control.prepare(mode === "mini" ? "mini" : "normal", { width, height });
    this._desktop({ visible: true });
    // The warm open, for the speed budget: shown, to its next drawn frame.
    const shownAt = Date.now();
    afterNextPaint().then((paintedAt) => recordTiming({ kind: "show", name: location.pathname, shownAt, paintedAt, ms: paintedAt - shownAt, mode })).catch(() => {});
    this.hidden = false;
    this.lastShowMs = Math.round(this.now() - started);
    this.onShown?.(mode, request);
    await this._report({ hidden: false });
    if (control) await control.settle();
    return this.lastShowMs;
  }

  /** Hide instead of closing; the page stays loaded (WebKit throttles hidden pages' timers and drawing). */
  async hide() {
    if (!this._desktop({ visible: false })) {
      // Not inside the desktop shell (a separate-process window): it can only close.
      window.AppMageWindow?.control?.("close");
      return;
    }
    this.hidden = true;
    this.onHidden?.();
    window.dispatchEvent(new CustomEvent("app-shell:resident-hidden", { detail: { windowInstanceId: this.windowInstanceId } }));
    await this._report({ hidden: true });
  }

  /** Really close (the app's Quit). */
  async quit() {
    await this._report({ gone: true });
    window.__appRequestClose = null;
    window.AppMageWindow?.control?.("close", { confirmed: true }); // quitApp() asked about unsaved work
  }

  destroy() {
    if (this._showHandler) this.socket?.off?.("app:resident-show", this._showHandler);
    if (this._reconnect) this.socket?.off?.("connect", this._reconnect);
    if (this._visibility) document.removeEventListener?.("visibilitychange", this._visibility);
    this._offClose?.();
  }
}
