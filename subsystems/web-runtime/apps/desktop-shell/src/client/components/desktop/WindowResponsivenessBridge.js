// "window not responding". The native shell watches every WebView it creates; this
// small bridge, run by the desktop page, connects it to the rest of the OS:
// - sends the person's settings (Settings > Windows: how long to wait, shell parts reload by
//   themselves, crash reports for developers) to the shell, again whenever they change;
// - forwards the shell's reports (unresponsive, prompted, reloaded, recovered, diagnosed) to the
//   server, so the UI controller and the Assistant can see a frozen window;
// - forwards a print that failed (print_notice.rs), so the person is told;
// - carries the Assistant's checks and Wait / Reload (DesktopWindowRpc.checkFrozenWindows,
//   recoverFrozenWindow) to the shell.

const GROUP = "desktop-behavior";
export const REPORT_EVENT = "appmage-window-responsiveness";
export const PRINT_FAILED_EVENT = "appmage-print-failed";
export const RECOVER_EVENT = "desktop-window-recover";
export const PROBE_EVENT = "desktop-window-probe";

/** The shell's policy message from the desktop-behavior settings (missing keys: defaults). */
export function policyMessage(behavior = {}) {
  const wait = Number(behavior?.frozenAppWaitSeconds);
  return {
    action: "set_responsiveness_policy",
    waitSeconds: Number.isFinite(wait) ? Math.min(60, Math.max(2, Math.round(wait))) : 5,
    autoReloadShell: behavior?.frozenShellAutoReload !== false,
    crashReport: behavior?.frozenAppCrashReport === true,
  };
}

export class WindowResponsivenessBridge {
  /**
   * @param {{ rpc: (method: string, params?: object) => Promise<any>, socket?: any, target?: EventTarget, post?: (message: object) => void }} options
   */
  constructor({ rpc, socket = null, target = typeof window !== "undefined" ? window : null, post = null } = {}) {
    this.rpc = rpc;
    this.socket = socket;
    this.target = target;
    this.post = post || ((message) => window.webkit?.messageHandlers?.desktop?.postMessage(JSON.stringify(message)));
    this.onReport = (event) => this.forward(event?.detail);
    this.onPrintFailed = (event) => this.printFailed(event?.detail);
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("WindowResponsivenessBridge") : { info() {}, warn() {}, debug() {} });
  }

  async start() {
    this.target?.addEventListener?.(REPORT_EVENT, this.onReport);
    this.target?.addEventListener?.(PRINT_FAILED_EVENT, this.onPrintFailed);
    this.socket?.on?.("SETTINGS_CHANGED", (data) => {
      if (data?.name === GROUP) this.applyPolicy(data.settings);
    });
    this.socket?.on?.(RECOVER_EVENT, (data) => this.recover(data));
    this.socket?.on?.(PROBE_EVENT, (data) => this.probe(data));
    try {
      this.applyPolicy(await this.rpc("OSConfigurationRpc.getSettings", { name: GROUP }));
    } catch (error) {
      this.log.warn("Window responsiveness settings not read; the shell keeps its defaults", { error: error?.message });
    }
    return this;
  }

  stop() {
    this.target?.removeEventListener?.(REPORT_EVENT, this.onReport);
    this.target?.removeEventListener?.(PRINT_FAILED_EVENT, this.onPrintFailed);
  }

  applyPolicy(behavior) {
    const message = policyMessage(behavior || {});
    this.post(message);
    this.log.debug("Window responsiveness policy sent", message);
    return message;
  }

  recover(data = {}) {
    if (!data?.window) return false;
    this.post({ action: "recover_window", id: String(data.window), how: data.how === "wait" ? "wait" : "reload" });
    return true;
  }

  /** Ask the shell whether one window (or every watched one) still answers. */
  probe(data = {}) {
    const message = { action: "probe_window" };
    if (data?.window) message.id = String(data.window);
    this.post(message);
    return message;
  }

  async printFailed(detail) {
    try {
      await this.rpc("SystemRpc.reportFailedPrint", { reason: detail?.reason || "other" });
    } catch (error) {
      this.log.warn("The failed print was not reported", { error: error?.message });
    }
  }

  async forward(detail) {
    if (!detail?.window || !detail?.state) return;
    try {
      await this.rpc("DesktopWindowRpc.reportWindowResponsiveness", detail);
    } catch (error) {
      this.log.warn("Window responsiveness report not delivered", { window: detail.window, state: detail.state, error: error?.message });
    }
  }
}
