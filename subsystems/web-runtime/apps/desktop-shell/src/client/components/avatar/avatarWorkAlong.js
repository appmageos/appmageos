// While the Assistant has arranged windows for the user to watch (side-by-side,
// app-focus, split), the avatar steps out of the way -- any spot it could stand on covers the
// document or the Assistant's panel. "restore" brings it back; so does a safety timeout.

export const WORK_ALONG_RETURN_MS = 15 * 60_000;

/** "step-out", "return" or null (nothing to do) for a desktop-window-layout-changed event. */
export function avatarStepForLayout(event, { steppedOut = false } = {}) {
  const layout = event?.layout;
  const placedAny = Array.isArray(event?.placed) && event.placed.length > 0;
  if (layout === "restore") return steppedOut ? "return" : null;
  if (["side-by-side", "app-focus", "split"].includes(layout) && placedAny) return steppedOut ? null : "step-out";
  return null;
}
