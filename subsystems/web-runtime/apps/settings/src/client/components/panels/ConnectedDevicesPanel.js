/**
 * Settings › Connected devices. The MageLink devices (phones, tablets, other
 * computers) this computer trusts for the person signed in here, from DeviceTrustRpc: each one was
 * allowed once, on this screen, by a person (or by the "my logins" policy). Rename one, remove one
 * (refused here at once, its live sessions close, and it is signed out at the portal), and choose
 * what happens when a new device connects. No key is ever shown.
 *
 * The policy and Remove are the person's own (data-human-only): the Assistant does not press them.
 */
const PLATFORM = {
  android: { icon: "bi-phone", label: "Android" },
  ios: { icon: "bi-phone", label: "iPhone or iPad" },
  windows: { icon: "bi-laptop", label: "Windows" },
  macos: { icon: "bi-laptop", label: "macOS" },
  linux: { icon: "bi-laptop", label: "Linux" },
  appmageos: { icon: "bi-pc-display", label: "AppMageOS" },
  web: { icon: "bi-globe2", label: "Web browser" },
};
const HARDWARE_KEYS = new Set(["secure-enclave", "strongbox", "keystore", "tpm"]);

/** Trusted devices first (connected now, then most recently used), removed ones apart. */
export function sortDevices(devices = []) {
  const seen = (d) => new Date(d.lastSeenAt || d.addedAt || 0).getTime() || 0;
  const active = devices.filter((d) => d.state !== "revoked" && !d.revokedAt)
    .sort((a, b) => Number(b.live > 0) - Number(a.live > 0) || seen(b) - seen(a));
  // A revocation for a device this computer never trusted (decidedBy "portal") is kept only so it
  // is refused if it ever shows up; it is not one of "your" devices here.
  const removed = devices.filter((d) => (d.state === "revoked" || d.revokedAt) && d.decidedBy !== "portal")
    .sort((a, b) => (new Date(b.revokedAt || 0).getTime() || 0) - (new Date(a.revokedAt || 0).getTime() || 0));
  return { active, removed };
}

export default class ConnectedDevicesPanel {
  get log() {
    if (this.shell?.log) return this.shell.log;
    const Logger = typeof window !== "undefined" ? (window.appClient?.Logger || window.Logger) : null;
    return this._log || (this._log = Logger ? new Logger("ConnectedDevicesPanel") : { warn() {}, info() {}, debug() {} });
  }

  static id = "connected-devices";
  static label = "Connected devices";
  static icon = "bi bi-phone-flip";
  static position = 195;
  static adminOnly = false;
  static immediate = true;
  static keywords = ["magelink", "phone", "trusted devices", "paired devices", "remote devices"];

  constructor() {
    this.state = null;
    this.error = "";
    this.shell = null;
    this.container = null;
    this._onChanged = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    const w = typeof window !== "undefined" ? window : {};
    if (w.desktopApp?.translationManager?.t) return w.desktopApp.translationManager.t(key, replacements);
    if (w.translationManager?.t) return w.translationManager.t(key, replacements);
    return key;
  }

  esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[c]);
  }

  when(iso) {
    if (!iso) return this.t("Never");
    try { return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); } catch { return String(iso); }
  }

  async call(method, params = {}) {
    const result = await this.shell.rpc(`DeviceTrustRpc.${method}`, params);
    if (result && result.ok === false) throw new Error(result.error || this.t("That did not work."));
    return result;
  }

  async load() {
    try {
      this.state = await this.call("list");
      this.error = "";
    } catch (err) {
      this.log.warn("Connected devices could not be read:", err?.message || err);
      this.error = err?.message || String(err);
    }
  }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    await this.load();
    this.paint();
    // A device allowed, removed or connected elsewhere (the consent dialog, the portal, MageLink).
    const socket = shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (socket?.on && !this._onChanged) {
      this._socket = socket;
      this._onChanged = () => { this.load().then(() => this.paint()).catch(() => {}); };
      socket.on("devices-trust-changed", this._onChanged);
    }
  }

  destroy() {
    if (this._onChanged) this._socket?.off?.("devices-trust-changed", this._onChanged);
    this._onChanged = null;
  }

  row(d) {
    const p = PLATFORM[d.platform] || PLATFORM.web;
    const removed = d.state === "revoked" || Boolean(d.revokedAt);
    const key = HARDWARE_KEYS.has(d.keyStrength) ? this.t("Hardware key") : d.keyStrength === "web" ? this.t("Browser key") : this.t("Software key");
    const allowedBy = d.decidedBy === "policy" ? this.t("Allowed by your policy") : this.t("Allowed by you");
    const meta = [this.t(p.label), key, removed ? this.t("Removed {when}", { when: this.esc(this.when(d.revokedAt)) }) : this.t("Last used {when}", { when: this.esc(this.when(d.lastSeenAt || d.addedAt)) })];
    return `
      <li class="cd-device${removed ? " removed" : ""}" data-device="${this.esc(d.deviceId)}">
        <span class="cd-icon"><i class="bi ${p.icon}" aria-hidden="true"></i></span>
        <div class="cd-text">
          <div class="cd-title">
            <span class="cd-name">${this.esc(d.name || this.t("Device"))}</span>
            ${d.live > 0 ? `<span class="cd-pill live"><span class="cd-dot" aria-hidden="true"></span>${this.t("Connected now")}</span>` : ""}
            ${removed ? `<span class="cd-pill">${this.t("Removed")}</span>` : ""}
          </div>
          <div class="cd-meta">${meta.join(" · ")}</div>
          <div class="cd-meta">${this.esc(d.ownerEmail || "")}${d.ownerEmail ? " · " : ""}${removed ? "" : `${allowedBy} · `}${this.t("Added {when}", { when: this.esc(this.when(d.addedAt)) })}</div>
        </div>
        ${removed ? "" : `
        <div class="cd-actions">
          <button type="button" class="settings-btn cd-btn" data-act="rename" data-id="${this.esc(d.deviceId)}" aria-label="${this.esc(this.t("Rename {name}", { name: d.name || "" }))}"><i class="bi bi-pencil" aria-hidden="true"></i><span>${this.t("Rename")}</span></button>
          <button type="button" class="settings-btn cd-btn danger" data-act="remove" data-human-only data-id="${this.esc(d.deviceId)}" aria-label="${this.esc(this.t("Remove {name}", { name: d.name || "" }))}"><i class="bi bi-trash3" aria-hidden="true"></i><span>${this.t("Remove")}</span></button>
        </div>`}
      </li>`;
  }

  paint() {
    if (!this.container) return;
    const s = this.state || { policy: "ask", devices: [] };
    const { active, removed } = sortDevices(Array.isArray(s.devices) ? s.devices : []);
    const policy = s.policy === "my-logins" ? "my-logins" : "ask";
    const list = this.error && !this.state
      ? `<div class="cd-empty" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i><p>${this.t("Connected devices could not be read.")}</p><p class="settings-help">${this.esc(this.error)}</p><button type="button" class="settings-btn" data-act="retry">${this.t("Try again")}</button></div>`
      : active.length
        ? `<ul class="cd-list" aria-label="${this.t("Trusted devices")}">${active.map((d) => this.row(d)).join("")}</ul>`
        : `<div class="cd-empty"><i class="bi bi-phone" aria-hidden="true"></i><p>${this.t("No devices yet")}</p><p class="settings-help">${this.t("When you connect from MageLink on your phone, this computer asks you once, here on its screen.")}</p></div>`;
    this.container.innerHTML = `
      <style>
        .cd-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
        .cd-device { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: var(--os-radius-md, 10px);
          border: 1px solid var(--os-border-color, var(--bs-border-color)); background: var(--os-surface-2, transparent);
          transition: background var(--os-transition-fast, 120ms ease), border-color var(--os-transition-fast, 120ms ease); }
        .cd-device:hover { border-color: var(--os-accent, var(--bs-primary)); background: color-mix(in srgb, var(--os-accent, var(--bs-primary)), transparent 94%); }
        .cd-device.removed { opacity: 0.65; }
        .cd-icon { flex: 0 0 auto; width: 38px; height: 38px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
          background: color-mix(in srgb, var(--os-accent, var(--bs-primary)), transparent 86%); color: var(--os-accent, var(--bs-primary)); font-size: calc(var(--os-text-base) * 1.15); }
        .cd-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .cd-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-weight: 600; }
        .cd-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
        .cd-meta { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); overflow-wrap: anywhere; }
        .cd-pill { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; font-size: var(--os-text-xs);
          background: color-mix(in srgb, var(--os-text-secondary, #888), transparent 85%); color: var(--os-text-secondary, var(--bs-secondary-color)); }
        .cd-pill.live { background: color-mix(in srgb, var(--os-success, #10b981), transparent 85%); color: var(--os-success, #10b981); }
        .cd-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
        .cd-actions { display: flex; gap: 6px; flex: 0 0 auto; }
        .cd-btn { height: var(--os-button-height); display: inline-flex; align-items: center; gap: 6px; font-size: var(--os-button-size); }
        .cd-btn:active { transform: scale(0.97); }
        .cd-btn.danger:hover { color: var(--os-danger, var(--bs-danger)); border-color: var(--os-danger, var(--bs-danger)); }
        .cd-empty { text-align: center; padding: 18px 8px; color: var(--os-text-secondary, var(--bs-secondary-color)); }
        .cd-empty > .bi { font-size: calc(var(--os-text-base) * 2); color: var(--os-accent, var(--bs-primary)); }
        .cd-empty p { margin: 6px 0 0; }
        .cd-policy { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
        .cd-option { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: var(--os-radius-md, 10px); cursor: pointer;
          border: 1px solid var(--os-border-color, var(--bs-border-color)); transition: border-color var(--os-transition-fast, 120ms ease), background var(--os-transition-fast, 120ms ease); }
        .cd-option:hover { border-color: var(--os-accent, var(--bs-primary)); }
        .cd-option:has(input:checked) { border-color: var(--os-accent, var(--bs-primary)); background: color-mix(in srgb, var(--os-accent, var(--bs-primary)), transparent 92%); }
        .cd-option input { margin-top: 3px; }
        .cd-option strong { display: block; font-size: var(--os-text-sm); }
        .cd-option span { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
        .cd-removed > summary { cursor: pointer; font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 12px 0 6px; }
        .cd-removed > summary:hover { color: var(--os-accent, var(--bs-primary)); }
        @media (max-width: 560px) {
          .cd-device { flex-wrap: wrap; }
          .cd-actions { flex-basis: 100%; padding-inline-start: 50px; }
          .cd-btn span { display: none; }
        }
      </style>
      <div class="settings-device-panel connected-devices-panel" data-testid="connected-devices">
        <div class="settings-group glass">
          <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 6px;">
            <i class="bi bi-phone-flip" aria-hidden="true" style="font-size: calc(var(--os-text-base) * 1.429); color: var(--os-accent, var(--bs-primary));"></i>
            <h3 class="group-title">${this.t("Connected devices")}</h3>
          </div>
          <p class="settings-help">${this.t("Phones, tablets and other computers you allowed to reach this computer through MageLink. Removing one refuses it here at once, closes its live sessions and signs it out of your AppMage Account.")}</p>
          ${list}
          ${removed.length ? `<details class="cd-removed"><summary>${this.t("Removed devices ({count})", { count: removed.length })}</summary><ul class="cd-list">${removed.map((d) => this.row(d)).join("")}</ul></details>` : ""}
        </div>
        <div class="settings-group glass" data-testid="connected-devices-policy">
          <h3 class="group-title">${this.t("When a new device connects")}</h3>
          <div class="cd-policy" role="radiogroup" aria-label="${this.t("When a new device connects")}">
            <label class="cd-option" data-human-only>
              <input type="radio" name="cd-policy" value="ask" ${policy === "ask" ? "checked" : ""}>
              <div><strong>${this.t("Ask me on this screen")}</strong><span>${this.t("Each new device is allowed only when you say so here. Recommended.")}</span></div>
            </label>
            <label class="cd-option" data-human-only>
              <input type="radio" name="cd-policy" value="my-logins" ${policy === "my-logins" ? "checked" : ""}>
              <div><strong>${this.t("Allow my own devices")}</strong><span>${this.t("Devices signed in with an AppMage login that is also signed in here connect without asking. Others are still asked about.")}</span></div>
            </label>
          </div>
        </div>
      </div>`;
    this.container.querySelectorAll("[data-act]").forEach((el) => el.addEventListener("click", () => this.act(el.dataset.act, el)));
    this.container.querySelectorAll('input[name="cd-policy"]').forEach((el) => el.addEventListener("change", () => this.setPolicy(el)));
  }

  device(id) {
    return (this.state?.devices || []).find((d) => d.deviceId === id) || null;
  }

  async act(action, el) {
    if (action === "retry") { await this.load(); this.paint(); return; }
    const d = this.device(el.dataset.id);
    if (!d) return;
    try {
      if (action === "rename") {
        const name = await this.shell.promptDialog?.(this.t("New name for this device"), { title: this.t("Rename device"), defaultValue: d.name || "" });
        const clean = typeof name === "string" ? name.trim() : "";
        if (!clean || clean === d.name) return;
        await this.shell.runPanelOperation({ button: el, loadingText: "Renaming…", successText: "Renamed.", errorPrefix: "Rename failed" }, () => this.call("rename", { deviceId: d.deviceId, name: clean.slice(0, 64) }));
      } else if (action === "remove") {
        const message = this.t("Remove {name}? It is refused on this computer at once, its live sessions close, and it is signed out of your AppMage Account. To connect again it must sign in and be allowed again.", { name: d.name || this.t("this device") });
        const ok = await this.shell.destructiveDialog?.(message, { title: this.t("Remove device"), labels: { primary: this.t("Remove"), secondary: this.t("Cancel") } });
        if (!ok) return;
        const result = await this.shell.runPanelOperation({ button: el, loadingText: "Removing…", errorPrefix: "Remove failed" }, () => this.call("revoke", { deviceId: d.deviceId }));
        this.shell.showStatus?.(result?.portal === "not-reached"
          ? this.t("Removed here. The portal could not be reached; it is signed out there when this computer is back online.")
          : this.t("{name} was removed.", { name: d.name || "" }), "success");
      } else return;
    } catch (err) {
      this.log.warn(`Device ${action} failed:`, err?.message || err);
      return;
    }
    await this.load();
    this.paint();
  }

  async setPolicy(input) {
    const policy = input.value;
    const previous = this.state?.policy || "ask";
    if (policy === previous) return;
    if (policy === "my-logins") {
      const ok = await this.shell.confirmDialog?.(this.t("Allow devices of AppMage logins signed in here to connect without asking? Anyone with such a device can reach this computer as you."), { title: this.t("Allow my own devices"), labels: { primary: this.t("Allow"), secondary: this.t("Cancel") } });
      if (!ok) { this.paint(); return; }
    }
    try {
      await this.shell.runPanelOperation({ button: input, loadingText: "Saving...", successText: "Saved.", errorPrefix: "Save failed" }, () => this.call("setPolicy", { policy }));
    } catch (err) {
      this.log.warn("Device policy not saved:", err?.message || err);
    }
    await this.load();
    this.paint();
  }

  async save() {
    return { success: true };
  }
}
