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
  constructor(storage) {
    this.storage = storage;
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
    memorySaver: false,
    discardIdleMinutes: 10
  };

  static SEARCH_ENGINES = {
    duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
    google: { label: "Google", url: "https://www.google.com/search?q=" },
    bing: { label: "Bing", url: "https://www.bing.com/search?q=" },
    custom: { label: "Custom…", url: "" }
  };

  get() {
    try {
      return { ...OsBrowserSettingsStore.DEFAULTS, ...JSON.parse(this.storage.getItem(OsBrowserSettingsStore.STORAGE_KEY) || "{}") };
    } catch {
      return { ...OsBrowserSettingsStore.DEFAULTS };
    }
  }

  set(patch) {
    const settings = { ...this.get(), ...patch };
    this.storage.setItem(OsBrowserSettingsStore.STORAGE_KEY, JSON.stringify(settings));
    return settings;
  }

  searchEngineUrl(settings = this.get()) {
    if (settings.searchEngine === "custom") {
      return settings.searchEngineCustomUrl || OsBrowserSettingsStore.SEARCH_ENGINES.duckduckgo.url;
    }
    return OsBrowserSettingsStore.SEARCH_ENGINES[settings.searchEngine]?.url || OsBrowserSettingsStore.SEARCH_ENGINES.duckduckgo.url;
  }
}

/**
 * Turns what a person typed into an address to load: the one resolver the
 * address bar and the new-tab page share. Rules B-ADDR-1..4 in
 * docs/usage.md.
 */
const SCHEME = /^(https?:\/\/|about:|file:\/\/)/i;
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
  if (SCHEME.test(trimmed)) return trimmed;
  if (!/\s/.test(trimmed)) {
    if (LOCAL.some((pattern) => pattern.test(trimmed))) return `http://${trimmed}`;
    if (DOMAIN.test(trimmed)) return `https://${trimmed}`;
  }
  return `${searchPrefix}${encodeURIComponent(trimmed)}`;
}
