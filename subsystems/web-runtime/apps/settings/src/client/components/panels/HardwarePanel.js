import { escapeHtml } from "@appmage/app-sdk";
export default class HardwarePanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("HardwarePanel") : (window.Logger ? new window.Logger("HardwarePanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "hardware";
  static label = "Hardware & Drivers";
  static icon = "bi bi-motherboard";
  static position = 135;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    const h = await shell.rpc("SystemRpc.getHardwareInventory").catch(() => ({
      hostname: "localhost",
      kernel: "6.x",
      architecture: "x86_64",
      renderer: "Unavailable",
      drm: [],
      pci: [],
      usb: []
    }));

    const groups = [
      [shell.t("Graphics & Display Adapters"), (h.drm || []).map(d => ({ title: `${d.card} · ${d.driver || shell.t("no driver")}`, detail: d.id, icon: "display" }))],
      [shell.t("PCI Devices & Controllers"), (h.pci || []).map(d => ({ title: d.name, detail: `${d.bus} · ${d.id || "ID"} · ${d.driver || shell.t("no bound driver")}`, icon: "cpu" }))],
      [shell.t("USB Peripherals & Busses"), (h.usb || []).map(d => ({ title: d.description, detail: "USB", icon: "usb-symbol" }))]
    ];

    container.innerHTML = `
      <section class="settings-device-panel" data-testid="hardware-settings-panel">
        <header class="settings-device-header">
          <div>
            <h2 data-i18n="Hardware & Drivers">${shell.t("Hardware & Drivers")}</h2>
            <p>${shell.escapeHtml(h.hostname)} · Linux ${shell.escapeHtml(h.kernel)} · ${shell.escapeHtml(h.architecture)}</p>
          </div>
          <button class="settings-btn" data-refresh-hardware data-i18n="Refresh"><i class="bi bi-arrow-clockwise"></i> ${shell.t("Refresh")}</button>
        </header>

        <div class="settings-group glass">
          <h3 class="group-title" data-i18n="Active 3D Acceleration">${shell.t("Active 3D Acceleration")}</h3>
          <div class="settings-row">
            <span data-i18n="Active Graphics Renderer">${shell.t("Active Graphics Renderer")}</span>
            <span style="font-weight: 600;">${shell.escapeHtml(h.renderer)}</span>
          </div>
        </div>

        ${groups.map(([name, items]) => `
          <div class="settings-group glass" style="margin-top: 16px;">
            <h3 class="group-title">${escapeHtml(name)}</h3>
            <div class="settings-device-list" style="margin-top: 8px;">
              ${items.map(item => `
                <div class="settings-network-row">
                  <i class="bi bi-${escapeHtml(item.icon || "cpu")}" style="font-size: var(--os-text-lg);"></i>
                  <span>
                    <strong>${shell.escapeHtml(item.title)}</strong>
                    <small>${shell.escapeHtml(item.detail)}</small>
                  </span>
                </div>
              `).join("") || `<p class="settings-empty" data-i18n="None detected">${shell.t("None detected")}</p>`}
            </div>
          </div>
        `).join("")}
      </section>
    `;
  }

  async bindEvents(shell, container) {
    container.querySelector("[data-refresh-hardware]")?.addEventListener("click", () => {
      this.render(shell, container).then(() => this.bindEvents(shell, container));
    });
  }

  async save() {
    return { success: true };
  }
}
