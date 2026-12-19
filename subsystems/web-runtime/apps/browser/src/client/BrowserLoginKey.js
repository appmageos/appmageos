/**
 * Omnibox key icon (Chrome-like). It shows while the active tab has a login
 * form the page script offered (a single empty password field, or a focused
 * one), and is lit when this profile has a login saved for that site. A click
 * asks BrowserLoginUI for the existing anchored suggestions bubble. Reads
 * account metadata only; no password value ever reaches this class.
 */
export class BrowserLoginKey {
  #unsubscribe = [];

  constructor(browser) {
    this.browser = browser;
    this.omnibox = browser.omniboxComponent;
    const bus = browser.bus;
    this.#unsubscribe.push(
      bus.on("tab:autofill-requested", form => void this.form(form)),
      bus.on("tab:url", ({ tabId, url }) => this.navigated(tabId, url)),
      bus.on("tab:tls", ({ tabId, secure, isHttps }) => { if (isHttps && !secure) this.omnibox.setLoginKey(tabId, null); })
    );
    this.omnibox.on("login-key-requested", () => this.browser.logins?.requestSuggestions());
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  async form({ tabId, origin, documentId, invalidated }) {
    const current = this.omnibox.loginKeyState(tabId);
    if (invalidated) {
      if (current?.documentId === documentId) this.omnibox.setLoginKey(tabId, null);
      return;
    }
    if (!tabId || !documentId || !/^https?:/.test(origin || "")) return;
    const url = this.browser.tabs?.find(tab => tab.id === tabId)?.url;
    // Same site and page: keep the known saved state, only follow the form.
    if (current && current.origin === origin && current.url === url) {
      this.omnibox.setLoginKey(tabId, { ...current, documentId });
      return;
    }
    const entry = { origin, documentId, url, saved: false, locked: false, pending: true };
    this.omnibox.setLoginKey(tabId, entry);
    const result = await this.browser.passwordManager.list(origin).catch(() => null);
    if (this.omnibox.loginKeyState(tabId)?.origin !== origin) return;
    if (!result?.success && result?.error !== "keyring-locked") {
      this.log.debug("login key: saved logins unavailable", { error: result?.error || "unknown" });
      this.omnibox.setLoginKey(tabId, null);
      return;
    }
    this.omnibox.setLoginKey(tabId, {
      ...this.omnibox.loginKeyState(tabId), pending: false,
      saved: Boolean(result.items?.length), locked: result.error === "keyring-locked"
    });
  }

  navigated(tabId, url) {
    const current = this.omnibox.loginKeyState(tabId);
    if (current && current.url !== url) this.omnibox.setLoginKey(tabId, null);
  }

  destroy() {
    for (const off of this.#unsubscribe) off?.();
    this.#unsubscribe = [];
  }
}
