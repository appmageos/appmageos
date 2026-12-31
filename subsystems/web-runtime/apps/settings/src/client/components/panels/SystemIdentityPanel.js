import { PersonError, failureText } from "../OperationError.js";

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/u;
const PROBLEMS = Object.freeze({ ADMIN_REQUIRED: "Only an administrator can change this computer's name." });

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
    const h = await shell.rpc("SystemRpc.getHardwareInventory");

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
        const input = container.querySelector("[data-hostname]");
        const say = (text, type) => {
          if (status) { status.textContent = text; status.style.color = type === "success" ? "var(--bs-success)" : "var(--bs-danger)"; }
          shell.showStatus?.(text, type);
        };
        const hostname = String(input?.value || "").trim();
        if (!NAME.test(hostname) || hostname.length > 63) {
          say(this.t("A device name has 1 to 63 letters, digits, dots and hyphens, and starts and ends with a letter or digit."), "error");
          input?.focus?.();
          return;
        }
        saveBtn.disabled = true;
        try {
          await shell.rpc("SystemRpc.setHostname", { hostname });
          say(this.t("Device name changed."), "success");
        } catch (error) {
          this.log.warn("Device name not changed", { code: error?.code, error: error?.message });
          const known = PROBLEMS[error?.code] ? new PersonError(this.t(PROBLEMS[error.code])) : error;
          say(failureText(known, this.t("The device name was not changed"), (key, params) => this.t(key, params)), "error");
        } finally { saveBtn.disabled = false; }
      });
    }
  }

  async save() {
    return { success: true };
  }
}
