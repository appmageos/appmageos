
// While this panel is open and Bluetooth is on, it scans and refreshes the
// list on its own: devices appear as BlueZ finds them, without the user
// having to find a refresh button. Scanning stops when the panel goes away,
// or after SCAN_DURATION_MS to save power (the refresh button restarts it).
import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";
const REFRESH_MS = 2000;
const SCAN_DURATION_MS = 120000;

export default class BluetoothPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("BluetoothPanel") : (window.Logger ? new window.Logger("BluetoothPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "bluetooth";
  static label = "Bluetooth";
  static icon = "bi bi-bluetooth";
  static position = 130;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.busy = new Map();   // address -> "pairing" | "connecting" | "disconnecting"
    this.errors = new Map(); // address -> message
    this.scanUntil = 0;
    this.refreshTimer = null;
  }

  isMounted(container) {
    return Boolean(container?.isConnected && container.querySelector('[data-testid="bluetooth-settings-panel"]'));
  }

  async render(shell, container) {
    this.shell = shell;
    // Not caught: a state that can't be read is the shell's page with Try again, not "no adapter" or "turned off".
    const [status, devices] = await Promise.all([shell.rpc("SystemRpc.getBluetoothStatus"), shell.rpc("SystemRpc.getBluetoothDevices")]);
    if (status.error) throw Object.assign(new Error("Bluetooth state unread"), { code: "BLUETOOTH_UNREAD" });
    this.status = status; this.devices = devices;
    container.innerHTML = this.markup(status, devices);
    if (status.enabled && !this.refreshTimer) await this.startScan(shell, container);
  }

  markup(status, devices) {
    const scanning = status.enabled && Date.now() < this.scanUntil;
    const subtitle = !status.available ? this.t("No Bluetooth adapter detected")
      : status.enabled ? this.t("Put a device in pairing mode to find it here.") : this.t("Bluetooth is turned off");
    const empty = !status.enabled ? this.t("Turn on Bluetooth to find devices")
      : this.scanFailed ? this.t("The search for devices didn't start. Search again.")
      : scanning ? this.t("Searching for devices…") : this.t("No devices found. Make sure the device is in pairing mode, then search again.");
    return `
      <section class="settings-device-panel" data-testid="bluetooth-settings-panel">
        <header class="settings-device-header"><div><h2 data-i18n="Bluetooth">${this.t("Bluetooth")}</h2><p>${subtitle}</p></div>
          <label class="settings-switch"><input data-testid="bluetooth-power" type="checkbox" ${status.enabled ? "checked" : ""} ${status.available ? "" : "disabled"}><span></span></label>
        </header>
        ${status.pairingCode ? `<p class="settings-notice" data-testid="bluetooth-pairing-code">${this.t("Type {code} on the keyboard, then press Enter.", { code: escapeHtml(status.pairingCode) })}</p>` : ""}
        <div class="settings-list-heading"><strong>${this.t("Devices")}</strong>${scanning ? `<small data-testid="bluetooth-scanning">${this.t("Searching…")}</small>` : ""}<button data-action="scan" title="${this.t("Search again")}" ${status.enabled ? "" : "disabled"}><i class="bi bi-arrow-clockwise"></i></button></div>
        <div class="settings-device-list">
          ${status.enabled && devices.length ? devices.map(device => this.deviceRow(device)).join("") : `<p class="settings-empty">${empty}</p>`}
        </div>
      </section>`;
  }

  deviceRow(device) {
    const busy = this.busy.get(device.address);
    const error = this.errors.get(device.address);
    const action = device.connected ? "disconnect" : device.paired ? "connect" : "pair";
    const label = busy === "pairing" ? this.t("Pairing…") : busy === "connecting" ? this.t("Connecting…") : busy === "disconnecting" ? this.t("Disconnecting…")
      : action === "disconnect" ? this.t("Disconnect") : action === "connect" ? this.t("Connect") : this.t("Pair");
    const state = error ? escapeHtml(error) : device.connected ? this.t("Connected") : device.paired ? this.t("Paired") : this.t("Available");
    return `<div class="settings-network-row" data-testid="bluetooth-device"><i class="bi bi-bluetooth"></i><span><strong data-i18n-skip>${escapeHtml(device.name)}</strong><small class="${error ? "text-danger" : ""}">${state}</small></span><button class="settings-btn" data-address="${escapeHtml(device.address)}" data-bt-action="${action}" ${busy ? "disabled" : ""}>${label}</button>${device.paired ? `<button class="settings-btn" data-bt-forget="${escapeHtml(device.address)}" ${busy ? "disabled" : ""}>${this.t("Forget")}</button>` : ""}</div>`;
  }

  async startScan(shell, container) {
    this.scanUntil = Date.now() + SCAN_DURATION_MS;
    this.scanFailed = false;
    await shell.rpc("SystemRpc.startBluetoothDiscovery").catch(error => {
      this.scanFailed = true; this.scanUntil = 0;
      this.log.warn?.("Bluetooth discovery failed to start:", error?.message);
    });
    this.scheduleRefresh(shell, container);
  }

  scheduleRefresh(shell, container) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(async () => {
      this.refreshTimer = null;
      if (!this.isMounted(container)) {
        // The user left the panel: stop scanning, which costs power and radio time.
        this.scanUntil = 0;
        await shell.rpc("SystemRpc.stopBluetoothDiscovery").catch(() => {});
        return;
      }
      if (Date.now() >= this.scanUntil && this.busy.size === 0) {
        await shell.rpc("SystemRpc.stopBluetoothDiscovery").catch(() => {});
        await this.refresh(shell, container);
        return;
      }
      await this.refresh(shell, container);
      this.scheduleRefresh(shell, container);
    }, REFRESH_MS);
  }

  async refresh(shell, container) {
    const [status, devices] = await Promise.all([
      shell.rpc("SystemRpc.getBluetoothStatus").catch(() => this.status || { available: false, enabled: false }),
      shell.rpc("SystemRpc.getBluetoothDevices").catch(() => this.devices || [])
    ]);
    if (!this.isMounted(container)) return;
    this.status = status; this.devices = devices;
    container.innerHTML = this.markup(status, devices);
    this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    container.querySelector('[data-testid="bluetooth-power"]')?.addEventListener("change", async event => {
      try {
        await shell.rpc("SystemRpc.setBluetoothPower", { enabled: event.target.checked });
      } catch (error) {
        this.log.warn?.("Bluetooth power change failed:", error?.message);
        shell.showStatus?.(this.t("Bluetooth was not changed. Try again."), "error");
      }
      clearTimeout(this.refreshTimer); this.refreshTimer = null;
      await this.refresh(shell, container);
      if (this.status?.enabled) { await this.startScan(shell, container); await this.refresh(shell, container); }
    });
    container.querySelector('[data-action="scan"]')?.addEventListener("click", async () => {
      await this.startScan(shell, container);
      await this.refresh(shell, container);
    });
    container.querySelectorAll("[data-bt-forget]").forEach(button => button.addEventListener("click", () => this.forget(shell, container, button.dataset.btForget)));
    container.querySelectorAll("[data-bt-action]").forEach(button => button.addEventListener("click", () => this.runAction(shell, container, button.dataset.btAction, button.dataset.address)));
  }

  /** Forget a paired device: a pairing that broke can only be made again after this. */
  async forget(shell, container, address) {
    const device = (this.devices || []).find((item) => item.address === address);
    if (!device || this.busy.has(address)) return;
    const name = device.name || address;
    const sure = await shell.confirmDialog(shell.t("You'll have to pair it again to use it with this computer."), { title: shell.t("Forget {name}?", { name }), labels: { primary: shell.t("Forget"), secondary: shell.t("Cancel") } });
    if (!sure) return;
    this.errors.delete(address);
    await attempt(shell, shell.t("{name} was not forgotten. Try again.", { name }), () => shell.rpc("SystemRpc.removeBluetoothDevice", { address }));
    await this.refresh(shell, container);
  }

  async runAction(shell, container, action, address) {
    const method = { pair: "SystemRpc.pairBluetoothDevice", connect: "SystemRpc.connectBluetoothDevice", disconnect: "SystemRpc.disconnectBluetoothDevice" }[action];
    if (!method || this.busy.has(address)) return;
    this.busy.set(address, { pair: "pairing", connect: "connecting", disconnect: "disconnecting" }[action]);
    this.errors.delete(address);
    await this.refresh(shell, container);
    if (!this.refreshTimer) this.scheduleRefresh(shell, container);
    try {
      await shell.rpc(method, { address });
    } catch (error) {
      this.errors.set(address, action === "pair" ? this.t("Pairing failed. Put the device in pairing mode and try again.") : this.t(action === "connect" ? "Couldn't connect" : "Couldn't disconnect"));
    } finally {
      this.busy.delete(address);
      await this.refresh(shell, container);
    }
  }

  async save() { return { success: true }; }
}
