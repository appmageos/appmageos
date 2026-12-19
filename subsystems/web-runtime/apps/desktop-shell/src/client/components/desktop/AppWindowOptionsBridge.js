// App window options for web apps and installed apps (2026-12-08): tray icon, minimize/close to
// the tray, start at login, start minimized. The native shell (shell/src/app_window_options.rs)
// applies them to the window, the server keeps them (AppWindowOptionsRpc). The desktop page
// carries messages between the two:
// - the window's state (open / hidden in the tray / closed) to the server, which shows the
//   panel's tray icon;
// - an option the person changed in the window's menu to the server;
// - options changed elsewhere (Settings, the Assistant) to the shell;
// - the tray icon's Quit to the shell, which closes the window.

export const WINDOW_STATE_EVENT = "appmage-app-window";
export const OPTIONS_EVENT = "appmage-app-options";

/** The window menu's labels, in the person's language (the shell has no dictionaries). */
export const OPTION_LABELS = Object.freeze({
  tray: "Show in tray",
  closeToTray: "Close to tray",
  minimizeToTray: "Minimize to tray",
  autostart: "Start at login",
  startMinimized: "Start minimized",
  menu: "App options",
});

export class AppWindowOptionsBridge {
  /**
   * @param {{ rpc: (method: string, params?: object) => Promise<any>, socket?: object, target?: EventTarget, post?: (message: object) => void, destroyWindow?: (id: string) => any }} options
   */
  constructor({ rpc, socket = null, target = typeof window !== "undefined" ? window : null, post = null, destroyWindow = null } = {}) {
    this.rpc = rpc;
    this.socket = socket;
    this.target = target;
    this.post = post || ((message) => window.webkit?.messageHandlers?.desktop?.postMessage(JSON.stringify(message)));
    this.destroyWindow = destroyWindow || (async (id) => {
      const { OsWindowManager } = await import("@appmage/app-sdk/hosting");
      OsWindowManager.destroyWindow(id);
    });
    this.onState = (event) => { this.reportState(event?.detail).catch(() => {}); };
    this.onOptions = (event) => { this.saveOptions(event?.detail).catch(() => {}); };
    this.onChanged = (data) => this.applyOptions(data);
    this.onQuit = (data) => { this.quit(data).catch(() => {}); };
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("AppWindowOptionsBridge") : { info() {}, warn() {}, debug() {} });
  }

  /** The menu labels for create_window.appOptionLabels. */
  static labels(t = (key) => key) {
    return Object.fromEntries(Object.entries(OPTION_LABELS).map(([name, text]) => [name, t(text)]));
  }

  start() {
    this.target?.addEventListener?.(WINDOW_STATE_EVENT, this.onState);
    this.target?.addEventListener?.(OPTIONS_EVENT, this.onOptions);
    this.socket?.on?.("app-window-options-changed", this.onChanged);
    this.socket?.on?.("app-window-quit", this.onQuit);
    return this;
  }

  stop() {
    this.target?.removeEventListener?.(WINDOW_STATE_EVENT, this.onState);
    this.target?.removeEventListener?.(OPTIONS_EVENT, this.onOptions);
    this.socket?.off?.("app-window-options-changed", this.onChanged);
    this.socket?.off?.("app-window-quit", this.onQuit);
  }

  async reportState(detail = {}) {
    const { appId, windowId, state } = detail || {};
    if (!appId || !windowId || !["open", "hidden", "closed"].includes(state)) return null;
    try {
      return await this.rpc("AppWindowOptionsRpc.reportWindow", { appId: String(appId), windowId: String(windowId), state });
    } catch (error) {
      this.log.warn("App window state not reported", { appId, state, error: error?.message });
      return null;
    }
  }

  async saveOptions(detail = {}) {
    if (!detail?.appId || !detail.options) return null;
    try {
      return await this.rpc("AppWindowOptionsRpc.set", { appId: String(detail.appId), options: detail.options });
    } catch (error) {
      this.log.warn("App window options not saved", { appId: detail.appId, error: error?.message });
      return null;
    }
  }

  applyOptions(data = {}) {
    if (!data?.appId || !data.options) return null;
    const message = { action: "set_app_options", appId: String(data.appId), options: data.options };
    this.post(message);
    return message;
  }

  async quit(data = {}) {
    if (!data?.windowId) return false;
    await this.destroyWindow(String(data.windowId));
    return true;
  }
}
