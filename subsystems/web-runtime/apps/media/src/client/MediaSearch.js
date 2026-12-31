export const SEARCHABLE_VIEWS = ["music", "video", "radio", "playlists"];
export const normalizeSearch = query => String(query || "").trim();
export function filterMediaRecords(records, query, fields) {
  const needle = normalizeSearch(query).toLowerCase();
  return needle ? records.filter(record => fields.some(field => String(record[field] || "").toLowerCase().includes(needle))) : records;
}
/** A text in the person's language; its values are put in as they are, so escape the result for HTML. */
export const mediaText = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
/** What the library stores for "not known" is ours and is translated for display; any other name is left alone by a language change. */
const FILLERS = new Set(["", "Unknown", "Unknown Artist", "Unknown Album", "General"]);
export const nameMark = value => FILLERS.has(String(value ?? "")) ? "" : "data-i18n-skip";

/** In place of a list that did not come, with Try again. It never claims that the list is empty. */
export const listProblemHtml = () => `
  <div class="media-empty-view" role="alert">
    <i class="bi bi-exclamation-circle" aria-hidden="true"></i>
    <h3>${escapeMediaText(mediaText("This list could not be loaded."))}</h3>
    <button type="button" class="media-btn media-btn-ghost media-btn-view-retry">${escapeMediaText(mediaText("Try again"))}</button>
  </div>`;
export const escapeMediaText = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

// docs/usage.md "Untrusted text and pictures" S2: only web, OS file-stream and raster data pictures load.
const RASTER_DATA_IMAGE = /^data:image\/(?:png|jpe?g|webp|gif|bmp);base64,[a-z0-9+/=]+$/iu;
export function safeMediaImageUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (RASTER_DATA_IMAGE.test(raw)) return raw;
  if (raw.length > 4096) return "";
  if (raw.startsWith("/api/files/stream?")) return raw;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch { return ""; }
}

/** An escaped <img> for a picture address, or "" when the address is not allowed (S2/S3). */
export function mediaImageHtml(value, { className = "", alt = "", fallback = false } = {}) {
  const src = safeMediaImageUrl(value);
  if (!src) return "";
  const cls = className ? ` class="${escapeMediaText(className)}"` : "";
  const onError = fallback ? ' data-img-fallback="remove"' : "";
  return `<img src="${escapeMediaText(src)}"${cls} alt="${escapeMediaText(alt)}" loading="lazy" referrerpolicy="no-referrer"${onError}>`;
}

export async function readMediaRpc(view, request, method, input) {
  const result = await view.appClient.rpc(method, input);
  if (view._destroyed || request !== view._request) throw Object.assign(new Error("Superseded Media request"), { code: "STALE_VIEW" });
  return result;
}

/** How many records one request asks for; a library of any size arrives in pages of this. */
export const MEDIA_PAGE = 500;

/**
 * Every record a library query has, page by page: `onPage(all, done)` runs after each page, so the first one can be
 * shown while the rest arrive. A record the library moved between two pages is not listed twice.
 * When a page fails, the error carries `rest`: given back as `from`, it goes on with that page.
 */
export async function readAllMedia(read, method, input = {}, onPage = () => {}, from = null) {
  const all = from?.all || [];
  const keyOf = (record) => record?.id ?? JSON.stringify(record);
  const seen = new Set(all.map(keyOf));
  for (let offset = from?.offset || 0; ; offset += MEDIA_PAGE) {
    let page;
    try { page = await read(method, { ...input, limit: MEDIA_PAGE, offset }) || []; }
    catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rest: { all, offset } }); }
    const before = all.length;
    for (const record of page) {
      const key = keyOf(record);
      if (!seen.has(key)) { seen.add(key); all.push(record); }
    }
    // Nothing new on a full page: never ask for ever.
    const done = page.length < MEDIA_PAGE || all.length === before;
    onPage(all, done);
    if (done) return all;
  }
}

/** What MediaRpc.getSongs is asked for the songs of an album, artist or genre, or for all, in the order they play. */
export function songsOf(kind, name, artist) {
  if (kind === "songs") return {};
  return { [kind]: name, ...(kind === "album" && artist ? { artist } : {}), sort: "album" };
}
