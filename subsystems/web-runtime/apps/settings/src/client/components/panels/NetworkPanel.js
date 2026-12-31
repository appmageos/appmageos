import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";

// networkd's own words for a link, as a person reads them; one that isn't known counts as not connected.
const LINK_WORDS = {
  "no-carrier": "Cable unplugged", off: "Turned off",
  carrier: "Connected, but without a network address", degraded: "Connected, but without a network address", "degraded-carrier": "Connected, but without a network address",
};
export default class NetworkPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("NetworkPanel") : (window.Logger ? new window.Logger("NetworkPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "network";
  static label = "Network";
  static icon = "bi bi-diagram-3-fill";
  static position = 120;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    const interfaces = await shell.rpc("SystemRpc.getNetworkInterfaces");
    container.innerHTML = `
      <section class="settings-device-panel" data-testid="network-settings-panel">
        <header class="settings-device-header"><div><h2 data-i18n="Network">${shell.t("Network")}</h2><p data-i18n="Wired connections, VPN and proxy">${shell.t("Wired connections, VPN and proxy")}</p></div></header>
        <div class="settings-list-heading"><strong data-i18n="Wired">${shell.t("Wired")}</strong></div>
        <div class="settings-device-list">
          ${interfaces.filter(item => item.name !== "lo" && !item.name.startsWith("wl")).map(item => `
            <div class="settings-network-row"><i class="bi bi-ethernet"></i><span><strong data-i18n-skip>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.operationalState === "routable" ? `${shell.t("Connected")}${item.address ? ` · ${item.address}` : ""}` : shell.t(LINK_WORDS[item.operationalState] || "Not connected"))}</small></span><button class="settings-btn" data-interface="${escapeHtml(item.name)}" title="${shell.t("Connection details")}"><i class="bi bi-gear"></i></button></div>`).join("") || `<p class="settings-empty" data-i18n="No wired adapter detected">${shell.t("No wired adapter detected")}</p>`}
        </div>
        <div class="settings-device-actions">
          <button class="settings-row-button" disabled title="${shell.t("VPN profile support is not installed")}"><i class="bi bi-shield-lock"></i><span data-i18n="VPN">${this.t("VPN")}</span><small data-i18n="Unavailable">${shell.t("Unavailable")}</small></button>
          <button class="settings-row-button" disabled title="${shell.t("Proxy policy backend is not implemented")}"><i class="bi bi-globe2"></i><span data-i18n="Network Proxy">${shell.t("Network Proxy")}</span><small data-i18n="Unavailable">${shell.t("Unavailable")}</small></button>
        </div>
      </section>`;
  }
  async bindEvents(shell, container) {
    container.querySelectorAll("[data-interface]").forEach(button => button.addEventListener("click", async () => {
      let item = null;
      const read = await attempt(shell, shell.t("The connection details couldn't be read. Try again."), async () => {
        item = (await shell.rpc("SystemRpc.getNetworkInterfaces")).find(entry => entry.name === button.dataset.interface);
        return Boolean(item);
      }, { button });
      if (!read) return;
      await window.AppMageDialog?.alert?.(`${shell.t("Address")}: ${item.address || shell.t("None")}\n${shell.t("Gateway")}: ${item.gateway || shell.t("None")}\nDNS: ${item.dns || shell.t("None")}\n${shell.t("Configuration")}: ${item.dhcp ? shell.t("Automatic (DHCP)") : shell.t("Manual")}`, { title: item.name });
    }));
  }
  async save() { return { success: true }; }
}
