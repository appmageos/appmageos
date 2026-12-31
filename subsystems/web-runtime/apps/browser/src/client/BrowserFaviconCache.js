/**
 * Per-origin favicon cache in the window's profile storage.
 *
 * The storage is the window's BrowserProfileStorage, so each profile has its own
 * cache and a private window keeps it in memory only. A cached icon is shown at
 * once when a tab, history entry or New Tab tile opens that origin again, before
 * the page has loaded. Only small PNG data URLs are kept, and only for a bounded
 * number of origins; `fit` makes a larger icon small enough once, before it is stored.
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

  /** The icon as it can be stored: itself when it is small enough, else drawn at 64 px or less. Null when it can't be. */
  static async fit(icon, doc = globalThis.document) {
    if (BrowserFaviconCache.accepts(icon)) return icon;
    if (typeof icon !== "string" || !icon.startsWith("data:image/png;base64,")) return null;
    try {
      const image = doc.createElement("img");
      await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error("not an image")); image.src = icon; });
      const longest = Math.max(image.naturalWidth, image.naturalHeight);
      // A picture full of detail can still be too large at 64 px.
      for (const side of [64, 48, 32]) {
        const scale = Math.min(1, side / longest), canvas = doc.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const small = canvas.toDataURL("image/png");
        if (BrowserFaviconCache.accepts(small)) return small;
      }
    } catch { /* no icon rather than a broken one */ }
    return null;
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
    const icons = this.#read();
    if (BrowserFaviconCache.accepts(icons[origin])) return icons[origin];
    // An address that leads on to the same site (http to https, wikipedia.org to www.wikipedia.org) has its icon there.
    const site = (address) => new URL(address).host.replace(/^www\./u, "");
    const same = Object.keys(icons).findLast((other) => BrowserFaviconCache.origin(other) && site(other) === site(origin) && BrowserFaviconCache.accepts(icons[other]));
    return same ? icons[same] : null;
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
