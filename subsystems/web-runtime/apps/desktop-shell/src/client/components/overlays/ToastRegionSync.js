// Keeps the system overlay's native input region in step with its visible toast cards.
//
// The overlay is a full-screen, mostly click-through layer surface; only rectangles registered
// with OverlayInteractionRegionManager receive pointer input. A toast with no registered rect is
// visible but dead (its dismiss button works from script, never from a real click).
// The Screenshot app's after-capture card sits in the same column and is synced the same way.
export const TOAST_CARD_SELECTOR = ".os-transient-status, .os-notification-toast, .os-capture-card-slot > .os-capture-card, .os-notification-toast-host.scrolls, .os-notification-close-all";

/**
 * Registers a region for every live card under `container`, clears regions for cards that are
 * gone, fading out or hidden, and returns the new set of registered names.
 * `state` is { names: Set<string>, seq: number } and is mutated in place.
 */
export function syncToastRegions(container, state, { registerRegion, clearRegion }) {
  const live = new Set();
  if (container) {
    for (const card of container.querySelectorAll(TOAST_CARD_SELECTOR)) {
      if (card.classList?.contains("dismissing") || card.hidden) continue;
      if (card.parentElement?.classList?.contains("scrolls")) continue; // the list takes the pointer as one, so nothing outside it does
      const rect = card.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) continue;
      card.dataset.regionKey ||= `toast-${++state.seq}`;
      const name = card.dataset.regionKey;
      registerRegion(name, { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
      live.add(name);
    }
  }
  for (const name of state.names) if (!live.has(name)) clearRegion(name);
  state.names = live;
  return live;
}
