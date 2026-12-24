// The browser's per-site memory for the preview page, or null when this page has none: a prepared bundle and
// project pages run in an origin of their own, where merely reading `localStorage` throws. Choices are then kept
// for this visit only.
export function pageStorage(scope = globalThis) {
  try { return scope.localStorage ?? null; } catch { return null; }
}
