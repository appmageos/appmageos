// Settings › Wi-Fi. Joining uses the shared flow (WifiJoin.js joinWifi, the same as Quick Settings,
// the installer and the login screen): the password dialog stays open and says "Wrong password
// for <name>." until it works, and a join that takes longer than 30 s is stopped with a plain
// sentence. The page follows NetworkService's state live ("system-controls-changed", type
// "wifi-link"): the row being joined says "Connecting…", the header says what is happening, and a
// connection made from the panel or lost on its own redraws the page without leaving it.
import { joinWifi, readWifi, WIFI_UNREAD_WORDS, wifiLinkState, wifiLinkWords, escapeHtml } from "@appmage/app-sdk/component";
import { attempt } from "./helpers/panelProblems.js";

const signalIcon = signal => signal >= 70 ? "bi-wifi" : signal >= 35 ? "bi-wifi-2" : "bi-wifi-1";
// A burst of link events (connecting, connected, the address) is one redraw.
const LINK_REDRAW_MS = 400;

export default class WifiPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("WifiPanel") : (window.Logger ? new window.Logger("WifiPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  // Without an adapter the resolver's answer is shown instead, with the way to the wired page.
  static requires = ["network.wifiAdapter"];
  static id = "wifi";
  static label = "Wi-Fi";
  static icon = "bi bi-wifi";
  static position = 115;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    const read = await readWifi({ rpc: (method, params) => shell.rpc(method, params) });
    const status = read.status || { available: false, enabled: false };
    this.status = status;
    this.networks = read.networks;
    this.unread = read.unread;
    this.view = "visible";
    container.innerHTML = `
      <section class="settings-device-panel" data-testid="wifi-settings-panel">
        <header class="settings-device-header">
          <div><h2 data-i18n="Wi-Fi">${shell.t("Wi-Fi")}</h2><p data-wifi-summary role="status" aria-live="polite">${escapeHtml(this.summary(status))}</p></div>
          <label class="settings-switch"><input data-testid="wifi-power" type="checkbox" aria-label="${escapeHtml(shell.t("Wi-Fi"))}" ${status.enabled ? "checked" : ""} ${status.available ? "" : "disabled"}><span></span></label>
        </header>
        <div class="settings-device-actions">
          ${status.available ? "" : `<button class="settings-row-button" data-action="wired"><i class="bi bi-ethernet"></i><span data-i18n="Wired connections, VPN and proxy">${shell.t("Wired connections, VPN and proxy")}</span><i class="bi bi-chevron-right"></i></button>`}
          <button class="settings-row-button" data-action="saved"><i class="bi bi-clock-history"></i><span data-i18n="Saved Networks">${shell.t("Saved Networks")}</span><i class="bi bi-chevron-right"></i></button>
          <button class="settings-row-button" data-action="hidden" ${status.available && status.enabled ? "" : "disabled"}><i class="bi bi-plus-circle"></i><span data-i18n="Connect to Hidden Network…">${shell.t("Connect to Hidden Network…")}</span></button>
          <button class="settings-row-button" data-action="hotspot" disabled title="${shell.t("Adapter access-point capability has not been verified")}"><i class="bi bi-broadcast-pin"></i><span data-i18n="Wi-Fi Hotspot">${shell.t("Wi-Fi Hotspot")}</span><small data-i18n="Unavailable">${shell.t("Unavailable")}</small></button>
        </div>
        <div class="settings-list-heading"><strong data-i18n="Visible Networks">${shell.t("Visible Networks")}</strong><button data-action="refresh" title="${shell.t("Scan again")}" aria-label="${shell.t("Scan again")}"><i class="bi bi-arrow-clockwise"></i></button></div>
        <div class="settings-device-list" data-testid="wifi-network-list">${this.rowsHtml(status)}</div>
      </section>`;
    this.watchLink();
  }

  /** The header line: connected network, joining, the join that just failed, or off. */
  summary(status) {
    const t = (key, values) => this.shell.t(key, values);
    const words = wifiLinkWords(wifiLinkState(status), t);
    if (words) return words;
    if (status?.connected) return `${t("Connected to")} ${status.ssid || ""}`.trim();
    if (this.unread) return t(WIFI_UNREAD_WORDS);
    if (!status?.available) return t("No wireless adapter detected");
    return status.enabled ? t("Not connected") : t("Wi-Fi is turned off");
  }

  rowsHtml(status) {
    const t = (key, values) => this.shell.t(key, values);
    const link = wifiLinkState(status);
    if (!this.networks.length && this.unread) return `<p class="settings-empty" role="alert">${t(WIFI_UNREAD_WORDS)}</p>`;
    if (!this.networks.length) return `<p class="settings-empty">${status?.enabled ? t("No networks found") : t("Wi-Fi is turned off")}</p>`;
    return this.networks.map(network => {
      const connected = link.phase === "connected" && network.ssid === status.ssid;
      const connecting = link.phase === "connecting" && network.ssid === link.ssid;
      const failed = link.phase === "failed" && network.ssid === link.ssid;
      const note = connecting ? `<small data-wifi-row-status>${t("Connecting…")}</small>`
        : failed ? `<small class="text-danger" data-wifi-row-status role="alert">${escapeHtml(wifiLinkWords(link, t))}</small>`
        : connected ? `<small data-i18n="Connected">${t("Connected")}</small>` : "";
      return `
            <button class="settings-network-row ${connected ? "connected" : ""} ${connecting ? "connecting" : ""}" data-ssid="${escapeHtml(network.ssid)}" ${connecting ? 'aria-busy="true"' : ""}>
              <i class="bi ${connecting ? "bi-wifi os-wifi-connecting" : signalIcon(network.signal)}"></i>
              <span><strong>${escapeHtml(network.ssid)}</strong>${note}</span>
              ${network.secured ? `<i class="bi bi-lock-fill" title="${escapeHtml(t("Secured"))}"></i>` : ""}
              ${connected ? '<i class="bi bi-check-lg"></i>' : ""}
            </button>`;
    }).join("");
  }

  /** Follows NetworkService's link events while this page is open (destroy() stops it). */
  watchLink() {
    const socket = this.shell?.appClient?.socket || this.shell?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (!socket?.on || this._onLink) return;
    this._socket = socket;
    this._onLink = (event) => {
      if (event?.type !== "wifi-link" && event?.type !== "wifi") return;
      clearTimeout(this._linkTimer);
      this._linkTimer = setTimeout(() => this.refreshLink().catch(error => this.log.warn?.("Wi-Fi page refresh failed", { error: error?.message })), LINK_REDRAW_MS);
    };
    socket.on("system-controls-changed", this._onLink);
  }

  /** Redraws the header and the rows from the current state, without a new scan. */
  async refreshLink() {
    if (!this.container || !this.shell) return;
    // The visible list stays as scanned (Scan again redraws it); which row is connected or being
    // joined comes from the state.
    const read = await readWifi({ rpc: (method, params) => this.shell.rpc(method, params), scan: false, previous: { status: this.status, networks: this.networks } });
    this.status = read.status || this.status;
    // A list whose scan failed stays marked until the next scan; anything else follows this read.
    this.unread = read.unread || Boolean(this.unread && this.status?.enabled);
    const summary = this.container.querySelector("[data-wifi-summary]");
    if (summary) summary.textContent = this.summary(this.status);
    const power = this.container.querySelector('[data-testid="wifi-power"]');
    if (power && document.activeElement !== power) power.checked = Boolean(this.status?.enabled);
    if (this.view !== "visible") return;
    const list = this.container.querySelector('[data-testid="wifi-network-list"]');
    if (!list) return;
    list.innerHTML = this.rowsHtml(this.status);
    this.bindRows(this.shell, this.container);
  }

  destroy() {
    if (this._onLink) this._socket?.off?.("system-controls-changed", this._onLink);
    clearTimeout(this._linkTimer);
    this._onLink = null;
    this.container = null;
  }

  async rerender(shell, container) {
    this.destroy();
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  join(shell, network, { hidden = false } = {}) {
    return joinWifi({
      rpc: (method, params) => shell.rpc(method, params),
      prompt: (message, options) => shell.promptDialog(message, options),
      t: (key, values) => shell.t(key, values),
      network, hidden,
    });
  }

  bindRows(shell, container) {
    container.querySelectorAll("[data-ssid]").forEach(row => row.addEventListener("click", async () => {
      const network = this.networks.find(item => item.ssid === row.dataset.ssid);
      if (!network || row.disabled) return;
      row.disabled = true;
      try {
        if (row.classList.contains("connected")) await shell.rpc("SystemRpc.disconnectWifi");
        // The outcome (connected, wrong password, too slow) is drawn from NetworkService's state.
        else await this.join(shell, network);
      } catch (error) {
        this.log.warn?.("Wi-Fi action failed", { code: error?.code });
        await shell.alertDialog(shell.t("Couldn't change the Wi-Fi connection. Try again."), { title: shell.t("Wi-Fi didn't change"), severity: "error", icon: "error", labels: { primary: shell.t("Close") } });
      } finally {
        row.disabled = false;
        await this.refreshLink();
      }
    }));
  }

  async bindEvents(shell, container) {
    const power = container.querySelector('[data-testid="wifi-power"]');
    power?.addEventListener("change", async event => {
      const enabled = event.target.checked;
      await attempt(shell, shell.t(enabled ? "Wi-Fi was not turned on. Try again." : "Wi-Fi was not turned off. Try again."), () => shell.rpc("SystemRpc.setWifiPower", { enabled }), { button: power });
      await this.rerender(shell, container);
    });
    if (power) shell.registerAgentControl(power, {
      id: "wifi.enabled", role: "switch", accessibleName: "Wi-Fi enabled", view: "wifi",
      valueSchema: { type: "boolean" }, operation: "set", stateReader: () => ({ value: Boolean(power.checked), enabled: !power.disabled }),
      run: async value => { await shell.rpc("SystemRpc.setWifiPower", { enabled: Boolean(value) }); await this.rerender(shell, container); },
      verifier: async value => ({ passed: Boolean((await shell.rpc("SystemRpc.getWifiStatus")).enabled) === Boolean(value), expected: Boolean(value) })
    });
    container.querySelector('[data-action="refresh"]')?.addEventListener("click", (event) => {
      const list = container.querySelector('[data-testid="wifi-network-list"]');
      event.currentTarget.disabled = true;
      if (list) list.innerHTML = `<p class="settings-empty" role="status">${shell.t("Searching…")}</p>`;
      return this.rerender(shell, container);
    });
    container.querySelector('[data-action="saved"]')?.addEventListener("click", () => this.showSaved(shell, container));
    // No Wi-Fi adapter ("Open Wi-Fi settings" from an offline notice lands here): the wired page.
    container.querySelector('[data-action="wired"]')?.addEventListener("click", () => shell.openPanel?.("network"));
    container.querySelector('[data-action="hidden"]')?.addEventListener("click", async () => {
      const ssid = String(await shell.promptDialog(shell.t("Enter the name of the hidden network."), { title: shell.t("Join hidden network"), placeholder: shell.t("Network name"), labels: { primary: shell.t("Next"), secondary: shell.t("Cancel") } }) || "").trim();
      if (!ssid) return;
      // A hidden network is not in the scan list: NetworkService joins it with ConnectHiddenNetwork
      // (or as a listed network when its name turns out to be visible).
      await this.join(shell, { ssid }, { hidden: true });
      await this.refreshLink();
    });
    this.bindRows(shell, container);
  }

  /** Saved networks: automatic connection on or off, and Forget (asked first). */
  async showSaved(shell, container) {
    let known = [];
    if (!await attempt(shell, shell.t("The saved networks couldn't be read. Try again."), async () => { known = await shell.rpc("SystemRpc.getKnownWifiNetworks"); })) return;
    const list = container.querySelector(".settings-device-list");
    if (!list) return;
    this.view = "saved";
    container.querySelector(".settings-list-heading strong").textContent = shell.t("Saved Networks");
    list.innerHTML = known.length ? known.map(network => `<div class="settings-network-row"><i class="bi bi-wifi"></i><span><strong>${escapeHtml(network.ssid)}</strong><small>${network.autoConnect ? shell.t("Connect automatically") : shell.t("Manual connection")}${network.hidden ? ` · ${shell.t("Hidden")}` : ""}</small></span><label class="settings-switch"><input data-auto-ssid="${escapeHtml(network.ssid)}" type="checkbox" aria-label="${escapeHtml(shell.t("Connect automatically"))}" ${network.autoConnect ? "checked" : ""}><span></span></label><button class="settings-btn" data-forget-ssid="${escapeHtml(network.ssid)}">${shell.t("Forget")}</button></div>`).join("") : `<p class="settings-empty">${shell.t("No saved networks")}</p>`;
    list.querySelectorAll("[data-auto-ssid]").forEach(toggle => toggle.addEventListener("change", async () => {
      try {
        await shell.rpc("SystemRpc.setWifiAutoConnect", { ssid: toggle.dataset.autoSsid, enabled: toggle.checked });
        const note = toggle.closest(".settings-network-row")?.querySelector("small");
        if (note) note.textContent = toggle.checked ? shell.t("Connect automatically") : shell.t("Manual connection");
      } catch (error) {
        toggle.checked = !toggle.checked;
        this.log.warn?.("Wi-Fi automatic connection not changed", { code: error?.code });
        await shell.alertDialog(shell.t("Couldn't change the Wi-Fi connection. Try again."), { title: shell.t("Wi-Fi didn't change"), severity: "error", icon: "error", labels: { primary: shell.t("Close") } });
      }
    }));
    list.querySelectorAll("[data-forget-ssid]").forEach(button => button.addEventListener("click", async () => {
      const ssid = button.dataset.forgetSsid;
      const sure = await shell.confirmDialog(shell.t("This computer stops joining {ssid}. You'll need its password to join again.", { ssid }), { title: shell.t("Forget {ssid}?", { ssid }), labels: { primary: shell.t("Forget"), secondary: shell.t("Cancel") } });
      if (!sure) return;
      try {
        await shell.rpc("SystemRpc.forgetWifiNetwork", { ssid });
        button.closest(".settings-network-row")?.remove();
        if (!list.querySelector(".settings-network-row")) list.innerHTML = `<p class="settings-empty">${shell.t("No saved networks")}</p>`;
      } catch (error) {
        this.log.warn?.("Wi-Fi network not forgotten", { code: error?.code });
        await shell.alertDialog(shell.t("Couldn't forget {ssid}. Try again.", { ssid }), { title: shell.t("Network not forgotten"), severity: "error", icon: "error", labels: { primary: shell.t("Close") } });
      }
    }));
  }

  async save() { return { success: true }; }
}
