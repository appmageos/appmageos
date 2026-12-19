// WindowModeControl -- mini mode for an app window (design:
// project/docs/architecture/design/subsystems/web-runtime/mini-mode-and-one-assistant-surface.md).
//
// An app opts in with `mini: { width, height }` in its shell config. The window resizes itself
// (the desktop handler's configure_window for in-shell windows, AppMageWindow "set-size" for
// native-process windows); DesktopWindowRpc.setWindowMode makes it always-on-top on every
// workspace and places it. Same window, same state: nothing reloads.

import { requestWindowSize } from "./WindowSize.js";

const SETTLE_MS = 140;

export class WindowModeControl {
  /** @param {{ appId: string, windowInstanceId: string, mini: {width: number, height: number}, rpc: Function, root: HTMLElement, onChange?: Function }} options */
  constructor({ appId, windowInstanceId, mini, rpc, root, onChange = null, normal = null, initialMode = "normal" }) {
    this.appId = appId;
    this.windowInstanceId = windowInstanceId;
    this.mini = { width: Math.max(240, Number(mini?.width) || 360), height: Math.max(200, Number(mini?.height) || 520) };
    this.rpc = rpc;
    this.root = root;
    this.onChange = onChange;
    // A window opened (or shown) in a mode starts in it -- its layout is that mode's
    // from the first paint, never the full view resized afterwards.
    this.mode = initialMode === "mini" ? "mini" : "normal";
    this.normal = normal;
    this._busy = null;
  }

  get log() { return this._log || (this._log = new window.Logger("WindowModeControl")); }

  _resize(width, height) {
    requestWindowSize({ windowInstanceId: this.windowInstanceId, width, height, minWidth: this.mini.width, minHeight: this.mini.height });
  }

  /** "mini" or "normal"; resolves once the window has changed. */
  async set(mode) {
    if (mode !== "mini" && mode !== "normal") throw new Error(`Unknown window mode: ${mode}`);
    if (this._busy) await this._busy;
    if (mode === this.mode) return this.mode;
    this._changing = true;
    this._busy = (async () => {
      const size = mode === "mini" ? this.mini : (this.normal || { width: 1080, height: 720 });
      if (window.AppMageWindow?.isMaximized?.()) window.AppMageWindow.control("toggle-maximize");
      // Going mini, the server goes first: it records the window's real size and place before
      // anything shrinks (and glides it there). Going back, the window regains its size first.
      if (mode === "mini") {
        // A window that opened straight into mini (a wake word) has no normal size of its own
        // yet: its current size is the card's, so it is not kept as "normal".
        const bigger = (w, h) => w > this.mini.width + 40 || h > this.mini.height + 40;
        if (bigger(window.innerWidth, window.innerHeight)) this.normal = { width: window.innerWidth, height: window.innerHeight };
        const result = await this._compositor(mode, size);
        const real = result?.normalSize;
        if (real?.width > 0 && real?.height > 0 && bigger(real.width, real.height)) this.normal = { width: real.width, height: real.height };
      }
      this._resize(size.width, size.height);
      this.mode = mode;
      this.root?.setAttribute?.("data-window-mode", mode);
      this.onChange?.(mode);
      window.dispatchEvent(new CustomEvent("app-shell:window-mode", { detail: { mode, windowInstanceId: this.windowInstanceId } }));
      if (mode === "normal") {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
        await this._compositor(mode, size);
      }
    })();
    try { await this._busy; } finally { this._busy = null; this._changing = false; }
    return this.mode;
  }

  async _compositor(mode, size) {
    try {
      return await this.rpc("DesktopWindowRpc.setWindowMode", { windowInstanceId: this.windowInstanceId, mode, appId: this.appId, width: size.width, height: size.height });
    } catch (error) {
      // The window still changes size; only stacking/placement is missing.
      this.log.warn("Window mode: the compositor part failed", { mode, error: error?.message });
      return null;
    }
  }

  /** A new mini size (the card grows for an approval); placement keeps the bottom edge. */
  async resize(size) {
    const width = Math.max(240, Number(size?.width) || this.mini.width);
    const height = Math.max(200, Number(size?.height) || this.mini.height);
    if (width === this.mini.width && height === this.mini.height) return;
    this.mini = { width, height };
    if (this.mode !== "mini") return;
    this._resize(width, height);
    try {
      await this.rpc("DesktopWindowRpc.setWindowMode", { windowInstanceId: this.windowInstanceId, mode: "mini", appId: this.appId, width, height });
    } catch (error) {
      this.log.warn("Window mode: resize placement failed", { error: error?.message });
    }
  }

  /** The mode changed outside this window (the compositor already sized and placed it): only
   * the app's own layout follows. */
  adopt(mode, normalSize = null) {
    // Our own change echoed back by the server: set() is already doing it.
    if (this._changing || mode === this.mode) return;
    if (mode === "mini") {
      // A "normal" size that is really the card's (the window opened mini) is not kept.
      const real = (size) => size?.width > this.mini.width + 40 || size?.height > this.mini.height + 40;
      const page = { width: window.innerWidth, height: window.innerHeight };
      this.normal = real(normalSize) ? { width: normalSize.width, height: normalSize.height } : (this.normal || (real(page) ? page : null));
    } else if (window.innerWidth <= this.mini.width + 40 && window.innerHeight <= this.mini.height + 40) {
      // Back to normal from outside (a launch from the launcher or the panel): a window still at
      // the mini size grows to its normal size; the compositor may not have sized it.
      const size = this.normal || { width: 1080, height: 720 };
      this._resize(size.width, size.height);
    }
    this.mode = mode;
    this.root?.setAttribute?.("data-window-mode", mode);
    this.onChange?.(mode);
    window.dispatchEvent(new CustomEvent("app-shell:window-mode", { detail: { mode, windowInstanceId: this.windowInstanceId, external: true } }));
  }

  toggle() { return this.set(this.mode === "mini" ? "normal" : "mini"); }

  /** While the window is hidden, take on a mode's layout and size (no compositor:
   * a hidden window has no view yet). The window is then mapped already right. */
  prepare(mode, size = null) {
    if (mode !== "mini" && mode !== "normal") throw new Error(`Unknown window mode: ${mode}`);
    if (mode === "mini" && size?.width && size?.height) this.mini = { width: size.width, height: size.height };
    const target = mode === "mini" ? this.mini : (this.normal || (size?.width ? { width: size.width, height: size.height } : { width: 1080, height: 720 }));
    this._resize(target.width, target.height);
    if (mode !== this.mode) {
      this.mode = mode;
      this.root?.setAttribute?.("data-window-mode", mode);
      this.onChange?.(mode);
      window.dispatchEvent(new CustomEvent("app-shell:window-mode", { detail: { mode, windowInstanceId: this.windowInstanceId, prepared: true } }));
    }
    return target;
  }

  /** Once mapped, the compositor part of the mode (mini: on top, every workspace, its place). */
  async settle() {
    const size = this.mode === "mini" ? this.mini : (this.normal || { width: window.innerWidth, height: window.innerHeight });
    return this._compositor(this.mode, size);
  }
}
