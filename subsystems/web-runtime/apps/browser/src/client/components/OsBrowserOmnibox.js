import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { isAppLink } from "../BrowserAppLinks.js";
import { OsBrowserSettingsStore, resolveAddressInput } from "../OsBrowserSettingsStore.js";
import { isNewTabUrl } from "../BrowserTabLifecycle.js";
import { errorPageBadge } from "../BrowserNetworkNotice.js";

/**
 * Isolated Omnibox & Search Suggestions Component for AppMageOS Web Browser.
 */
export class OsBrowserOmnibox extends DesktopComponentBase {
  static styles = `
    .oba-omnibox-wrap { flex: 1 1 100%; inline-size: 100%; min-inline-size: 120px; max-inline-size: none; position: relative; margin-inline: var(--os-space-xs, 4px); -webkit-app-region: no-drag; }
    .oba-omnibox { display: flex; align-items: center; inline-size: 100%; block-size: 32px; padding-inline: 8px 10px; border: var(--os-border-width, 1px) solid var(--os-border-color); border-radius: var(--os-radius-pill, 9999px); background: var(--os-surface-2); transition: border-color var(--os-t-fast), box-shadow var(--os-t-fast); gap: 6px; box-sizing: border-box; }
    .oba-omnibox:focus-within { border-color: var(--os-accent); box-shadow: var(--os-focus-ring); }
    .oba-security-badge { position: relative; display: flex; align-items: center; justify-content: center; inline-size: 20px; block-size: 20px; border-radius: var(--os-radius-full, 50%); color: var(--os-text-muted); font-size: var(--os-text-xs, 12px); cursor: pointer; flex-shrink: 0; }
    .oba-security-badge[data-secure="true"] { color: var(--bs-success, #10b981); }
    .oba-security-badge[data-secure="false"] { color: var(--bs-danger, #ef4444); }
    .oba-security-badge[data-has-permissions="true"]::after { content: ""; position: absolute; inline-size: 6px; block-size: 6px; border-radius: var(--os-radius-full, 50%); background: var(--os-accent); inset-block-start: 0; inset-inline-end: 0; }
    .oba-url-input, .oba-url-input:focus, .oba-url-input:focus-visible { flex: 1 1 auto; min-inline-size: 0; border: 0 !important; outline: none !important; box-shadow: none !important; background: transparent; color: var(--os-text-primary); font-size: var(--os-text-sm, 13px); font-family: inherit; }
    .oba-url-input::placeholder { color: var(--os-text-muted); opacity: 0.7; }
    .oba-omnibox-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
    .oba-mini-btn { inline-size: 24px; block-size: 24px; border: 0; border-radius: var(--os-radius-full, 50%); background: transparent; color: var(--os-text-muted); display: grid; place-items: center; cursor: pointer; font-size: var(--os-text-xs, 12px); transition: background var(--os-t-fast), color var(--os-t-fast); }
    @media (hover: hover) { .oba-mini-btn:hover { background: var(--os-hover-bg); color: var(--os-text-primary); } }
    .oba-mini-btn:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .oba-mini-btn[data-starred="true"] { color: var(--bs-warning, #f59e0b); }
    .oba-mini-btn[hidden] { display: none; }
    /* Saved-password key: appears with a login form, lit when this profile has a login for the site. */
    .oba-login-key { animation: oba-login-key-in var(--os-t-fast, 140ms) ease-out; }
    .oba-login-key[data-saved="true"] { color: var(--os-accent); }
    .oba-login-key[aria-disabled="true"] { opacity: 0.45; cursor: default; }
    @media (hover: hover) { .oba-login-key[aria-disabled="true"]:hover { background: transparent; color: var(--os-text-muted); } }
    .oba-login-key:not([aria-disabled="true"]):active { transform: scale(0.92); }
    @keyframes oba-login-key-in { from { opacity: 0; transform: scale(0.7); } }
    @media (prefers-reduced-motion: reduce) { .oba-login-key { animation: none; } .oba-login-key:active { transform: none; } }

    .oba-suggestions { position: absolute; inset-block-start: calc(100% + 4px); inset-inline: 0; z-index: var(--os-z-dropdown, 1000); background: var(--os-surface-overlay, rgba(18, 20, 28, 0.96)); backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%); -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%); border: var(--os-border-width, 1px) solid var(--os-border-color); border-radius: var(--os-radius-md, 12px); box-shadow: var(--os-shadow-lg); padding: 6px; max-block-size: 380px; overflow-y: auto; display: none; flex-direction: column; gap: 2px; -webkit-app-region: no-drag; }
    .oba-suggestions[data-open="true"] { display: flex; }
    .oba-suggestion-item { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border: 0; border-radius: var(--os-radius-sm, 6px); background: transparent; color: var(--os-text-primary); text-align: start; cursor: pointer; font-size: var(--os-text-sm, 12.5px); inline-size: 100%; transition: background var(--os-t-fast); }
    .oba-suggestion-item:hover, .oba-suggestion-item[data-selected="true"] { background: var(--os-hover-bg); color: var(--os-text-primary); }
    .oba-suggestion-icon { font-size: var(--os-text-xs, 12px); color: var(--os-text-muted); flex-shrink: 0; inline-size: 16px; text-align: center; }
    .oba-suggestion-text { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .oba-suggestion-hint { font-size: var(--os-text-xs, 11px); color: var(--os-text-muted); flex-shrink: 0; }
  `;

  constructor(config = {}) {
    super(config);
    this.bus = config.bus;
    this.activeTabId = config.activeTabId || null;
    this.bookmarks = config.bookmarks || [];
    this.historyStore = config.historyStore || null;
    this.isIncognito = config.isIncognito !== false;
    this.selectedSuggestionIndex = -1;
    // Asked each time, so the engine that searches is the one that is named, also after another window changed it.
    this.searchEngine = config.searchEngine || (() => OsBrowserSettingsStore.engineOf(OsBrowserSettingsStore.DEFAULTS));
    this.applyStyles("OsBrowserOmnibox-style", this.constructor.styles);
  }

  async render() {
    this.container = this.el("div", "oba-omnibox-wrap");
    this.omnibox = this.el("div", "oba-omnibox");

    // One combined "site info" icon, like Chrome/Epiphany: the lock is both
    // the TLS status indicator and the entry point to the site's
    // permissions -- not two separate icons. Confirmed against a real
    // Chrome screenshot the user provided (clicking the lock/site-info icon
    // shows connection security AND a contextual permission toggle in one
    // panel).
    this.securityBadge = this.el("div", "oba-security-badge");
    this.securityBadge.dataset.secure = "true";
    this.securityBadge.title = this.t("Connection is secure (HTTPS)");
    this.securityBadge.innerHTML = '<i class="bi bi-lock-fill"></i>';
    this.securityBadge.addEventListener("click", () => this.emit("site-info-requested"));

    this.urlInput = this.el("input", "oba-url-input");
    this.urlInput.type = "text";
    this.urlInput.spellcheck = false;
    this.urlInput.autocomplete = "off";

    this.btnBookmark = this.button("oba-mini-btn", '<i class="bi bi-star"></i>', () => this.emit("bookmark-toggle-requested"));
    this.showTexts();

    this.btnLoginKey = this.button("oba-mini-btn oba-login-key", '<i class="bi bi-key" aria-hidden="true"></i>', () => {
      if (this.btnLoginKey.getAttribute("aria-disabled") !== "true") this.emit("login-key-requested");
    });
    this.btnLoginKey.setAttribute("aria-label", this.t("Saved passwords"));
    this.btnLoginKey.hidden = true;

    this.omniboxActions = this.el("div", "oba-omnibox-actions");
    this.omniboxActions.append(this.btnLoginKey, this.btnBookmark);

    this.omnibox.append(this.securityBadge, this.urlInput, this.omniboxActions);

    this.suggestionsPopover = this.el("div", "oba-suggestions");
    this.container.append(this.omnibox, this.suggestionsPopover);

    this._setupInputListeners();
    this._wireBus();
    return this.container;
  }

  _setupInputListeners() {
    this.urlInput.addEventListener("keydown", (e) => {
      const items = this.currentSuggestions || [];
      // Only plain Up and Down choose a suggestion; with a modifier they belong to the field.
      if (e.key.startsWith("Arrow") && (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey)) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (items.length) {
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex + 1) % items.length;
          this.emit("suggestions-change", { items, selectedIndex: this.selectedSuggestionIndex });
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (items.length) {
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex - 1 + items.length) % items.length;
          this.emit("suggestions-change", { items, selectedIndex: this.selectedSuggestionIndex });
        }
      } else if (e.key === "Enter") {
        // The page gets the keyboard below. A key nobody took goes on to it and presses what has its focus: a form is sent.
        e.preventDefault();
        if (this.selectedSuggestionIndex >= 0 && items[this.selectedSuggestionIndex]) {
          this.submitUrl(items[this.selectedSuggestionIndex].value || "");
        } else {
          this.submitUrl(this.urlInput.value);
        }
        this._setSuggestionsOpen(false);
      } else if (e.key === "Escape") {
        // The first Escape closes the list, the next one brings the page's address back.
        const listOpen = this.suggestionsPopover.dataset.open === "true";
        this._setSuggestionsOpen(false);
        if (!listOpen && this._edited) { this._showAddress(); this.urlInput.select(); }
      }
    });

    this.urlInput.addEventListener("input", () => { this._edited = true; this._handleOmniboxInput(this.urlInput.value); });
    this.urlInput.addEventListener("focus", () => {
      this.showTexts();
      // The window coming back gives the field its focus again: what was selected stays selected.
      if (this._windowLeft) { this._windowLeft = false; return; }
      this.urlInput.select();
    });
    this.urlInput.addEventListener("blur", () => {
      // The field stays the active element when the keyboard went to the page or another window.
      this._windowLeft = document.activeElement === this.urlInput;
      // What a person typed stays, also while they look something up in another window; an address that
      // was held back only for their focus or selection shows now.
      if (!this._edited || !this.urlInput.value.trim()) this._showAddress();
      clearTimeout(this._blurTimer);
      this._blurTimer = setTimeout(() => this._setSuggestionsOpen(false), 150);
    });

    this._ownerDocument = document;
    this._onDocumentClick = (e) => {
      if (!this.container.contains(e.target)) {
        this._setSuggestionsOpen(false);
      }
    };
    this._ownerDocument.addEventListener("click", this._onDocumentClick);
  }

  destroy() {
    clearTimeout(this._blurTimer);
    this._ownerDocument?.removeEventListener("click", this._onDocumentClick);
    super.destroy();
  }

  _setSuggestionsOpen(open) {
    this.suggestionsPopover.dataset.open = String(open);
    this.emit("suggestions-toggle", { open });
  }

  setActiveTab(tabId) {
    if (tabId !== this.activeTabId) this._otherTab = true;
    this.activeTabId = tabId;
    this._renderLoginKey();
  }

  loginKeyState(tabId) {
    return this._loginKeys?.get(tabId) || null;
  }

  /** Per-tab key state from BrowserLoginKey; null forgets the tab. */
  setLoginKey(tabId, state) {
    this._loginKeys ||= new Map();
    if (state) this._loginKeys.set(tabId, state);
    else this._loginKeys.delete(tabId);
    if (tabId === this.activeTabId) this._renderLoginKey();
  }

  _renderLoginKey() {
    const button = this.btnLoginKey;
    if (!button) return;
    const state = this.loginKeyState(this.activeTabId);
    button.hidden = !state || state.pending === true;
    if (button.hidden) return;
    const usable = Boolean(state.saved || state.locked);
    button.setAttribute("aria-disabled", String(!usable));
    button.dataset.saved = String(Boolean(state.saved));
    button.title = usable
      ? this.t("Show saved passwords for this site (Alt+Down in a sign-in field)")
      : this.t("No saved passwords for this site");
  }

  submitUrl(raw) {
    const parsed = this.parseUrlOrSearch(raw);
    this._edited = false;
    if (isAppLink(parsed)) {
      // Mail or Phone opens; the tab and its address stay as they are.
      this._setSuggestionsOpen(false);
      this.urlInput.blur();
      this.emit("app-link", { tabId: this.activeTabId || this.bus?.activeTabId, url: parsed });
      return;
    }
    this._address = parsed;
    this._showAddress();
    this.updateSecurityBadge(parsed);
    const targetTabId = this.activeTabId || this.bus?.activeTabId;
    this.bus?.navigate(targetTabId, parsed);
    this._setSuggestionsOpen(false);
    this.urlInput.blur();
    // The page gets the keyboard, so Space, arrows and its own fields work without a click.
    this.bus?.send?.("focus_active_tab", { tabId: targetTabId });
    this.emit("navigated", { url: parsed, tabId: targetTabId });
  }

  parseUrlOrSearch(input) {
    const trimmed = input.trim();
    // Bang searches (!g, !w, !gh)
    if (/^!g\s+/i.test(trimmed)) return `https://www.google.com/search?q=${encodeURIComponent(trimmed.slice(3).trim())}`;
    if (/^!w\s+/i.test(trimmed)) return `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(trimmed.slice(3).trim())}`;
    if (/^!gh\s+/i.test(trimmed)) return `https://github.com/search?q=${encodeURIComponent(trimmed.slice(4).trim())}`;

    return resolveAddressInput(trimmed, this.searchEngine().url);
  }

  showTexts() {
    if (this.urlInput) this.urlInput.placeholder = this.t("Search with {engine} or enter address", { engine: this.searchEngine().name });
    if (this.btnBookmark) this.btnBookmark.title = this.t("Bookmark this tab (Ctrl+D)");
  }

  _handleOmniboxInput(query) {
    const trimmed = query.trim();
    if (!trimmed) {
      this._setSuggestionsOpen(false);
      this.selectedSuggestionIndex = -1;
      return;
    }

    const matches = [];
    matches.push({
      type: "search",
      text: trimmed,
      hint: this.t("Search with {engine}", { engine: this.searchEngine().name }),
      icon: "search",
      value: trimmed
    });

    const seenUrls = new Set();
    for (const bm of this.bookmarks) {
      if (bm.title.toLowerCase().includes(trimmed.toLowerCase()) || bm.url.toLowerCase().includes(trimmed.toLowerCase())) {
        matches.push({
          type: "bookmark",
          text: bm.title,
          hint: bm.url,
          icon: "star-fill",
          value: bm.url
        });
        seenUrls.add(bm.url);
      }
    }

    // History-based suggestions -- matches Chrome/Firefox/Epiphany all
    // suggesting from browsing history, not just bookmarks. Deduplicated
    // against bookmarks above (a bookmarked, visited page shows once, as
    // a bookmark match) and most-recently-visited first (historyStore's
    // own ordering).
    if (this.historyStore) {
      for (const entry of this.historyStore.search(trimmed, 6)) {
        if (seenUrls.has(entry.url)) continue;
        matches.push({
          type: "history",
          text: entry.title || entry.url,
          hint: entry.url,
          icon: "clock-history",
          value: entry.url
        });
        seenUrls.add(entry.url);
      }
    }

    this.selectedSuggestionIndex = -1;
    this.currentSuggestions = matches.slice(0, 8);
    this._hintHistoryOrigin(trimmed, this.currentSuggestions[1]);
    this.suggestionsPopover.replaceChildren();
    this.emit("suggestions-change", { items: this.currentSuggestions, selectedIndex: -1 });
    this._setSuggestionsOpen(true);
  }

  _hintHistoryOrigin(query, suggestion) {
    if (this.isIncognito || !this.activeTabId || suggestion?.type !== "history") return;
    const prefix = query.toLowerCase().replace(/^https:\/\//, "");
    if (!/^[a-z0-9.-]{3,253}$/.test(prefix)) return;
    let url;
    try { url = new URL(suggestion.value); } catch { return; }
    if (url.protocol !== "https:" || url.username || url.password || !url.hostname.startsWith(prefix)) return;
    const now = performance.now();
    this._recentHints ||= new Map();
    for (const [origin, at] of this._recentHints) {
      if (now - at >= 10_000) this._recentHints.delete(origin);
    }
    if (this._recentHints.size >= 3 || this._recentHints.has(url.origin)) return;
    this._recentHints.set(url.origin, now);
    this.bus?.hintOrigin?.(this.activeTabId, url.origin);
  }

  _updateSelectedSuggestion(items) {
    items.forEach((item, idx) => {
      item.dataset.selected = String(idx === this.selectedSuggestionIndex);
    });
  }

  // `knownSecure`: real TLS validation state from the native "tab:tls"
  // event (true = https with no certificate errors at all), when already
  // known for this URL. Falls back to a plain https:// prefix check only
  // before that event has arrived yet (e.g. mid-navigation) -- confirmed
  // live this was previously the *only* check ever done, showing a secure
  // lock for https sites with invalid/self-signed/expired certificates too.
  updateSecurityBadge(url, knownSecure = null) {
    if (OsBrowserOmnibox.isInternalUrl(url)) {
      this.securityBadge.dataset.secure = "true";
      this.securityBadge.innerHTML = '<i class="bi bi-compass"></i>';
      this.securityBadge.title = this.t("AppMageOS New Tab");
      return;
    }
    // Our error page for this address (offline, the site not answering): a neutral icon, never
    // the certificate warning (errorPageBadge, BrowserNetworkNotice.js).
    const problem = this.pageProblem?.url === url ? errorPageBadge(this.pageProblem.cause) : null;
    if (problem) {
      this.securityBadge.dataset.secure = "neutral";
      this.securityBadge.innerHTML = `<i class="bi bi-${problem.icon}"></i>`;
      this.securityBadge.title = this.t(problem.title);
      return;
    }
    const isHttps = /^https:\/\//i.test(url);
    const secure = knownSecure !== null ? knownSecure : isHttps;
    this.securityBadge.dataset.secure = secure ? "true" : "false";
    this.securityBadge.innerHTML = secure ? `<i class="bi bi-lock-fill"></i>` : (isHttps ? `<i class="bi bi-exclamation-triangle-fill"></i>` : `<i class="bi bi-unlock"></i>`);
    this.securityBadge.title = secure
      ? this.t("Connection is secure (HTTPS)")
      : (isHttps ? this.t("Connection is not fully secure (certificate problem)") : this.t("Insecure connection (HTTP)"));
  }

  /** The active tab's error page, `{ url, cause }` from `tab:load-error`, or null. */
  setPageProblem(problem, knownSecure = null) {
    const had = Boolean(this.pageProblem);
    this.pageProblem = problem?.url ? { url: problem.url, cause: problem.cause || null } : null;
    const url = this._address;
    if ((had || this.pageProblem) && url && !OsBrowserOmnibox.isInternalUrl(url)) this.updateSecurityBadge(url, knownSecure);
  }

  updatePermissionBadge(hasPermissions) {
    this.securityBadge.dataset.hasPermissions = hasPermissions ? "true" : "false";
  }

  // Shared by setValue() and updateSecurityBadge() so both agree on what
  // counts as an internal/local page -- previously only setValue() checked
  // this, so a *later* `tab:tls` event for the real underlying
  // `http://localhost:7070/...` new-tab load (a plain HTTP request, since
  // it's local) would call updateSecurityBadge() directly with that raw
  // URL and secure:false, overwriting the correct neutral compass icon
  // setValue() had just shown with a scary "insecure connection" lock.
  // Confirmed live 2026-08-26: "new page shows as insecure even though its
  // browser's local page."
  static isInternalUrl(url) {
    return isNewTabUrl(url) || /^about:/i.test(url);
  }

  /**
   * Shows the page's address (B-ADDR-6). While a person is in the field the text and the selection
   * are theirs: a redirect or a page changing its address waits until they leave the field unchanged,
   * press Escape or open something. Another tab's address, and a page that moves on while the keyboard
   * is elsewhere, are shown at once: the bar never names another page than the one on the screen for long.
   */
  setValue(url) {
    const internal = OsBrowserOmnibox.isInternalUrl(url);
    this._address = internal ? "" : url || "";
    const inField = document.activeElement === this.urlInput && document.hasFocus();
    if (!inField || this._otherTab) this._showAddress();
    this._otherTab = false;
    if (internal) {
      this.securityBadge.dataset.secure = "true";
      this.securityBadge.innerHTML = '<i class="bi bi-compass"></i>';
      this.securityBadge.title = this.t("AppMageOS New Tab");
      return;
    }
    this.updateSecurityBadge(url);
  }

  _showAddress() {
    this._edited = false;
    if (this._address !== undefined && this.urlInput.value !== this._address) this.urlInput.value = this._address;
  }

  /** For a new tab: ready to type, and what was typed meanwhile is not selected (the next key would replace it). */
  focusForTyping() {
    if (document.activeElement !== this.urlInput) this.urlInput.focus();
    if (!this._edited) this.urlInput.select();
  }

  focusAndSelect() {
    this.urlInput.focus();
    this.urlInput.select();
  }

  _wireBus() {
    this.bus?.on("tab:url", ({ tabId, url }) => {
      if (tabId === this.activeTabId) {
        this.setValue(url);
      }
    });
  }
}
