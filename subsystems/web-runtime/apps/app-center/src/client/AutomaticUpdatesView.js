// Automatic updates as Library and an app's details show them (unified-app-center.md §17). The words for each reason the
// service gives (AutomaticUpdates.js) are only here.
const HELD = {
  "offline": "Waiting for an internet connection.",
  "metered": "Waiting: this connection is metered.",
  "battery": "Waiting: the battery is low.",
  "busy": "Waiting for another app change to finish.",
  "live-session": "Apps don't update by themselves while you try AppMageOS."
};
const WAITS = { ...HELD, "in-use": "Updates by itself when the app is closed.", "too-new": "Very new. It updates by itself a day after it came out." };
const ASKS = {
  "permissions": "Needs you: the new version asks for more permissions.",
  "publisher": "Needs you: the new version comes from another address or publisher.",
  "name": "Needs you: the app has a new name at its source.",
  "keeps-data": "Needs you: it keeps data that the version before may not read after the update.",
  "no-way-back": "Needs you: this update can't be undone.",
  "review": "Needs you: look at the changes first.",
  "unknown": "Needs you: it could not be checked whether this update is safe to do alone."
};

export class AutomaticUpdatesView {
  constructor(app) { Object.assign(this, { app, state: null }); }

  async load() {
    try { this.state = await this.app.rpc("AppCenterRpc.getAutomaticUpdates"); }
    catch (error) { this.app.log.warn("Automatic updates could not be read", { error: error?.message }); }
  }

  async set(input) {
    this.state = await this.app.rpc("AppCenterRpc.setAutomaticUpdates", input);
    return this.state;
  }

  enabledFor({ provider, id }) { return Boolean(this.state?.enabled) && !this.leftOut({ provider, id }); }
  leftOut({ provider, id }) { return Boolean(this.state?.off.some(app => app.provider === provider && app.appId === id)); }

  switchHtml(checked, label, attributes, disabled = false) {
    return `<label class="ac-auto-switch"><input type="checkbox" role="switch" ${attributes} ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}><span>${this.app.t(label)}</span></label>`;
  }

  /** The switch for all apps, above the updates in Library. */
  libraryHtml() {
    if (!this.state) return "";
    const held = this.state.enabled && HELD[this.state.waitingFor];
    return `<div class="ac-auto-updates">${this.switchHtml(this.state.enabled, "Update apps automatically", "data-auto-updates")}
      ${held ? `<p role="status">${this.app.t(held)}</p>` : ""}</div>`;
  }

  /** Why this update did not happen by itself. */
  reasonHtml({ provider, id, latestVersion, version, updateAvailable }) {
    const entry = updateAvailable && this.enabledFor({ provider, id }) && this.state.apps.find(app => app.provider === provider && app.appId === id);
    if (!entry || entry.version !== String(latestVersion || version || "")) return "";
    const words = { waiting: WAITS[entry.reason], asks: ASKS[entry.reason] || ASKS.unknown,
      failed: entry.reason === "cancelled" ? "You stopped this update. It is tried again after a day." : "The update did not work. The version before is still there. It is tried again after a day." }[entry.state];
    return words ? `<p class="ac-auto-reason" data-testid="ac-auto-reason">${this.app.t(words)}</p>` : "";
  }

  /** The switch for one app, in its details. It has no effect while the one for all apps is off, and says so. */
  detailsHtml(app) {
    if (!this.state || !app.installed || this.app.isBuiltIn(app)) return "";
    return `<div class="ac-auto-updates">${this.switchHtml(this.enabledFor(app), "Update this app automatically", "data-auto-update-app", !this.state.enabled)}
      ${this.state.enabled ? this.reasonHtml(app) : `<p>${this.app.t("Automatic updates are off for all apps. Turn them on in Library.")}</p>`}</div>`;
  }

  wire(root, app = null) {
    const box = root.querySelector(app ? "[data-auto-update-app]" : "[data-auto-updates]");
    box?.addEventListener("change", async () => {
      box.disabled = true;
      const input = { enabled: box.checked, ...(app ? { provider: app.provider, id: app.id } : {}) };
      if (await this.app.runCommand("appcenter.updates.automatic.set", input) === null) box.checked = !box.checked;
      box.disabled = false;
    });
  }
}
