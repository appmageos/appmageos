/**
 * Owns browser-level settings (homepage, default search engine, downloads
 * location, default zoom, restore-tabs-on-startup) -- persistence, defaults,
 * and the small bits of derived logic (which search-engine URL to actually
 * use). Deliberately just data + derivation, no DOM/panel/RPC concerns: those
 * stay in OsBrowserApp, which composes this rather than owning the fields
 * and methods itself. Previously these lived as static fields and one-off
 * methods directly on OsBrowserApp, which was already carrying tab
 * lifecycle, menus, permissions, and every panel's orchestration -- one more
 * unrelated responsibility piled onto that same class.
 */
export class OsBrowserSettingsStore {
  /** `inherited`: the profile's own storage, for a private window. Its choices apply there; changes stay in memory. */
  constructor(storage, inherited = null) {
    this.storage = storage;
    this.inherited = inherited;
  }

  static STORAGE_KEY = "appmage.browser.settings";

  static DEFAULTS = {
    homepage: "about:newtab",
    searchEngine: "google",
    searchEngineCustomUrl: "",
    downloadsDir: "",
    restoreTabsOnStartup: true,
    defaultZoom: 1,
    trackingPreventionEnabled: true,
    spellCheck: true,
    memorySaver: false,
    discardIdleMinutes: 10
  };

  static SEARCH_ENGINES = {
    duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
    google: { label: "Google", url: "https://www.google.com/search?q=" },
    bing: { label: "Bing", url: "https://www.bing.com/search?q=" },
    custom: { label: "Custom…", url: "" }
  };

  static #read(storage) {
    try {
      return JSON.parse(storage?.getItem(OsBrowserSettingsStore.STORAGE_KEY) || "{}") || {};
    } catch {
      return {};
    }
  }

  get() {
    return { ...OsBrowserSettingsStore.DEFAULTS, ...OsBrowserSettingsStore.#read(this.inherited), ...OsBrowserSettingsStore.#read(this.storage) };
  }

  set(patch) {
    const settings = { ...this.get(), ...patch };
    this.storage.setItem(OsBrowserSettingsStore.STORAGE_KEY, JSON.stringify(settings));
    return settings;
  }

  /**
   * The engine that searches, `{ name, url }` (B-ADDR-4): every place that searches or names an
   * engine takes both from here. A custom address is named by its site; without one, DuckDuckGo is used.
   */
  static engineOf(settings) {
    const engines = OsBrowserSettingsStore.SEARCH_ENGINES;
    const custom = settings.searchEngine === "custom" ? String(settings.searchEngineCustomUrl || "").trim() : "";
    if (custom) {
      try { return { name: new URL(custom).host || custom, url: custom }; } catch { /* not an address: the engine below */ }
    }
    const engine = settings.searchEngine !== "custom" && Object.hasOwn(engines, settings.searchEngine) ? engines[settings.searchEngine] : engines.duckduckgo;
    return { name: engine.label, url: engine.url };
  }

  searchEngine(settings = this.get()) {
    return OsBrowserSettingsStore.engineOf(settings);
  }
}

/**
 * Turns what a person typed into an address to load: the one resolver the
 * address bar and the new-tab page share. Rules B-ADDR-1..5 in
 * docs/usage.md.
 */
const SCHEME = /^(https?:\/\/|about:|file:\/\/)/i;
// B-ADDR-5: a mail or phone address, as a link on a page would carry it.
const MAIL_OR_PHONE = /^(mailto|tel|sips?):\S/i;
const PORT_PATH = "(:[0-9]{1,5})?([/?#].*)?$";
// B-ADDR-2: names and addresses that only make sense on this machine or the
// local network, where servers rarely have certificates.
const LOCAL = [
  new RegExp(`^localhost${PORT_PATH}`, "i"),
  new RegExp(`^([a-z0-9-]+\\.)+localhost${PORT_PATH}`, "i"),
  new RegExp(`^([0-9]{1,3}\\.){3}[0-9]{1,3}${PORT_PATH}`),
  new RegExp(`^\\[[0-9a-f:.]+\\]${PORT_PATH}`, "i")
];
const DOMAIN = new RegExp(`^[a-z0-9-]+(\\.[a-z0-9-]+)+${PORT_PATH}`, "i");

export function resolveAddressInput(input, searchPrefix) {
  const trimmed = String(input || "").trim();
  if (!trimmed) return "";
  if (SCHEME.test(trimmed) || MAIL_OR_PHONE.test(trimmed)) return trimmed;
  if (!/\s/.test(trimmed)) {
    if (LOCAL.some((pattern) => pattern.test(trimmed))) return `http://${trimmed}`;
    if (DOMAIN.test(trimmed)) return `https://${trimmed}`;
  }
  return `${searchPrefix}${encodeURIComponent(trimmed)}`;
}

/** `input` as an address, or "" when it is words to search for: for places that keep an address, like a bookmark. */
export function addressOf(input) {
  const address = resolveAddressInput(input, "\0");
  return address.startsWith("\0") ? "" : address;
}
