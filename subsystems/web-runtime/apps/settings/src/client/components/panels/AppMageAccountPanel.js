import AppMageAccountCard from "./AppMageAccountCard.js";
import StorePublisherNameCard from "./StorePublisherNameCard.js";
import AccountSyncCard from "./AccountSyncCard.js";
import NetworkCard from "./NetworkCard.js";
import { ACCORDION_PAGE_STYLE } from "./helpers/settingsAccordion.js";

/**
 * The AppMage Account page ("In online accounts in settings, we are showing both appmage and
 * online accounts and its confusing"): the person's AppMage login, plan and AI usage, the name the Store shows,
 * and sync across computers. Online Accounts keeps only outside services (Google, Microsoft, email, chat, cloud
 * drives, AI keys). The private network's details are on Settings › Mesh ("private network
 * details can be part of mesh right?"); this page shows its status in one row that opens that page.
 *
 * Laid out like Settings › AI Agent ("can we cleanly follow the process like in other settings
 * pages"): the page title once, then one collapsible row per subject (icon tile, title, one line, a status badge)
 * whose detail holds that subject's actions (helpers/settingsAccordion.js).
 */
export default class AppMageAccountPanel {
  static id = "appmage-account";
  static label = "AppMage Account";
  static icon = "bi bi-person-check-fill";
  static position = 104;
  static adminOnly = false;
  static immediate = true;
  static keywords = ["appmage account", "pro account", "appmage login", "sign in", "plan", "upgrade", "ai usage", "subscription", "billing", "private network", "supernet", "mesh", "sync", "store name"];

  get log() {
    return this.shell?.log || this._log || (this._log = new window.Logger("AppMageAccountPanel"));
  }

  async save() { return null; }

  t(key, replacements) {
    return this.shell?.t ? this.shell.t(key, replacements) : key;
  }

  async render(shell, container, options = {}) {
    this.shell = shell;
    this.container = container;
    // An old link to the private-network section: its details are on the Mesh page now.
    if (options?.section === "network" && typeof shell?.openPanel === "function") {
      setTimeout(() => shell.openPanel("mesh"), 0);
    }
    container.innerHTML = `
      <section class="settings-section aa-page settings-accordion-page" data-testid="appmage-account-panel">
        <header class="aa-header">
          <h2 data-i18n="AppMage Account">${this.t("AppMage Account")}</h2>
          <p data-i18n="Your AppMage login, plan and AI usage, your computers' private network, and sync across your computers.">${this.t("Your AppMage login, plan and AI usage, your computers' private network, and sync across your computers.")}</p>
        </header>
        <div id="appmage-account-card-host"></div>
        <div id="store-publisher-card-host"></div>
        <div id="network-card-host"></div>
        <div id="account-sync-card-host"></div>
      </section>
      <style>
        .aa-page { display:flex; flex-direction:column; }
        .aa-page .aa-header { margin-bottom:20px; }
        .aa-page .aa-header h2 { margin:0; font-size:var(--os-text-xl); font-weight:700; }
        .aa-page .aa-header p { margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); }
        ${ACCORDION_PAGE_STYLE}
      </style>`;
    this.destroyCards();
    const mount = (Card, host, name, opts) => {
      const card = new Card(this);
      card.mount(container.querySelector(host), opts).catch((err) => this.log.warn(`${name} card failed:`, err?.message || err));
      return card;
    };
    this.appmageCard = mount(AppMageAccountCard, "#appmage-account-card-host", "AppMage Account");
    this.publisherCard = mount(StorePublisherNameCard, "#store-publisher-card-host", "Store name");
    this.networkCard = mount(NetworkCard, "#network-card-host", "Private network", { summary: true });
    this.syncCard = mount(AccountSyncCard, "#account-sync-card-host", "Sync");
  }

  /** sync-p1: a Google or Microsoft account from another computer finishes signing in on Online Accounts. */
  finishSyncedSignIn(pending) {
    if (!pending?.providerId) return false;
    this.shell?.openPanel?.("online-accounts", { provider: pending.providerId });
    return true;
  }

  async _openBrowserUrl(url) {
    if (!url) return;
    await this.shell.rpc("DesktopAppRegistryRpc.openUrl", { url }).catch((err) => this.log.warn("Open link failed:", err?.message || err));
  }

  destroyCards() {
    for (const card of [this.appmageCard, this.publisherCard, this.networkCard, this.syncCard]) card?.destroy?.();
    this.appmageCard = this.publisherCard = this.networkCard = this.syncCard = null;
  }

  destroy() {
    this.destroyCards();
    this.container = null;
  }
}
