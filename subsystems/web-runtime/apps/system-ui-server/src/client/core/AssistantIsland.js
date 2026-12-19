// AssistantIsland -- the shared contract between the Assistant's orb (a panel applet) and its pill (drawn
// by the Assistant app in the desktop's system overlay). Design: mini-mode-and-one-assistant-surface.md §2.
//
// The orb and the pill are two surfaces (the panel and the overlay are separate layer-shell windows). The
// pill sits beside the panel, never on it: parallel to the panel's edge with a small even gap (a spacing
// token, ISLAND_GAP), centred on the orb's column. They talk over the
// same-origin localStorage bus (a `storage` event in the other page, about one frame, no server round trip):
//
//   ISLAND_ANCHOR_KEY  panel  -> overlay  where the orb's slot is ({x, width, edge, thickness, visible})
//   ISLAND_REQUEST_KEY panel  -> overlay  a press on the orb ({action, source, id, at})
//   ISLAND_STATE_KEY   overlay -> panel   what the pill shows ({open, state, pill rect, corners})
//
// Pure functions only (tested without a DOM).

export const ISLAND_STATE_KEY = "appmage.assistantIsland";
export const ISLAND_ANCHOR_KEY = "appmage.assistantIsland.anchor";
export const ISLAND_REQUEST_KEY = "appmage.assistantIsland.request";
/** The server's relay of the same (RealtimeAiRpc.relayVoicePill: { kind: "state" | "anchor", value }), heard by every
 * page even when page storage fails (2026-12-10: WebKit localStorage stopped persisting writes for the shell). */
export const VOICE_PILL_EVENT = "assistant:voice-pill";

/** The pill's widths (CSS px): compact while it talks, wide when it holds an approval, typing or shown content. */
export const ISLAND_WIDTHS = Object.freeze({ compact: 360, wide: 420 });
/** Rounding of the pill's corners (capped at half its height). */
export const ISLAND_RADIUS = 22;
/** The gap between the panel's edge and the pill (CSS px): --os-space-2 in themes.css; the overlay reads the token. */
export const ISLAND_GAP = 8;
export const ISLAND_GAP_TOKEN = "--os-space-2";
/**
 * The pill's height when it first opens (listening, no words yet): 1 px border each side, body padding 12 + 14,
 * the 34 px head and the 6 px gap before the (empty) scroller. Measured live in all six looks: 68 (2026-12-10).
 */
export const ISLAND_DEFAULT_HEIGHT = 68;
/** The pill grows to fit its content up to this share of the work area's height, then scrolls inside. */
export const ISLAND_MAX_SHARE = 0.6;
/** Kept between the pill and the screen's sides. */
export const ISLAND_KEEP = 8;
/** Timings (ms). The pill grows from the orb's side; retracting is the reverse. */
export const ISLAND_TIMING = Object.freeze({ extend: 320, retract: 240, contentDelay: 90, fadeAfterTurn: 4000, lingerAfterVoice: 1200 });
/** A second press this close (time, distance) to the first is a double click (as the avatar's DoubleTap). */
export const DOUBLE_PRESS_MS = 500;
export const DOUBLE_PRESS_PX = 16;
/** A touch held this long opens the menu instead. */
export const LONG_PRESS_MS = 550;

export function readIsland(key, storage = globalThis.localStorage) {
  try { const raw = storage?.getItem(key); return raw ? JSON.parse(raw) : null; } catch { return null; }
}

export function writeIsland(key, value, storage = globalThis.localStorage) {
  try { storage?.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

/** Calls fn(value) whenever another page writes `key`. Returns the unsubscribe function. */
export function onIsland(key, fn, target = globalThis.window) {
  if (!target?.addEventListener) return () => {};
  const handler = (event) => {
    if (event?.key !== key) return;
    let value = null;
    try { value = event.newValue ? JSON.parse(event.newValue) : null; } catch { value = null; }
    fn(value);
  };
  target.addEventListener("storage", handler);
  return () => target.removeEventListener("storage", handler);
}

/** A sane anchor or null (the panel wrote it; a stale or broken value must not place the pill off screen). */
export function validAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  const { x, width, thickness } = anchor;
  if (![x, width, thickness].every(Number.isFinite) || width <= 0 || thickness <= 0) return null;
  const edge = anchor.edge === "bottom" ? "bottom" : anchor.edge === "top" ? "top" : null;
  if (!edge) return null;
  return { x, width, thickness, edge, visible: anchor.visible !== false };
}

/**
 * Where the pill goes, in the overlay's own coordinates. The overlay's viewport starts at the panel's
 * inner edge (the panel's exclusive zone), so an attached pill sits `gap` from it: y = gap (top panel) or
 * y = viewport.height - height - gap (bottom panel), its edge parallel to the panel's, centred on the orb's
 * column exactly (or, near the screen's side, kept on screen with a side lined up with the orb's slot when
 * it would come within a corner of it). Without a usable anchor (no panel, a side panel, an auto-hidden
 * panel or one covered by a fullscreen app) the pill is detached: a whole pill with the orb drawn inside it,
 * at the top centre (or where the orb would be).
 */
export function islandGeometry({ anchor, size, viewport, detached = false, gap = ISLAND_GAP } = {}) {
  const a = validAnchor(anchor);
  const vw = Math.max(1, viewport?.width || 1);
  const vh = Math.max(1, viewport?.height || 1);
  const g0 = Number.isFinite(gap) && gap >= 0 ? gap : ISLAND_GAP;
  const width = Math.min(Math.round(size?.width || ISLAND_WIDTHS.compact), vw - 2 * ISLAND_KEEP);
  const height = Math.min(Math.round(size?.height || 64), vh - 2 * ISLAND_KEEP);
  const r = Math.min(ISLAND_RADIUS, Math.floor(height / 2));
  const corners = { startNear: r, endNear: r, startFar: r, endFar: r };
  const attached = Boolean(a && a.visible && !detached);
  const centre = a ? a.x + a.width / 2 : vw / 2;
  // Centred on the orb's column exactly (no rounding: the panel lays the slot out at fractional CSS px, and the
  // pill must share its centre to the last bit), unless that would leave the screen.
  let x = Math.min(Math.max(centre - width / 2, ISLAND_KEEP), vw - width - ISLAND_KEEP);
  if (!attached) {
    x = Math.round(x);
    const edge = a?.edge || "top";
    const y = edge === "bottom" ? vh - height - ISLAND_KEEP : ISLAND_KEEP;
    return { x, y, width, height, edge, gap: ISLAND_KEEP, attached: false, corners, column: null };
  }
  const edge = a.edge;
  const y = edge === "bottom" ? vh - height - g0 : g0;
  // Kept on screen near a side: a side within a corner's reach of the slot's side lines up with it exactly
  // (one straight line down the orb's column), never a sliver off it.
  const near = Math.min(14, r);
  if (Math.abs(x - a.x) < near && a.x + width <= vw) x = a.x;
  else if (Math.abs((x + width) - (a.x + a.width)) < near && a.x + a.width - width >= 0) x = a.x + a.width - width;
  return { x, y, width, height, edge, gap: g0, attached: true, corners, column: { x: a.x, width: a.width } };
}

/**
 * Where the desktop's default icon grid starts in a column, below the panel's inner edge (CSS px), so the
 * pill in its default state (open, listening) never covers a default-placed icon: the panel inset is the work
 * area's top already; under a top panel whose pill column crosses the icon column it is the gap + the pill's
 * default height + the gap, otherwise `base` (24). A bottom panel's pill rises from the bottom: no change.
 * Only defaults use this; icons a person has placed keep their saved positions.
 */
export function islandIconTopInset({ anchor, viewportWidth, columnLeft, columnWidth, gap = ISLAND_GAP, base = 24 } = {}) {
  const a = validAnchor(anchor);
  if (!a || a.edge !== "top" || !Number.isFinite(columnLeft) || !Number.isFinite(columnWidth)) return base;
  const width = Math.min(ISLAND_WIDTHS.compact, Math.max(1, (viewportWidth || 1) - 2 * ISLAND_KEEP));
  const g = islandGeometry({ anchor: { ...a, visible: true }, size: { width, height: ISLAND_DEFAULT_HEIGHT }, viewport: { width: viewportWidth || 1, height: 10000 }, gap });
  const overlaps = g.x < columnLeft + columnWidth && columnLeft < g.x + g.width;
  return overlaps ? Math.max(base, gap + ISLAND_DEFAULT_HEIGHT + gap) : base;
}

/** CSS border-radius for the geometry's corners (top/bottom swap for a bottom panel). */
export function islandRadius(g) {
  const c = g?.corners || {};
  const near = [c.startNear || 0, c.endNear || 0];
  const far = [c.startFar || 0, c.endFar || 0];
  // border-radius: top-left top-right bottom-right bottom-left
  return g?.edge === "bottom"
    ? `${far[0]}px ${far[1]}px ${near[1]}px ${near[0]}px`
    : `${near[0]}px ${near[1]}px ${far[1]}px ${far[0]}px`;
}

/**
 * Press handling of the orb, without timers: the first press acts at once (voice starts with no waiting),
 * a second press within DOUBLE_PRESS_MS/PX turns it into a double click. Returns
 *   { kind: "single", action: "talk" | "stop" }  or  { kind: "double", action: "open" }.
 */
export class OrbPress {
  constructor({ ms = DOUBLE_PRESS_MS, px = DOUBLE_PRESS_PX } = {}) { this.ms = ms; this.px = px; this.last = null; }

  press({ x = 0, y = 0, time = Date.now(), active = false } = {}) {
    const last = this.last;
    if (last && time - last.time <= this.ms && Math.hypot(x - last.x, y - last.y) <= this.px) {
      this.last = null;
      return { kind: "double", action: "open", undo: last.action };
    }
    const action = active ? "stop" : "talk";
    this.last = { x, y, time, action };
    return { kind: "single", action };
  }

  reset() { this.last = null; }
}
