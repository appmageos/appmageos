import { machineLock, machineLockHtml } from "./helpers/machineAccountAdmin.js";

// Adding or removing a printer changes it for everyone on this computer: an administrator is asked. The default
// printer and printing are each person's own.
export default class PrintersPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("PrintersPanel") : (window.Logger ? new window.Logger("PrintersPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "printers";
  static label = "Printers";
  static icon = "bi bi-printer";
  static position = 140;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    const [administrator, printers, devices] = await Promise.all([
      // Whether this person can approve the change at all; someone who can't reads who can.
      shell.rpc("OSElevationRpc.getStatus").then((r) => r?.canAttemptElevation !== false).catch(() => true),
      shell.rpc("SystemRpc.getPrinters").catch(() => []),
      shell.rpc("SystemRpc.discoverPrinters").catch(() => [])
    ]);

    const mayChange = administrator || Boolean(shell.elevationToken);
    container.innerHTML = `
      <section class="settings-device-panel" data-testid="printers-settings-panel">
        <header class="settings-device-header">
          <div>
            <h2 data-i18n="Printers">${shell.t("Printers")}</h2>
            <p data-i18n="IPP Everywhere, AirPrint, USB and local PDF destinations">${shell.t("IPP Everywhere, AirPrint, USB and local PDF destinations")}</p>
          </div>
          <div style="display: flex; gap: 8px;">
            <button class="settings-btn" data-refresh-printers data-i18n="Refresh"><i class="bi bi-arrow-clockwise"></i> ${shell.t("Refresh")}</button>
            <button class="settings-btn settings-btn-primary" data-print-queue data-i18n="Open Print Queue"><i class="bi bi-list-task"></i> ${shell.t("Open Print Queue")}</button>
          </div>
        </header>

        <div class="settings-device-list">
          ${printers.map(p => `
            <div class="settings-network-row">
              <i class="bi bi-printer" style="font-size: var(--os-text-lg);"></i>
              <span>
                <strong>${shell.escapeHtml(p.name)}</strong>
                <small>${p.isDefault ? `<span data-i18n="Default · ">${shell.t("Default · ")}</span>` : ""}${shell.escapeHtml(p.state)}</small>
              </span>
              <div style="display: flex; gap: 6px; align-items: center;">
                ${p.isDefault ? "" : `<button class="settings-btn" data-default-printer="${shell.escapeHtml(p.name)}" data-i18n="Make default" style="height: 28px; font-size: var(--os-text-xs);">${shell.t("Make default")}</button>`}
                <button class="settings-btn" data-test-printer="${shell.escapeHtml(p.name)}" data-i18n="Test page" style="height: 28px; font-size: var(--os-text-xs);">${shell.t("Test page")}</button>
                ${p.name === "Print_to_PDF" || !mayChange ? "" : `<button class="settings-btn settings-btn-danger" data-remove-printer="${shell.escapeHtml(p.name)}" title="${shell.t("Remove")}" style="height: 28px; padding: 0 8px;"><i class="bi bi-trash"></i></button>`}
              </div>
            </div>
          `).join("") || `<p class="settings-empty" data-i18n="No printer destinations available">${shell.t("No printer destinations available")}</p>`}
        </div>

        <div class="settings-group glass" style="margin-top: 16px;">
          <h3 class="group-title" data-i18n="Add printer">${shell.t("Add printer")}</h3>
          <p class="settings-help" data-i18n="Adding or removing a printer changes it for everyone on this computer. The default printer is your own choice.">${shell.t("Adding or removing a printer changes it for everyone on this computer. The default printer is your own choice.")}</p>
          ${mayChange ? "" : machineLockHtml(shell, machineLock(shell, { administrator: false }))}
          <form data-add-printer style="display: ${mayChange ? "flex" : "none"}; flex-direction: column; gap: 12px;">
            <label class="settings-field">
              <span class="settings-field-label" data-i18n="Name">${shell.t("Name")}</span>
              <input class="settings-input" name="name" required pattern="[A-Za-z0-9_.-]{1,64}" data-i18n-placeholder="Office_Printer" placeholder="${shell.t("Office_Printer")}">
            </label>
            <label class="settings-field">
              <span class="settings-field-label" data-i18n="Discovered device or IPP URI">${shell.t("Discovered device or IPP URI")}</span>
              <select class="settings-select" name="discovered">
                <option value="" data-i18n="Enter manually">${shell.t("Enter manually")}</option>
                ${devices.map(d => `<option value="${shell.escapeHtml(d.uri)}">${shell.escapeHtml(d.uri)}</option>`).join("")}
              </select>
              <input class="settings-input" name="uri" placeholder="ipp://printer.local/ipp/print" style="margin-top: 6px;">
            </label>
            <label style="display: flex; align-items: center; gap: 8px; font-size: var(--os-text-sm); cursor: pointer;">
              <input type="checkbox" name="makeDefault"> <span data-i18n="Make default">${shell.t("Make default")}</span>
            </label>
            <div style="display: flex; justify-content: flex-end;">
              <button class="settings-btn settings-btn-primary" type="submit" data-i18n="Add printer">${shell.t("Add printer")}</button>
            </div>
          </form>
          <p data-printer-status class="settings-help" data-i18n="Network printers are discovered through DNS-SD and configured through driverless IPP Everywhere or AirPrint.">${shell.t("Network printers are discovered through DNS-SD and configured through driverless IPP Everywhere or AirPrint.")}</p>
        </div>
      </section>
    `;
  }

  async bindEvents(shell, container) {
    const reload = () => this.render(shell, container).then(() => this.bindEvents(shell, container));
    /** Asks an administrator, then changes the printers; says in words when it didn't work. */
    const change = async (method, params, failed) => {
      const elevationToken = await shell.ensureElevated().catch(() => null); // the prompt itself says why not
      if (!elevationToken) return;
      try {
        await shell.rpc(method, params, { elevationToken });
        await reload();
      } catch (error) {
        this.log.warn("printers.change.failed", { method, error: error.message });
        const status = container.querySelector("[data-printer-status]");
        if (status) status.textContent = failed;
      }
    };
    container.querySelector("[data-refresh-printers]")?.addEventListener("click", reload);
    container.querySelector("[data-print-queue]")?.addEventListener("click", () => {
      shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.PrintQueue" });
    });
    container.querySelectorAll("[data-default-printer]").forEach(b => {
      b.addEventListener("click", async () => {
        await shell.rpc("SystemRpc.setDefaultPrinter", { name: b.dataset.defaultPrinter });
        await reload();
      });
    });
    container.querySelectorAll("[data-test-printer]").forEach(b => {
      b.addEventListener("click", () => {
        shell.rpc("SystemRpc.printTestPage", { name: b.dataset.testPrinter });
      });
    });
    container.querySelectorAll("[data-remove-printer]").forEach(b => {
      b.addEventListener("click", async () => {
        await change("SystemRpc.removePrinter", { name: b.dataset.removePrinter }, shell.t("The printer couldn't be removed. Try again."));
      });
    });
    container.querySelector("[data-add-printer]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      await change("SystemRpc.addPrinter", {
        name: String(form.get("name")),
        uri: String(form.get("discovered") || form.get("uri")),
        makeDefault: form.get("makeDefault") === "on"
      }, shell.t("The printer couldn't be added. Check that it is on and that its address is right, then try again."));
    });
  }

  async save() {
    return { success: true };
  }
}
