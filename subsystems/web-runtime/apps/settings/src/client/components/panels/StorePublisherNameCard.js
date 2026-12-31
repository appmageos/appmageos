// Settings › Online Accounts: the name the AppMageOS Store shows as the publisher of what this
// person publishes ("will the publisher name not show up in the store?").
// The store takes the account's name once, or "Publisher" when the account has none; this card
// is the one place to change it (AppStoreRpc.setPublisherName → the portal's StoreRpc.setProfile).
// Shown only while the store account is signed in.

// A collapsible row like Settings › AI Agent; the field and Save are its detail.
import { escapeHtml } from "@appmage/app-sdk";
import { cardProblemHtml } from "./helpers/panelProblems.js";
import { inWords } from "./helpers/problemWords.js";
import { accordionRowHtml, bindAccordion, OpenRows } from "./helpers/settingsAccordion.js";

const MIN = 2;
const MAX = 60;

export default class StorePublisherNameCard {
  constructor(panel) {
    this.panel = panel;
    this.status = null;
    this.busy = false;
    this.error = "";
    this.notice = "";
    this.openRows = new OpenRows();
  }

  get log() { return this.panel.log; }
  t(key, replacements) { return this.panel.t(key, replacements); }
  esc(value) { return escapeHtml(value); }
  rpc(method, params) { return this.panel.shell.rpc(`AppStoreRpc.${method}`, params); }

  async mount(host) {
    this.host = host;
    await this.load();
    this.paint();
  }

  async load() {
    try {
      this.status = await this.rpc("status");
      if (this.status?.ok === false) throw Object.assign(new Error(this.status.error || "Refused"), { code: this.status.code });
    } catch (err) {
      this.log.warn("Store account status failed:", err?.message || err);
      this.status = { unread: true };
    }
  }

  /** The current name, or "" when the store only has its placeholder. */
  currentName() {
    const name = String(this.status?.publisher?.displayName || "").trim();
    return name === "Publisher" ? "" : name;
  }

  paint() {
    if (!this.host) return;
    const s = this.status;
    if (s?.unread) {
      this.host.innerHTML = cardProblemHtml(this.t("Your name in the Store couldn't be read."), this.t("Try again"));
      this.host.querySelector?.('[data-action="retry-card"]')?.addEventListener("click", async () => { await this.load(); this.paint(); });
      return;
    }
    if (!s?.signedIn || !s.publisher?.publisherId) { this.host.innerHTML = ""; return; }
    const name = this.currentName();
    const busy = this.busy ? "disabled" : "";
    const help = name ? this.t("Shown as the publisher of the apps you publish.") : this.t("Your apps show as \"Publisher\" until you set a name.");
    this.host.innerHTML = accordionRowHtml({
      section: "store-name",
      icon: "bi-shop",
      title: this.t("Your name in the Store"),
      subtitle: name || help,
      body: `
        <form class="settings-row" data-act="save-publisher-name">
          <span class="aa-text"><label class="row-label" for="store-publisher-name-input">${this.t("Your name in the Store")}</label><span class="row-desc">${help}</span></span>
          <span class="aa-controls" style="flex:1 1 260px;">
            <input class="settings-input aa-name-input" id="store-publisher-name-input" name="publisherName" data-testid="store-publisher-name" maxlength="${MAX}" minlength="${MIN}" required
              value="${this.esc(name)}" placeholder="${this.esc(this.t("Your name or your studio's"))}" ${busy}>
            <button type="submit" class="settings-btn settings-btn-primary" ${busy} ${this.busy ? 'aria-busy="true"' : ""}>${this.busy ? this.t("Saving…") : this.t("Save")}</button>
          </span>
        </form>
        ${this.notice && !this.busy ? `<p class="aa-status ok" data-testid="store-publisher-notice"><i class="bi bi-check-circle" aria-hidden="true"></i> ${this.esc(this.notice)}</p>` : ""}
        ${this.error ? `<p class="aa-status err" role="alert">${this.esc(this.error)}</p>` : ""}`,
      // Open until a name is set, and while a save is under way or its result shows.
      open: this.openRows.isOpen("store-name", !name || this.busy || Boolean(this.notice || this.error)),
      attrs: 'data-testid="store-publisher-card" data-requires="feature:storePublish"',
    });
    bindAccordion(this.host, this.openRows);
    this.host.querySelector?.('[data-act="save-publisher-name"]')?.addEventListener?.("submit", (event) => {
      event.preventDefault();
      this.save(event.currentTarget.querySelector('[name="publisherName"]')?.value);
    });
  }

  async save(value) {
    const displayName = String(value || "").trim();
    this.notice = "";
    if (displayName.length < MIN || displayName.length > MAX) {
      this.error = this.t("Use a name of 2 to 60 characters.");
      this.paint();
      return false;
    }
    this.busy = true;
    this.error = "";
    this.paint();
    try {
      this.status = await inWords(this, this.log, () => this.rpc("setPublisherName", { displayName }), "The name could not be saved.");
      this.notice = this.t("Saved. The Store shows {name} on your apps.", { name: this.currentName() || displayName });
      return true;
    } catch (err) {
      this.error = err.message;
      return false;
    } finally {
      this.busy = false;
      this.paint();
    }
  }

  destroy() { this.host = null; }
}
