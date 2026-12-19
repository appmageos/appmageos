/*
 * Declared-icon fallback for sites WebKit gives no favicon for.
 *
 * WebKit's favicon database never accepts SVG icons, so a site that declares only
 * `<link rel="icon" type="image/svg+xml">` shows no icon. When WebKit reports none
 * after a load, the shell (browser_favicon.rs) runs this file in the tab's private
 * script world (PAGE_WORLD): the page cannot see or call it. It is not a module
 * and is never loaded by the Browser chrome.
 *
 * - Reads the page's declared icon links; prefers the best raster icon, then an
 *   apple-touch-icon, then SVG.
 * - Loads the icon as an image (`<img>`), never as a document, so an SVG's scripts
 *   never run. The load goes through the tab's own network session, so it carries
 *   that profile's state only (private windows: their in-memory session).
 *   Cross-origin icons are requested without credentials and need CORS.
 * - Draws it on a small canvas and returns a PNG data URL. Each image has a time
 *   limit; only a few candidates are tried; the result is size-capped.
 */
const appmagePageFavicon = async (doc, win, { size = 32, timeoutMs = 2500, maxCandidates = 3, maxBytes = 65536 } = {}) => {
  const rasterType = /^image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp|bmp)$/i;
  const svgType = /^image\/svg\+xml$/i;
  const largestSide = sizes => {
    const text = String(sizes || "").toLowerCase();
    if (/\bany\b/.test(text)) return 0;
    return Math.max(0, ...text.split(/\s+/).map(token => Number(/^(\d+)x\d+$/.exec(token)?.[1] || 0)));
  };
  // Smallest icon that is at least `size`; then unknown sizes; then the largest smaller one.
  const fit = px => (px >= size ? px : px === 0 ? 10_000 : 100_000 - px);
  let pageOrigin = null;
  try { pageOrigin = new URL(String(win.location.href)).origin; } catch {}

  const candidates = [];
  for (const link of doc.querySelectorAll("link[rel][href]")) {
    const rel = String(link.getAttribute("rel") || "").toLowerCase().split(/\s+/);
    const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    if (!rel.includes("icon") && !touch) continue;
    let url;
    try { url = new URL(String(link.getAttribute("href") || ""), doc.baseURI); } catch { continue; }
    if (!/^(https?:|data:image\/)/i.test(url.href)) continue;
    const type = String(link.getAttribute("type") || "").trim();
    const svg = svgType.test(type) || /\.svgz?$/i.test(url.pathname) || /^data:image\/svg\+xml[;,]/i.test(url.href);
    if (!svg && type && !rasterType.test(type)) continue;
    candidates.push({ href: url.href, svg, rank: svg ? 2 : touch ? 1 : 0, fit: fit(largestSide(link.getAttribute("sizes"))), order: candidates.length });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.fit - b.fit || a.order - b.order);

  const load = href => new Promise(resolve => {
    const img = doc.createElement("img");
    let timer = null;
    const finish = value => {
      if (timer === null) return;
      win.clearTimeout(timer);
      timer = null;
      img.onload = img.onerror = null;
      resolve(value);
    };
    timer = win.setTimeout(() => { finish(null); try { img.src = ""; } catch {} }, timeoutMs);
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    if (!href.startsWith("data:")) {
      try { if (new URL(href).origin !== pageOrigin) img.crossOrigin = "anonymous"; } catch {}
    }
    img.decoding = "async";
    img.src = href;
  });

  const rasterise = img => {
    try {
      // An SVG without intrinsic dimensions reports 0: draw it to the square.
      const width = Number(img.naturalWidth) || size;
      const height = Number(img.naturalHeight) || size;
      const scale = Math.min(size / width, size / height);
      const drawWidth = Math.max(1, Math.round(width * scale));
      const drawHeight = Math.max(1, Math.round(height * scale));
      const canvas = doc.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(img, Math.floor((size - drawWidth) / 2), Math.floor((size - drawHeight) / 2), drawWidth, drawHeight);
      // Throws for a cross-origin image served without CORS (a tainted canvas).
      const dataUrl = String(canvas.toDataURL("image/png"));
      return dataUrl.startsWith("data:image/png;base64,") && dataUrl.length <= maxBytes ? dataUrl : null;
    } catch {
      return null;
    }
  };

  for (const candidate of candidates.slice(0, maxCandidates)) {
    const img = await load(candidate.href);
    const faviconUrl = img && rasterise(img);
    if (faviconUrl) return { faviconUrl, source: candidate.href, svg: candidate.svg };
  }
  return null;
};
