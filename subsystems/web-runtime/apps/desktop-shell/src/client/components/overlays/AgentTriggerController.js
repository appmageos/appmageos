import { fieldOwnsKey } from "@appmage/app-sdk/component";

/**
 * Trigger controller for the Agent app (org.appmage.Agent).
 *
 * This is the "small controller" the AI Agent porting brief calls for: it owns ZERO
 * chat rendering/UI (that all lives in OsAgentApp.js, the app's real window) and its
 * only job is to open/focus that window when one of its registered *trigger sources*
 * fires. A trigger source is just a function that calls `this.fire()` when it detects
 * its condition -- today that's a global hotkey listener; the extension point is
 * `registerSource(startFn)`, where startFn receives `fire` and returns a stop function
 * (e.g. a future wake-word listener would call `registerSource(fire => startWakeWordEngine(fire))`).
 *
 * Deliberately framework-light: instantiated once from OsQuickSettings.js (the existing
 * panel/quick-settings host this applet is scoped to per the brief), independent of that
 * panel's own activate()/deactivate() lifecycle, since the hotkey must work whether or
 * not the quick-settings panel is currently open.
 */
export class AgentTriggerController {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : console); }
  constructor({ rpc, appId = "org.appmage.Agent", hotkey = { key: "a", ctrlKey: true, altKey: true } } = {}) {
    this.rpc = rpc;
    this.appId = appId;
    this.hotkey = hotkey;
    this._stopFns = [];
  }

  start() {
    this.registerSource((fire) => this._startHotkeySource(fire));
    // Extension point for future trigger sources, e.g.:
    //   this.registerSource((fire) => this._startWakeWordSource(fire));
  }

  stop() {
    this._stopFns.forEach((stop) => { try { stop(); } catch { /* no-op */ } });
    this._stopFns = [];
  }

  /** Register a new trigger source. `startFn(fire)` must return a stop function. */
  registerSource(startFn) {
    const stop = startFn((...args) => this.fire(...args));
    if (typeof stop === "function") this._stopFns.push(stop);
  }

  /** Called by any trigger source when it wants the Agent app opened/focused. */
  async fire() {
    try {
      await this.rpc("DesktopAppRegistryRpc.launchApp", { id: this.appId });
    } catch (err) {
      this.log.error("Failed to launch/focus the Agent app:", err);
    }
  }

  _startHotkeySource(fire) {
    const handler = (event) => {
      if (fieldOwnsKey(event)) return;
      const { key, ctrlKey = false, altKey = false, shiftKey = false, metaKey = false } = this.hotkey;
      if (
        event.key?.toLowerCase() === key.toLowerCase() &&
        event.ctrlKey === ctrlKey &&
        event.altKey === altKey &&
        event.shiftKey === shiftKey &&
        event.metaKey === metaKey
      ) {
        event.preventDefault();
        fire();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }
}
