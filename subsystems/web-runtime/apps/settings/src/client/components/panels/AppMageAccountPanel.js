import AppMageAccountCard from "./AppMageAccountCard.js";
import StorePublisherNameCard from "./StorePublisherNameCard.js";
import AccountSyncCard from "./AccountSyncCard.js";
import NetworkCard from "./NetworkCard.js";
import ServerAddressCard, { SERVER_ADDRESS_SECTION } from "./ServerAddressCard.js";
import { ACCORDION_PAGE_STYLE } from "./helpers/settingsAccordion.js";

/**
 * The AppMage Account page ("In online accounts in settings, we are showing both appmage and
 * online accounts and its confusing"): the person's AppMage login, plan and AI usage, the name the Store shows,
 * and sync across computers. Online Accounts keeps only outside services (Google, Microsoft, email, chat, cloud
 * drives, AI keys). The private network's details are on Settings › Mesh ("private network
 * details can be part of mesh right?"); this page shows its status in one row that opens that page.
 * Last comes the address of the AppMage server, closed (ServerAddressCard.js; the page Portal Connection until 0.4).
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
  static keywords = ["appmage account", "pro account", "appmage login", "sign in", "plan", "upgrade", "ai usage", "subscription", "billing", "private network", "supernet", "mesh", "sync", "store name", "portal connection", "portal url", "server address", "osportal", "self-hosted"];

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
        <div id="server-address-card-host"></div>
      </section>
      <style>
        .aa-page { display:flex; flex-direction:column; }
        .aa-page .aa-header { margin-bottom:20px; }
        .aa-page .aa-header h2 { margin:0; font-size:var(--os-text-xl); font-weight:700; }
        .aa-page .aa-header p { margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); }
        ${ACCORDION_PAGE_STYLE}
      </style>`;
    this.destroyCards();
    // A redraw (Settings unlocked, another language) keeps the section that is open.
    const section = options?.section ?? shell?.activeTabOptions?.section;
    const mounted = [], started = Date.now();
    const mount = (Card, host, name, opts, after = null) => {
      const card = new Card(this);
      mounted.push(card.mount(container.querySelector(host), opts).then(after).catch((err) => this.log.warn(`${name} card failed:`, err?.message || err)));
      return card;
    };
    this.appmageCard = mount(AppMageAccountCard, "#appmage-account-card-host", "AppMage Account", undefined,
      () => this.addressCard?.paint()); // it knows now whether this person is an administrator
    this.publisherCard = mount(StorePublisherNameCard, "#store-publisher-card-host", "Store name");
    this.networkCard = mount(NetworkCard, "#network-card-host", "Private network", { summary: true });
    this.syncCard = mount(AccountSyncCard, "#account-sync-card-host", "Sync");
    this.addressCard = mount(ServerAddressCard, "#server-address-card-host", "Server address", { focus: section === SERVER_ADDRESS_SECTION });
    // The rows above it grow while they load: bring the opened one back, unless the person had time to scroll.
    const { addressCard } = this;
    if (section === SERVER_ADDRESS_SECTION) void Promise.all(mounted).then(() => { if (addressCard === this.addressCard && Date.now() - started < 3000) addressCard?.show(); });
  }

  /** The Account row's last answer (AppMageAccountRpc.status), or null. */
  accountStatus() { return this.appmageCard?.status || null; }

  /** The computer joined or left on the Account row: the server address is locked or free now. */
  accountChanged() { return this.addressCard?.refresh(); }

  /** Unlocking Settings draws the page again: SECTION is open then too (null: closed). */
  keepSection(section) {
    if (this.shell) this.shell.activeTabOptions = section ? { section } : {};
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
    for (const card of [this.appmageCard, this.publisherCard, this.networkCard, this.syncCard, this.addressCard]) card?.destroy?.();
    this.appmageCard = this.publisherCard = this.networkCard = this.syncCard = this.addressCard = null;
  }

  destroy() {
    this.destroyCards();
    this.container = null;
  }
}
