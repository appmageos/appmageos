/** Persisted pane widths are untrusted: corrupt, out-of-range or unavailable storage falls back to the default. */
export function readPaneWidth(storage, key, fallback, min, max) {
  try {
    const value = Number.parseInt(storage?.getItem(key) ?? "", 10);
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  } catch {
    return fallback;
  }
}

export function writePaneWidth(storage, key, width) {
  try { storage?.setItem(key, String(Math.round(width))); } catch { /* storage may be unavailable; the width simply is not remembered */ }
}
