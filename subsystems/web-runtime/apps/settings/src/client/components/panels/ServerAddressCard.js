// "Advanced: server address", the last row of Settings › AppMage Account: the one AppMage server this computer uses for
// joining an account, the mesh, the App Center's catalogs and subsystem downloads. It was the page Portal Connection until
// 0.4; its page id `portal-connection` opens this row (OsSettingsShell MOVED_PANELS).
//
// The row is closed by default. Changing the address is an administrator's: locked with Settings like every machine-level
// control (machineAccountAdmin.js), and checked again by the server and Root1. While the computer is joined to an account the
// address can't change: leaving is on the Account row above, so it isn't offered a second time here.
import { escapeHtml } from "@appmage/app-sdk";
import { inWords } from "./helpers/problemWords.js";
import { machineLock, machineLockHtml, unlockSettings } from "./helpers/machineAccountAdmin.js";
import { cardProblemHtml } from "./helpers/panelProblems.js";
import { accordionRowHtml, accordionBadgeHtml, bindAccordion, OpenRows } from "./helpers/settingsAccordion.js";

export const SERVER_ADDRESS_SECTION = "server-address";

export default class ServerAddressCard {
  constructor(panel) {
    this.panel = panel;
    this.status = null;
    this.draft = null; // what the person typed and hasn't saved
    this.error = "";
    this.busy = false;
    this.openRows = new OpenRows();
  }

  get log() { return this.panel.log; }
  get shell() { return this.panel.shell; }
  t(key, replacements) { return this.panel.t(key, replacements); }

  /** `focus`: an old link to Portal Connection, a search result or a command opened this row. */
  async mount(host, { focus = false } = {}) {
    this.host = host;
    if (focus) this.openRows.add(SERVER_ADDRESS_SECTION);
    this.watch();
    await this.refresh();
    if (focus) this.show();
  }

  show() { this.host?.scrollIntoView?.({ block: "start", behavior: "auto" }); }

  /** The address can be changed elsewhere (another account of this computer, a command): read it when the page is shown again. */
  watch() {
    if (typeof window === "undefined" || !window.addEventListener) return;
    this.shown = () => { if (!globalThis.document?.hidden && !this.busy) void this.refresh(); };
    window.addEventListener("focus", this.shown);
    globalThis.document?.addEventListener?.("visibilitychange", this.shown);
  }

  /** `status`: a pro-status-changed event's status, so it is not asked for again. */
  async refresh({ status = null } = {}) {
    const turn = this.turn = (this.turn || 0) + 1;
    let next = status;
    if (!next) {
      try {
        next = await this.shell.rpc("SupernetRpc.getStatus");
      } catch (err) {
        this.log.warn("The server address was not read:", err?.message || err);
      }
    }
    if (turn !== this.turn || !this.host) return; // a later answer is newer
    this.status = next || null;
    this.paint();
  }

  paint() {
    if (!this.host) return;
    const s = this.status;
    const lock = machineLock(this.shell, this.panel.accountStatus?.() || null);
    // Drawn again only when something differs: a reading in the background must not take the cursor out of the field.
    const seen = JSON.stringify([s && [s.portalUrl, s.isDefaultUrl, s.enrolled, s.portalLeavePending], lock.text, lock.canUnlock, this.error]);
    if (seen === this.seen) return;
    this.seen = seen;
    if (!s) {
      this.host.innerHTML = cardProblemHtml(this.t("Couldn't read the server address."), this.t("Try again"));
      this.host.querySelector?.('[data-action="retry-card"]')?.addEventListener("click", () => { this.seen = null; return this.refresh(); });
      return;
    }
    const joined = Boolean(s.enrolled);
    const off = joined || lock.locked ? "disabled" : "";
    const address = String(s.portalUrl || "");
    const body = `
      <p class="aa-intro">${this.t("The AppMage Account server address this machine uses for enrollment, the mesh, App Center catalogs, and subsystem downloads. Self-hosted deployments can override it here; official builds already know the correct default.")}</p>
      ${joined ? `<div class="settings-row" data-testid="server-address-joined"><span class="aa-text"><span class="row-desc"><i class="bi bi-lock-fill" aria-hidden="true"></i> ${this.t("Leave the account first (under Account, above) to change the server address.")}</span></span></div>`
        : lock.locked ? `<div class="settings-row">${machineLockHtml(this.shell, lock)}</div>` : ""}
      ${s.portalLeavePending ? `<p class="aa-status" data-testid="server-address-leave-pending">${this.t("This computer left its account while the portal was unreachable. It tells the portal by itself when it can.")}</p>` : ""}
      <div class="settings-row">
        <label class="aa-text" for="server-address-url"><span class="row-label">${this.t("Server address")}</span></label>
        <input id="server-address-url" class="settings-input theme-input aa-name-input" type="url" dir="ltr" spellcheck="false" autocomplete="off"
          value="${escapeHtml(this.draft ?? address)}" ${off}>
      </div>
      ${this.error ? `<p class="aa-status err" role="alert" data-testid="server-address-error">${escapeHtml(this.error)}</p>` : ""}
      <div class="aa-actions">
        <button type="button" class="settings-btn settings-btn-primary" data-address-act="save" data-human-only ${off}><i class="bi bi-check2" aria-hidden="true"></i> ${this.t("Save")}</button>
        <button type="button" class="settings-btn" data-address-act="reset" data-human-only ${off || (s.isDefaultUrl ? "disabled" : "")}><i class="bi bi-arrow-counterclockwise" aria-hidden="true"></i> ${this.t("Reset to default")}</button>
      </div>`;
    this.host.innerHTML = accordionRowHtml({
      section: SERVER_ADDRESS_SECTION,
      icon: "bi-diagram-3-fill",
      title: this.t("Advanced: server address"),
      subtitle: address,
      badges: accordionBadgeHtml(s.isDefaultUrl ? "disabled" : "connected", s.isDefaultUrl ? this.t("Default") : this.t("Custom")),
      body,
      open: this.openRows.isOpen(SERVER_ADDRESS_SECTION, Boolean(this.error)),
      attrs: 'data-testid="server-address-card"',
    });
    bindAccordion(this.host, {
      add: (section) => { this.openRows.add(section); this.panel.keepSection?.(section); },
      delete: (section) => { this.openRows.delete(section); this.panel.keepSection?.(null); },
    });
    const input = this.host.querySelector?.("#server-address-url");
    input?.addEventListener("input", () => { this.draft = input.value; });
    this.host.querySelector?.('[data-act="unlock-settings"]')?.addEventListener("click", () => this.unlock());
    this.host.querySelectorAll?.("[data-address-act]").forEach((button) => {
      button.addEventListener("click", () => this.act(button.dataset.addressAct, button, input));
    });
  }

  /** The usual unlock: one administrator prompt; the page is drawn again with this row open. */
  async unlock() {
    this.panel.keepSection?.(SERVER_ADDRESS_SECTION);
    try { await unlockSettings(this.shell); } catch (error) { this.log.warn("Unlocking Settings failed:", error?.message || error); }
  }

  async act(action, button, input) {
    if (this.busy) return;
    const url = action === "reset" ? null : String(input?.value || "").trim();
    this.draft = action === "reset" ? null : url;
    this.error = "";
    if (url !== null && !/^https?:\/\/\S+$/u.test(url)) {
      this.error = this.t("Enter a valid server address.");
      this.paint();
      return;
    }
    this.busy = true;
    try {
      await this.shell.runPanelOperation({
        button,
        loadingText: action === "reset" ? this.t("Resetting...") : this.t("Saving..."),
        successText: action === "reset" ? this.t("Server address reset to default.") : this.t("Server address saved."),
        errorPrefix: action === "reset" ? this.t("Reset failed") : this.t("Save failed"),
      }, () => inWords(this, this.log, () => this.shell.rpc("SupernetRpc.setPortalUrl", { url }),
        "The server address was not changed. It has to start with https and be a server this computer can reach."));
      this.draft = null;
    } catch (error) {
      this.error = error.message;
    } finally {
      this.busy = false;
      this.seen = null; // the buttons are drawn anew
    }
    await this.refresh();
  }

  destroy() {
    if (this.shown) {
      window.removeEventListener("focus", this.shown);
      globalThis.document?.removeEventListener?.("visibilitychange", this.shown);
    }
    this.shown = null;
    this.host = null;
  }
}
