export const SEARCHABLE_VIEWS = ["music", "video", "radio", "playlists"];
export const normalizeSearch = query => String(query || "").trim();
export function filterMediaRecords(records, query, fields) {
  const needle = normalizeSearch(query).toLowerCase();
  return needle ? records.filter(record => fields.some(field => String(record[field] || "").toLowerCase().includes(needle))) : records;
}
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
