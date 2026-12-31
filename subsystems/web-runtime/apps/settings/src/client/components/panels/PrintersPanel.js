import { attempt } from "./helpers/panelProblems.js";
import { machineLock, machineLockHtml } from "./helpers/machineAccountAdmin.js";

/** Pauses before a print system that doesn't answer is asked again; the last one repeats. */
const RETRY_DELAYS = [2000, 5000, 15000, 30000];
const STATUS_WORDS = { ready: "Ready", printing: "Printing", paused: "Paused" };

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

  /** The printers, or null when the print system doesn't answer (which is not "no printers"). */
  async readPrinters(shell) {
    try {
      return await shell.rpc("SystemRpc.getPrinters");
    } catch (error) {
      this.log.warn("The print system does not answer", { code: error?.code });
      return null;
    }
  }

  listHtml(shell, printers) {
    if (printers === null) return `
      <div class="settings-network-row" role="alert" data-printers-unanswered>
        <i class="bi bi-exclamation-triangle" style="font-size: var(--os-text-lg);"></i>
        <span data-i18n="The print system isn't answering, so your printers can't be shown. Trying again…">${shell.t("The print system isn't answering, so your printers can't be shown. Trying again…")}</span>
        <button class="settings-btn" data-retry-printers data-i18n="Try again">${shell.t("Try again")}</button>
      </div>`;
    return printers.map(p => `
            <div class="settings-network-row">
              <i class="bi bi-printer" style="font-size: var(--os-text-lg);"></i>
              <span>
                <strong data-i18n-skip>${shell.escapeHtml(p.name)}</strong>
                <small>${p.isDefault ? `<span data-i18n="Default · ">${shell.t("Default · ")}</span>` : ""}${shell.escapeHtml(STATUS_WORDS[p.status] ? shell.t(STATUS_WORDS[p.status]) : shell.t("Unknown"))}</small>
              </span>
              <div style="display: flex; gap: 6px; align-items: center;">
                ${p.isDefault ? "" : `<button class="settings-btn" data-default-printer="${shell.escapeHtml(p.name)}" data-i18n="Make default" style="height: 28px; font-size: var(--os-text-xs);">${shell.t("Make default")}</button>`}
                <button class="settings-btn" data-test-printer="${shell.escapeHtml(p.name)}" data-i18n="Test page" style="height: 28px; font-size: var(--os-text-xs);">${shell.t("Test page")}</button>
                ${p.name === "Print_to_PDF" || !this.mayChange ? "" : `<button class="settings-btn settings-btn-danger" data-remove-printer="${shell.escapeHtml(p.name)}" title="${shell.t("Remove")}" style="height: 28px; padding: 0 8px;"><i class="bi bi-trash"></i></button>`}
              </div>
            </div>
          `).join("") || `<p class="settings-empty" data-i18n="No printer destinations available">${shell.t("No printer destinations available")}</p>`;
  }

  /** Asks again until the print system answers. Only the list is redrawn: a half-filled form stays. */
  watchUnanswered(shell, container, tries = 0) {
    clearTimeout(this.retryTimer);
    const list = container.querySelector(".settings-device-list");
    if (!this.unanswered || !list) return;
    const again = async () => {
      clearTimeout(this.retryTimer);
      if (!list.isConnected) return;
      const printers = await this.readPrinters(shell);
      if (!list.isConnected) return;
      if (printers === null) return this.watchUnanswered(shell, container, tries + 1);
      this.unanswered = false;
      list.innerHTML = this.listHtml(shell, printers);
      this.bindList(shell, container);
    };
    if (tries === 0) list.querySelector("[data-retry-printers]")?.addEventListener("click", again);
    this.retryTimer = setTimeout(again, RETRY_DELAYS[Math.min(tries, RETRY_DELAYS.length - 1)]);
    this.retryTimer?.unref?.();
  }

  async render(shell, container) {
    this.shell = shell;
    const [administrator, printers] = await Promise.all([
      // Whether this person can approve the change at all; someone who can't reads who can.
      shell.rpc("OSElevationRpc.getStatus").then((r) => r?.canAttemptElevation !== false).catch(() => true),
      this.readPrinters(shell)
    ]);
    this.unanswered = printers === null;

    const mayChange = this.mayChange = administrator || Boolean(shell.elevationToken);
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
          ${this.listHtml(shell, printers)}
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
              </select>
              <small data-printer-search role="status">${shell.t("Searching for printers…")}</small>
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

  /** Searching the network takes up to a minute: the page is there already, the found printers follow. */
  async findPrinters(shell, container) {
    const select = container.querySelector('[name="discovered"]'), note = container.querySelector("[data-printer-search]");
    if (!select) return;
    let words = "";
    try {
      const devices = await shell.rpc("SystemRpc.discoverPrinters");
      select.innerHTML = `<option value="" data-i18n="Enter manually">${shell.t("Enter manually")}</option>${devices.map(d => `<option value="${shell.escapeHtml(d.uri)}">${shell.escapeHtml(PrintersPanel.deviceName(d.uri))}</option>`).join("")}`; // html-ok: every value escaped
      if (!devices.length) words = "No printer was found. Check that it is on and connected, or write its address.";
    } catch (error) {
      shell.log?.warn?.("Printers could not be searched", { code: error?.code });
      words = "Printers couldn't be searched right now. You can write the address.";
    }
    if (note) note.textContent = words ? shell.t(words) : "";
  }

  /** A found printer by the name it gives itself: "dnssd://Office%20Laser._ipp._tcp.local/…" is "Office Laser". */
  static deviceName(uri) {
    const text = String(uri || "");
    const decode = (part) => { try { return decodeURIComponent(part.replace(/\+/gu, " ")); } catch { return part; } };
    const [, scheme, rest] = /^([a-z]+):\/\/([^?]*)/iu.exec(text) || [];
    if (!rest) return text;
    if (scheme === "usb") return `${decode(rest).split("/").filter(Boolean).join(" ")} (USB)`;
    const host = decode(rest.split("/")[0]);
    return host.replace(/\._(?:ipps?|printer|pdl-datastream)\._tcp.*$/iu, "") || text;
  }

  /** A queue name CUPS accepts, made from a found printer's own name. */
  static queueName(uri) {
    return PrintersPanel.deviceName(uri).normalize("NFKD").replace(/[^A-Za-z0-9_.-]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 64);
  }

  /** Asks an administrator, then changes the printers; says in words when it didn't work. */
  async change(shell, container, method, params, failed, button) {
    const elevationToken = await shell.ensureElevated().catch(() => null); // the prompt itself says why not
    if (!elevationToken || !await attempt(shell, failed, () => shell.rpc(method, params, { elevationToken }), { button })) return;
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  bindList(shell, container) {
    const reload = () => this.render(shell, container).then(() => this.bindEvents(shell, container));
    container.querySelectorAll("[data-default-printer]").forEach(b => {
      b.addEventListener("click", async () => {
        const name = b.dataset.defaultPrinter;
        if (await attempt(shell, shell.t("{name} was not made the default printer. Try again.", { name }), () => shell.rpc("SystemRpc.setDefaultPrinter", { name }), { button: b })) await reload();
      });
    });
    container.querySelectorAll("[data-test-printer]").forEach(b => {
      b.addEventListener("click", async () => {
        const name = b.dataset.testPrinter;
        if (await attempt(shell, shell.t("The test page was not sent to {name}. Check that the printer is on and connected.", { name }), () => shell.rpc("SystemRpc.printTestPage", { name }), { button: b })) shell.showStatus?.(shell.t("The test page was sent to {name}.", { name }), "success");
      });
    });
    container.querySelectorAll("[data-remove-printer]").forEach(b => {
      b.addEventListener("click", async () => {
        const name = b.dataset.removePrinter;
        const sure = await shell.confirmDialog(shell.t("Apps can't print to it any more until you add it again."), { title: shell.t("Remove {name}?", { name }), labels: { primary: shell.t("Remove"), secondary: shell.t("Cancel") } });
        if (sure) await this.change(shell, container, "SystemRpc.removePrinter", { name }, shell.t("{name} was not removed. Try again.", { name }), b);
      });
    });
  }

  async bindEvents(shell, container) {
    // Choosing a found printer fills in the name; it stays editable.
    const found = container.querySelector('[name="discovered"]'), nameField = container.querySelector('[data-add-printer] [name="name"]');
    found?.addEventListener("change", () => {
      if (found.value && nameField && (!nameField.value || nameField.value === this.suggestedName)) nameField.value = this.suggestedName = PrintersPanel.queueName(found.value);
    });
    this.searched = this.findPrinters(shell, container);
    const reload = () => this.render(shell, container).then(() => this.bindEvents(shell, container));
    container.querySelector("[data-refresh-printers]")?.addEventListener("click", reload);
    container.querySelector("[data-print-queue]")?.addEventListener("click", () => {
      attempt(shell, shell.t("Couldn't open {name}", { name: shell.t("Print Queue") }), () => shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.PrintQueue" }));
    });
    this.bindList(shell, container);
    this.watchUnanswered(shell, container);
    container.querySelector("[data-add-printer]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      await this.change(shell, container, "SystemRpc.addPrinter", {
        name: String(form.get("name")),
        uri: String(form.get("discovered") || form.get("uri")),
        makeDefault: form.get("makeDefault") === "on"
      }, shell.t("The printer was not added. Check the address, and that the printer is on and connected."), e.submitter);
    });
  }

  async save() {
    return { success: true };
  }
}
