// The Browser in its own process (shell/src/browser_process.rs).
//
// In the desktop shell, the desktop page carries the shell's requests to the server for every
// window (SitePermissionBridge, WindowResponsivenessBridge in desktop-shell). The Browser's own
// process has no desktop page, so its own page carries them for its windows, through the one
// native handler that process gives it (`browserProcess`, which accepts only these messages):
// - location for tabs a person allowed to know it (no GeoClue on the image): the shell asks the
//   window it last used (`appmage-location-request`), the answer is SitePermissionsRpc.location;
// - "not responding" reports to DesktopWindowRpc.reportWindowResponsiveness, so the UI
//   controller and the Assistant see a frozen Browser window;
// - a print that failed, so the person is told (print_notice.rs);
// - the person's settings for that (desktop-behavior), and the Assistant's checks and
//   Wait / Reload (desktop-window-probe / desktop-window-recover) for this process's windows.
// Anything that fails answers "Location is not available": a page never gets a place unasked.

export const LOCATION_EVENT = "appmage-location-request";
export const REPORT_EVENT = "appmage-window-responsiveness";
export const PRINT_FAILED_EVENT = "appmage-print-failed";
const GROUP = "desktop-behavior";

/** True in a Browser window of the Browser's own process (set by browser_process.rs). */
export function inBrowserProcess(win = typeof window !== "undefined" ? window : null) {
  return Boolean(win?.__appmageBrowserProcess && win?.webkit?.messageHandlers?.browserProcess);
}

/** The shell's not-responding settings from desktop-behavior (the native side clamps them). */
export function responsivenessPolicy(behavior = {}) {
  const wait = Number(behavior?.frozenAppWaitSeconds);
  return {
    action: "set_responsiveness_policy",
    ...(Number.isFinite(wait) ? { waitSeconds: Math.round(wait) } : {}),
    autoReloadShell: behavior?.frozenShellAutoReload !== false,
    crashReport: behavior?.frozenAppCrashReport === true,
  };
}

export class BrowserProcessBridge {
  /**
   * @param {{ rpc: (method: string, params?: object) => Promise<any>, socket?: any, target?: EventTarget, post?: (message: object) => void }} options
   */
  constructor({ rpc, socket = null, target = typeof window !== "undefined" ? window : null, post = null } = {}) {
    this.rpc = rpc;
    this.socket = socket;
    this.target = target;
    this.post = post || ((message) => window.webkit?.messageHandlers?.browserProcess?.postMessage(JSON.stringify(message)));
    this.onLocation = (event) => { this.locate(event?.detail).catch(() => {}); };
    this.onReport = (event) => { this.report(event?.detail).catch(() => {}); };
    this.onPrintFailed = (event) => this.printFailed(event?.detail);
    this.onSettings = (data) => { if (data?.name === GROUP) this.applyPolicy(data.settings); };
    this.onProbe = (data = {}) => this.post({ action: "probe_window", ...(data?.window ? { id: String(data.window) } : {}) });
    this.onRecover = (data = {}) => {
      if (data?.window) this.post({ action: "recover_window", id: String(data.window), how: data.how === "wait" ? "wait" : "reload" });
    };
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("BrowserProcessBridge") : { info() {}, warn() {}, debug() {} });
  }

  async start() {
    this.target?.addEventListener?.(LOCATION_EVENT, this.onLocation);
    this.target?.addEventListener?.(REPORT_EVENT, this.onReport);
    this.target?.addEventListener?.(PRINT_FAILED_EVENT, this.onPrintFailed);
    this.socket?.on?.("SETTINGS_CHANGED", this.onSettings);
    this.socket?.on?.("desktop-window-probe", this.onProbe);
    this.socket?.on?.("desktop-window-recover", this.onRecover);
    try {
      this.applyPolicy(await this.rpc("OSConfigurationRpc.getSettings", { name: GROUP }));
    } catch (error) {
      this.log.warn("Window responsiveness settings not read; the Browser keeps its defaults", { error: error?.message });
    }
    return this;
  }

  stop() {
    this.target?.removeEventListener?.(LOCATION_EVENT, this.onLocation);
    this.target?.removeEventListener?.(REPORT_EVENT, this.onReport);
    this.target?.removeEventListener?.(PRINT_FAILED_EVENT, this.onPrintFailed);
    this.socket?.off?.("SETTINGS_CHANGED", this.onSettings);
    this.socket?.off?.("desktop-window-probe", this.onProbe);
    this.socket?.off?.("desktop-window-recover", this.onRecover);
  }

  applyPolicy(behavior) {
    const message = responsivenessPolicy(behavior || {});
    this.post(message);
    return message;
  }

  async locate(detail = {}) {
    let message = { action: "location_response", requestId: String(detail?.requestId || ""), error: "Location is not available" };
    try {
      const place = await this.rpc("SitePermissionsRpc.location", {});
      if (place?.ok && Number.isFinite(place.latitude) && Number.isFinite(place.longitude)) {
        message = { action: "location_response", requestId: message.requestId, latitude: place.latitude, longitude: place.longitude, accuracy: Number(place.accuracy) || 500000 };
      }
    } catch (error) {
      this.log.warn("Location not read", { error: error?.message });
    }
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

  async report(detail) {
    if (!detail?.window || !detail?.state) return;
    try {
      await this.rpc("DesktopWindowRpc.reportWindowResponsiveness", detail);
    } catch (error) {
      this.log.warn("Window responsiveness report not delivered", { window: detail.window, state: detail.state, error: error?.message });
    }
  }
}
