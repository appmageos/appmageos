/**
 * Keeps this page's copy of a setting in localStorage, for a fast first paint. Writes only when the
 * value changed: WebKit saves and syncs the same value again, and a settings change reaches several
 * pages that each keep the copy.
 */
export function savePageCopy(key, value, storage = globalThis.localStorage) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (storage.getItem?.(key) === text) return false;
  storage.setItem(key, text);
  return true;
}
