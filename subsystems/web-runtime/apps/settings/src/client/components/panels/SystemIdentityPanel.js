export default class SystemIdentityPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("SystemIdentityPanel") : (window.Logger ? new window.Logger("SystemIdentityPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "system-identity";
  static label = "Device Name";
  static icon = "bi bi-pc-display";
  static position = 136;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    const h = await shell.rpc("SystemRpc.getHardwareInventory").catch(() => ({ hostname: "localhost" }));

    container.innerHTML = `
      <section class="settings-device-panel" data-testid="device-name-settings-panel">
        <header class="settings-device-header">
          <div>
            <h2 data-i18n="Device Name">${shell.t("Device Name")}</h2>
            <p data-i18n="Used on the local network and by remote management.">${shell.t("Used on the local network and by remote management.")}</p>
          </div>
        </header>

        <div class="settings-group glass">
          <h3 class="group-title" data-i18n="System Hostname">${shell.t("System Hostname")}</h3>
          <div style="display: flex; flex-direction: column; gap: 12px;">
            <label class="settings-field">
              <span class="settings-field-label" data-i18n="Hostname">${shell.t("Hostname")}</span>
              <input data-hostname class="settings-input theme-input" value="${shell.escapeHtml(h.hostname)}" pattern="[A-Za-z0-9][A-Za-z0-9.-]{0,62}">
            </label>
            <div style="display: flex; justify-content: flex-start;">
              <button data-save-hostname class="settings-btn settings-btn-primary" data-i18n="Change device name">${shell.t("Change device name")}</button>
            </div>
            <p data-hostname-status class="settings-help" style="margin-top: 4px;"></p>
          </div>
        </div>
      </section>
    `;
  }

  async bindEvents(shell, container) {
    const saveBtn = container.querySelector("[data-save-hostname]");
    if (saveBtn) {
      saveBtn.addEventListener("click", async () => {
        const status = container.querySelector("[data-hostname-status]");
        const hostnameInput = container.querySelector("[data-hostname]");
        const newHostname = hostnameInput?.value?.trim();
        if (!newHostname) return;

        try {
          await shell.rpc("SystemRpc.setHostname", { hostname: newHostname });
          if (status) {
            status.textContent = shell.t("Device name changed successfully.");
            status.style.color = "var(--bs-success)";
          }
          shell.showStatus?.(shell.t("Device name changed."), "success");
        } catch (e) {
          if (status) {
            status.textContent = e.message;
            status.style.color = "var(--bs-danger)";
          }
          shell.showStatus?.(e.message, "error");
        }
      });
    }
  }

  async save() {
    return { success: true };
  }
}
