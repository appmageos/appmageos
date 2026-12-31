import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { BrowserProfileStorage } from "../BrowserProfileStorage.js";
import { siteOf, whenHandedOver } from "../BrowserNewTabContent.js";
import { starterIcon } from "../BrowserStarterIcons.js";
import { OsBrowserSettingsStore, resolveAddressInput } from "../OsBrowserSettingsStore.js";

const DEFAULT_DIALS = [
  { title: "AppMage OS", url: "https://os.appmage.online" },
  { title: "GitHub", url: "https://github.com" },
  { title: "DuckDuckGo", url: "https://duckduckgo.com" },
  { title: "Wikipedia", url: "https://wikipedia.org" },
  { title: "Hacker News", url: "https://news.ycombinator.com" },
  { title: "Reddit", url: "https://reddit.com" }
];

const MAX_MOST_VISITED = 8;

/**
 * AppMageOS Dynamic Themed New Tab Start Page
 * Adapts dynamically to system colors, provides customizable quick dials with real favicons,
 * direct web navigation, and instant search.
 */
export class OsBrowserNewTab extends DesktopComponentBase {
  static styles = `
    .oba-newtab-root { display: flex; flex-direction: column; align-items: center; justify-content: flex-start; inline-size: 100%; block-size: 100%; min-block-size: 100vh; padding: 48px 24px 32px; box-sizing: border-box; overflow-y: auto; background: var(--os-surface-0, var(--bs-body-bg, #101216)); color: var(--os-text-primary, var(--bs-body-color, #ffffff)); font-family: var(--os-font-sans, system-ui, -apple-system, sans-serif); }
    .oba-newtab-hero { display: flex; flex-direction: column; align-items: center; gap: 12px; margin-block-end: 32px; text-align: center; }
    .oba-newtab-logo { inline-size: 64px; block-size: 64px; border-radius: var(--os-radius-md); background: linear-gradient(135deg, var(--os-accent, #6366f1) 0%, var(--os-accent) 100%); display: grid; place-items: center; font-size: calc(var(--os-text-base) * 2.286); color: var(--os-on-color); box-shadow: 0 8px 24px color-mix(in srgb, var(--os-accent) 35%, transparent); }
    .oba-newtab-title { font-size: calc(var(--os-text-base) * 1.857); font-weight: 700; letter-spacing: -0.5px; margin: 0; color: var(--os-text-primary, inherit); }
    .oba-newtab-subtitle { font-size: var(--os-text-base); color: var(--os-text-secondary, rgba(255,255,255,0.6)); margin: 0; }

    /* Search Box */
    .oba-newtab-search-wrap { inline-size: 100%; max-inline-size: 620px; display: flex; align-items: center; gap: 10px; padding: 6px 14px; border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius: var(--os-radius-lg); background: var(--os-surface-1, rgba(255,255,255,0.05)); box-shadow: var(--os-shadow-md, 0 4px 16px rgba(0,0,0,0.25)); transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard); margin-block-end: 36px; -webkit-app-region: no-drag; }
    .oba-newtab-search-wrap:focus-within { border-color: var(--os-accent, #6366f1); box-shadow: 0 0 0 3px color-mix(in srgb, var(--os-accent) 25%, transparent); background: var(--os-surface-2, rgba(255,255,255,0.08)); }
    .oba-newtab-engine-btn { border: 0; background: transparent; color: var(--os-accent, #6366f1); font-size: var(--os-button-size); display: grid; place-items: center; padding: 4px; }
    .oba-newtab-search-input { flex: 1; min-inline-size: 0; border: 0; background: transparent; color: var(--os-text-primary, inherit); font-size: var(--os-field-size); outline: none; padding: 6px 0; font-family: inherit; }
    .oba-newtab-search-input::placeholder { color: var(--os-text-muted, rgba(255,255,255,0.4)); }
    .oba-newtab-search-submit { border: 0; background: var(--os-accent, #6366f1); color: var(--os-on-color); width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center; cursor: pointer; transition: transform var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
    .oba-newtab-search-submit:hover { transform: scale(1.06); }

    /* Quick Dials Grid */
    .oba-newtab-grid-header { inline-size: 100%; max-inline-size: 720px; display: flex; justify-content: space-between; align-items: center; margin-block-end: 14px; }
    .oba-newtab-grid-title { font-size: var(--os-text-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--os-text-muted, rgba(255,255,255,0.45)); margin: 0; }
    .oba-newtab-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 14px; inline-size: 100%; max-inline-size: 720px; margin-block-end: 40px; }
    .oba-dial-item { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 14px 8px; border: var(--os-border-width, 1px) solid transparent; border-radius: var(--os-radius-md, 12px); background: var(--os-surface-1, rgba(255,255,255,0.04)); cursor: pointer; transition: transform var(--os-motion-duration-fast), background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast); text-decoration: none; color: inherit; -webkit-app-region: no-drag; position: relative; }
    .oba-dial-item:hover { transform: translateY(-3px); background: var(--os-surface-2, rgba(255,255,255,0.08)); border-color: var(--os-border-color, rgba(255,255,255,0.12)); box-shadow: var(--os-shadow-sm, 0 4px 12px rgba(0,0,0,0.2)); color: inherit; }
    .oba-dial-icon-wrap { inline-size: 48px; block-size: 48px; border-radius: var(--os-radius-md); background: var(--os-surface-2, rgba(255,255,255,0.08)); display: grid; place-items: center; font-size: calc(var(--os-text-base) * 1.571); color: var(--os-accent, #6366f1); overflow: hidden; }
    .oba-dial-icon-img { inline-size: 28px; block-size: 28px; object-fit: contain; }
    .oba-dial-letter { inline-size: 100%; block-size: 100%; border-radius: inherit; display: grid; place-items: center; font-weight: 600; background: hsl(var(--dial-hue) 45% 38%); color: var(--os-on-color); }
    .oba-dial-title { font-size: var(--os-text-xs); font-weight: 500; text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-inline-size: 90px; }
    .oba-dial-remove { position: absolute; inset-block-start: 4px; inset-inline-end: 4px; inline-size: 18px; block-size: 18px; border-radius: 50%; background: color-mix(in srgb, var(--os-scrim-color) 60%, transparent); color: color-mix(in srgb, var(--os-on-color) 70%, transparent); display: none; place-items: center; font-size: calc(var(--os-text-base) * 0.714); border: 0; cursor: pointer; }
    .oba-dial-item:hover .oba-dial-remove { display: grid; }
    .oba-dial-remove:hover { background: var(--os-danger); color: var(--os-on-color); }

    /* Footer badge */
    .oba-newtab-footer { margin-block-start: auto; display: flex; align-items: center; gap: 8px; font-size: calc(var(--os-text-base) * 0.821); color: var(--os-text-muted, rgba(255,255,255,0.4)); }
  `;

  constructor(config = {}) {
    super(config);
    this.bus = config.bus;
    this.tabId = config.tabId;
    const params = new URLSearchParams(window.location.search);
    const profileId = params.get("browserProfileId") ?? "default", incognito = params.get("incognito") === "true";
    this.profileStorage = new BrowserProfileStorage({ profileId, incognito });
    this.content = null; // what the window hands over (BrowserNewTabContent.js)
    this.dials = [];
    this.applyStyles("OsBrowserNewTab-style", this.constructor.styles);
  }

  // Chrome-style "Most Visited": auto-derived from real browsing history,
  // grouped by origin (so 20 visits across different Gmail threads counts
  // as one tile, not 20), ranked by total visit count. Chrome itself has no
  // manual "add a shortcut" affordance -- confirmed live 2026-08-27 that
  // ours did too, plus its own "Add Shortcut" button didn't even work.
  // Falls back to a small curated default set only when history is empty
  // (a fresh profile / just-cleared history), same as Chrome's own
  // first-run tiles. A tile can still be dismissed (the same per-item X
  // Chrome's grid has); dismissals are remembered by origin so they don't
  // reappear the next time this page loads.
  _loadDials() {
    const hidden = new Set([...this._loadHiddenOrigins()].map((domain) => domain.replace(/^www\./u, "")));
    const visible = (dials) => dials.filter((dial) => !hidden.has(siteOf(dial.url)));
    const visited = visible(this.content?.dials ?? []);
    return visited.length ? visited.slice(0, MAX_MOST_VISITED) : visible(DEFAULT_DIALS);
  }

  /**
   * A tile's icon comes only from this profile's own store, else it is the one the app brings for
   * the sites it offers itself. Never an icon service on the internet (that told a third party every
   * site in Most Visited, and showed nothing offline). No icon at all: the site's first letter.
   */
  _dialIcon(dial) {
    return dial.icon || starterIcon(dial.url);
  }

  /** The first letter of the site on a colour that is always the same for it; a globe when its name has none we can show. */
  _letterTile(domain) {
    const name = domain.replace(/^www\./u, ""), letter = name.startsWith("xn--") ? "" : name.match(/[\p{L}\p{N}]/u)?.[0];
    if (!letter) return this.el("i", "bi bi-globe");
    const tile = this.el("span", "oba-dial-letter", { name: letter.toLocaleUpperCase() });
    tile.setAttribute("aria-hidden", "true");
    tile.style.setProperty("--dial-hue", String([...name].reduce((sum, one) => (sum * 31 + one.codePointAt(0)) % 360, 7)));
    return tile;
  }

  _loadHiddenOrigins() {
    try {
      return new Set(JSON.parse(this.profileStorage.getItem("appmage.browser.newtab_hidden") || "[]"));
    } catch {
      return new Set();
    }
  }

  _hideDial(domain) {
    const hidden = this._loadHiddenOrigins();
    hidden.add(domain);
    try {
      this.profileStorage.setItem("appmage.browser.newtab_hidden", JSON.stringify([...hidden]));
    } catch {}
  }

  async render() {
    document.title = this.t("New Tab");
    this.container = this.el("div", "oba-newtab-root");

    // Hero Branding
    const hero = this.el("div", "oba-newtab-hero");
    const logo = this.el("div", "oba-newtab-logo");
    logo.innerHTML = `<i class="bi bi-compass"></i>`;
    this.heroTitle = this.el("h1", "oba-newtab-title", this._getGreeting());
    this.heroSubtitle = this.el("p", "oba-newtab-subtitle", this.t("Where would you like to go today?"));
    hero.append(logo, this.heroTitle, this.heroSubtitle);

    // Search Box
    const searchWrap = this.el("form", "oba-newtab-search-wrap");
    searchWrap.addEventListener("submit", (e) => {
      e.preventDefault();
      this._submitSearch();
    });

    const engineBtn = this.el("div", "oba-newtab-engine-btn");
    engineBtn.innerHTML = `<i class="bi bi-search"></i>`;

    this.searchInput = this.el("input", "oba-newtab-search-input");
    this.searchInput.placeholder = this.t("Search the web or enter URL…");
    this.searchInput.autofocus = true;

    const submitBtn = this.el("button", "oba-newtab-search-submit");
    submitBtn.type = "submit";
    submitBtn.innerHTML = `<i class="bi bi-arrow-right-short" style="font-size: calc(var(--os-text-base) * 1.571);"></i>`;

    searchWrap.append(engineBtn, this.searchInput, submitBtn);

    // Quick Dials Header
    const gridHeader = this.el("div", "oba-newtab-grid-header");
    this.gridTitle = this.el("h2", "oba-newtab-grid-title", this.t("Most Visited"));
    gridHeader.append(this.gridTitle);

    // Quick Dials Grid
    this.grid = this.el("div", "oba-newtab-grid");
    this._onVisible = () => this._showDials(document.hidden);
    document.addEventListener("visibilitychange", this._onVisible);
    // Again each time: a site's icon can arrive, or the history be deleted, while this page is open.
    this._stopContent = whenHandedOver((content) => { this.content = content; this._shown = false; this._showDials(document.hidden); });
    // Empty for a moment rather than other sites first.
    this._contentWait = setTimeout(() => { this.content ??= {}; this._showDials(document.hidden); }, 1500);

    // Privacy footer
    this.footer = this.el("div", "oba-newtab-footer");
    this.footer.innerHTML = `<i class="bi bi-shield-check"></i> ${this.t("AppMageOS WebKit Native Runtime • Hardware Accelerated")}`;

    this.container.append(hero, searchWrap, gridHeader, this.grid, this.footer);
    return this.container;
  }

  _showDials(hidden) {
    if (hidden || this._shown || !this.content) return;
    this._shown = true;
    this.dials = this._loadDials();
    this._renderGrid();
  }

  destroy() {
    document.removeEventListener("visibilitychange", this._onVisible);
    this._stopContent?.();
    clearTimeout(this._contentWait);
    super.destroy();
  }

  onLanguageChanged(language, dir) {
    if (!this.container) return;
    if (this.heroTitle) this.heroTitle.textContent = this._getGreeting();
    if (this.heroSubtitle) this.heroSubtitle.textContent = this.t("Where would you like to go today?");
    if (this.searchInput) this.searchInput.placeholder = this.t("Search the web or enter URL…");
    if (this.gridTitle) this.gridTitle.textContent = this.t("Most Visited");
    if (this.footer) this.footer.innerHTML = `<i class="bi bi-shield-check"></i> ${this.t("AppMageOS WebKit Native Runtime • Hardware Accelerated")}`;
    this._renderGrid();
    if (this.tx) {
      this.tx.applyTranslations(this.container);
    }
  }

  _renderGrid() {
    this.grid.innerHTML = "";
    for (let i = 0; i < this.dials.length; i++) {
      const dial = this.dials[i];
      const item = this.el("a", "oba-dial-item");
      item.href = dial.url;

      const domain = this._extractDomain(dial.url);
      const faviconUrl = this._dialIcon(dial);

      const iconWrap = this.el("div", "oba-dial-icon-wrap");
      if (faviconUrl) {
        const img = this.el("img", "oba-dial-icon-img");
        img.src = faviconUrl;
        img.alt = "";
        img.onerror = () => {
          img.replaceWith(this._letterTile(domain));
        };
        iconWrap.appendChild(img);
      } else {
        iconWrap.append(this._letterTile(domain));
      }

      const dialTitle = this.el("span", "oba-dial-title", { name: dial.title });

      const removeBtn = this.el("button", "oba-dial-remove");
      removeBtn.type = "button";
      removeBtn.innerHTML = `<i class="bi bi-x"></i>`;
      removeBtn.title = this.t("Remove");
      removeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this._hideDial(domain || dial.title);
        this.dials.splice(i, 1);
        this._renderGrid();
      });

      item.append(iconWrap, dialTitle, removeBtn);

      item.addEventListener("click", (e) => {
        e.preventDefault();
        this._navigateTo(dial.url);
      });

      this.grid.appendChild(item);
    }
  }

  _extractDomain(rawUrl) {
    try {
      const u = new URL(rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`);
      return u.hostname;
    } catch {}
    return "";
  }

  _getGreeting() {
    const hour = new Date().getHours();
    if (hour < 12) return this.t("Good morning");
    if (hour < 18) return this.t("Good afternoon");
    return this.t("Good evening");
  }

  _navigateTo(target) {
    const parsed = this._parseUrlOrSearch(target);
    window.location.href = parsed;
  }

  _submitSearch() {
    const query = this.searchInput.value.trim();
    if (!query) return;
    this._navigateTo(query);
  }

  _parseUrlOrSearch(input) {
    return resolveAddressInput(input, this.content?.search ?? OsBrowserSettingsStore.engineOf(OsBrowserSettingsStore.DEFAULTS).url);
  }

}
