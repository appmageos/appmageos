// Why something did not play, for the line Media shows (docs/usage.md, "When something doesn't play").

const NETWORK = /^https?:\/\//iu;

/** Same file, station or address, whether it is the list's item or the resolved track. */
export function sourceOf(item) {
  if (typeof item === "string") return item;
  return item?.sourceUri || item?.source_uri || item?.url_resolved || item?.url || item?.resource_path || item?.uri || item?.path || item?.streamUrl || "";
}

export const isNetworkSource = item => NETWORK.test(sourceOf(item)) || item?.sourceType === "radio";

/** "missing", "empty" or "nested" (a playlist), "unsupported", "network" or "unknown". The decoder names its error by domain and code, so its text,
 *  which is in the system's language, is not read. */
export function failureKind(error, item) {
  if (error?.code === "TARGET_NOT_FOUND") return "missing";
  if (error?.code === "PLAYLIST_EMPTY") return "empty";
  if (error?.code === "PLAYLIST_NESTED") return "nested";
  const text = String(error?.message || "");
  const mediaCode = error?.mediaErrorCode; // 2 network, 3 decode, 4 not supported (MediaError)
  if (/gst-stream-error/u.test(text) || /gst-core-error-quark.*\(12\)$/u.test(text) || mediaCode === 3) return "unsupported";
  if (isNetworkSource(item)) return "network";
  if (/gst-resource-error-quark.*\(3\)$/u.test(text)) return "missing";
  return mediaCode === 4 ? "unsupported" : "unknown";
}

export function failureTitle(item) {
  if (item?.title || item?.name) return String(item.title || item.name);
  const source = sourceOf(item).split(/[?#]/u)[0].replace(/\/+$/u, "").split("/").pop() || "";
  try { return decodeURIComponent(source); } catch { return source; }
}
