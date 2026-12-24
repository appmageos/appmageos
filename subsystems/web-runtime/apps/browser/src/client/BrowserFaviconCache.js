/**
 * Per-origin favicon cache in the window's profile storage.
 *
 * The storage is the window's BrowserProfileStorage, so each profile has its own
 * cache and a private window keeps it in memory only. A cached icon is shown at
 * once when a tab, history entry or New Tab tile opens that origin again, before
 * the page has loaded. Only small PNG data URLs are kept, and only for a bounded
 * number of origins.
 */
export class BrowserFaviconCache {
  static STORAGE_KEY = "appmage.browser.favicons";
  static MAX_ORIGINS = 150;
  static MAX_BYTES = 16384;

  constructor(storage) {
    this.storage = storage;
  }

  static origin(url) {
    try {
      const parsed = new URL(String(url || ""));
      return /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
    } catch {
      return null;
    }
  }

  static accepts(icon) {
    return typeof icon === "string" && icon.length <= BrowserFaviconCache.MAX_BYTES &&
      /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(icon);
  }

  #read() {
    try {
      const value = JSON.parse(this.storage.getItem(BrowserFaviconCache.STORAGE_KEY) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  get(url) {
    const origin = BrowserFaviconCache.origin(url);
    if (!origin) return null;
    const icon = this.#read()[origin];
    return BrowserFaviconCache.accepts(icon) ? icon : null;
  }

  /** Returns true when the icon was stored for the URL's origin. */
  set(url, icon) {
    const origin = BrowserFaviconCache.origin(url);
    if (!origin || !BrowserFaviconCache.accepts(icon)) return false;
    const icons = this.#read();
    if (icons[origin] === icon) return true;
    delete icons[origin];
    icons[origin] = icon;
    // Insertion order is recency: drop the oldest origins first.
    const origins = Object.keys(icons);
    for (const stale of origins.slice(0, Math.max(0, origins.length - BrowserFaviconCache.MAX_ORIGINS))) delete icons[stale];
    try {
      this.storage.setItem(BrowserFaviconCache.STORAGE_KEY, JSON.stringify(icons));
      return true;
    } catch {
      return false;
    }
  }

  /** Drops the icons of sites whose visits were removed, except those still in history. */
  forget(removedUrls, keptUrls = []) {
    const kept = new Set(keptUrls.map(BrowserFaviconCache.origin));
    const icons = this.#read();
    for (const origin of removedUrls.map(BrowserFaviconCache.origin)) if (origin && !kept.has(origin)) delete icons[origin];
    try { this.storage.setItem(BrowserFaviconCache.STORAGE_KEY, JSON.stringify(icons)); } catch {}
  }

  clear() {
    try { this.storage.removeItem(BrowserFaviconCache.STORAGE_KEY); } catch {}
  }
}
