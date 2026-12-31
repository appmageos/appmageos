// Where a window can go on the screen, as named places ("slots") in the work area. The one place
// window positions are computed: snapping, remembered places, saved layouts and launch placement
// all use it, so "left" is the same rectangle wherever it is asked for.
//
// A place is stored relative to the work area (fractions), so it still fits after the screen
// changes size or the panel moves.

/** Each slot as fractions of the work area: [x, y, width, height]. */
const FRACTIONS = Object.freeze({
  left: [0, 0, 1 / 2, 1],
  right: [1 / 2, 0, 1 / 2, 1],
  top: [0, 0, 1, 1 / 2],
  bottom: [0, 1 / 2, 1, 1 / 2],
  "top-left": [0, 0, 1 / 2, 1 / 2],
  "top-right": [1 / 2, 0, 1 / 2, 1 / 2],
  "bottom-left": [0, 1 / 2, 1 / 2, 1 / 2],
  "bottom-right": [1 / 2, 1 / 2, 1 / 2, 1 / 2],
  "left-third": [0, 0, 1 / 3, 1],
  "center-third": [1 / 3, 0, 1 / 3, 1],
  "right-third": [2 / 3, 0, 1 / 3, 1],
  "left-two-thirds": [0, 0, 2 / 3, 1],
  "right-two-thirds": [1 / 3, 0, 2 / 3, 1],
  "left-quarter": [0, 0, 1 / 4, 1],
  "center-left-quarter": [1 / 4, 0, 1 / 4, 1],
  "center-right-quarter": [1 / 2, 0, 1 / 4, 1],
  "right-quarter": [3 / 4, 0, 1 / 4, 1],
  "center-half": [1 / 4, 0, 1 / 2, 1],
  center: [0.15, 0.1, 0.7, 0.8],
  full: [0, 0, 1, 1],
});

export const SLOTS = Object.freeze(Object.keys(FRACTIONS));

/** Words people use for a slot. */
const ALIASES = Object.freeze({
  "left-half": "left", "right-half": "right", "top-half": "top", "bottom-half": "bottom",
  "upper-left": "top-left", "upper-right": "top-right", "lower-left": "bottom-left", "lower-right": "bottom-right",
  middle: "center", centre: "center", "middle-half": "center-half", "centre-half": "center-half", "middle-third": "center-third", "centre-third": "center-third",
  fill: "full", "full-screen": "full", whole: "full",
});

/** A slot name from what was asked ("Left Half", "upper right"), or null. */
export function slotName(asked) {
  const key = String(asked || "").trim().toLowerCase().replace(/[\s_]+/gu, "-");
  if (FRACTIONS[key]) return key;
  return ALIASES[key] || null;
}

/** How many columns a screen of this shape is worth: two; three from 2:1 (ultrawide); four from 3:1. */
export function columnsOf({ width, height }) {
  const shape = width / Math.max(1, height);
  return shape >= 3 ? 4 : shape >= 2 ? 3 : 2;
}

// What Super+Left goes through, pressed again and again, by the number of columns. "left" is replaced for the right.
const STEPS = Object.freeze({ 2: ["left", "left-two-thirds", "left-third"], 3: ["left-third", "left", "left-two-thirds"], 4: ["left-quarter", "left", "left-third"] });

/** The next place at a side ("left" or "right") for a window that is at `rect` now. */
export function nextSnap(workarea, rect, side) {
  const steps = STEPS[columnsOf(workarea)].map((slot) => slot.replace("left", side));
  return steps[(steps.indexOf(slotOf(workarea, rect)) + 1) % steps.length];
}

/** The rectangle of a slot in a work area. Neighbouring slots share their edge exactly. */
export function slotRect(workarea, slot) {
  const f = FRACTIONS[slotName(slot)];
  if (!f || !workarea) return null;
  const x0 = Math.round(workarea.x + workarea.width * f[0]);
  const y0 = Math.round(workarea.y + workarea.height * f[1]);
  const x1 = Math.round(workarea.x + workarea.width * (f[0] + f[2]));
  const y1 = Math.round(workarea.y + workarea.height * (f[1] + f[3]));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The slot a rectangle fills, within slack pixels, or null. */
export function slotOf(workarea, rect, slack = 12) {
  for (const slot of SLOTS) {
    const r = slotRect(workarea, slot);
    if (["x", "y", "width", "height"].every((k) => Math.abs(r[k] - rect[k]) <= slack)) return slot;
  }
  return null;
}

/** A rectangle as fractions of the work area, rounded to 4 places. */
export function relativeRect(workarea, rect) {
  const r = (v) => Math.round(v * 10000) / 10000;
  return {
    x: r((rect.x - workarea.x) / workarea.width),
    y: r((rect.y - workarea.y) / workarea.height),
    width: r(rect.width / workarea.width),
    height: r(rect.height / workarea.height),
  };
}

/** A relative rectangle in a work area, kept inside it. */
export function absoluteRect(workarea, rel) {
  const width = Math.max(160, Math.min(workarea.width, Math.round(rel.width * workarea.width)));
  const height = Math.max(120, Math.min(workarea.height, Math.round(rel.height * workarea.height)));
  const x = Math.min(workarea.x + workarea.width - width, Math.max(workarea.x, Math.round(workarea.x + rel.x * workarea.width)));
  const y = Math.min(workarea.y + workarea.height - height, Math.max(workarea.y, Math.round(workarea.y + rel.y * workarea.height)));
  return { x, y, width, height };
}

/** A stored place ({slot} or {rect} relative) as a rectangle in this work area. */
export function placeRect(workarea, place) {
  if (!place || !workarea) return null;
  if (place.slot) return slotRect(workarea, place.slot);
  if (place.rect) return absoluteRect(workarea, place.rect);
  return null;
}

/** How a window's rectangle is stored: as its slot when it fills one, else relative. */
export function placeOf(workarea, rect) {
  const slot = slotOf(workarea, rect);
  return slot ? { slot } : { rect: relativeRect(workarea, rect) };
}

/** A stored place as shares of the work area ({x, y, width, height}, 0-1), or null. */
export function relativeOf(place) {
  if (place?.slot) {
    const f = FRACTIONS[slotName(place.slot)];
    return f ? { x: f[0], y: f[1], width: f[2], height: f[3] } : null;
  }
  return place?.rect ? { x: place.rect.x, y: place.rect.y, width: place.rect.width, height: place.rect.height } : null;
}

/**
 * A placement request as models write it, made exact (2026-12-06: {action: "right"} and
 * {slot: "right_half"} were refused, and a rect of shares without relative: true became a
 * 1-pixel window). A place named under another key becomes slot; a rect of 0-1 values is shares.
 */
export function normalizePlacement(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out = { ...input };
  if (out.slot !== undefined) out.slot = slotName(out.slot) || out.slot;
  if (out.slot === undefined) {
    for (const key of ["position", "where", "place", "to", "area", "location", "action", "side"]) {
      const found = typeof out[key] === "string" ? slotName(out[key]) : null;
      if (found) { out.slot = found; break; }
    }
  }
  for (const key of ["position", "where", "place", "to", "area", "location", "action"]) delete out[key];
  if (out.side !== undefined && !["left", "right"].includes(out.side)) delete out.side;
  // relative written next to rect instead of inside it.
  if (out.rect && typeof out.rect === "object" && typeof out.relative === "boolean") { out.rect = { ...out.rect, relative: out.relative }; delete out.relative; }
  const r = out.rect;
  if (r && typeof r === "object" && r.relative === undefined
    && ["x", "y", "width", "height"].every((k) => typeof r[k] === "number" && r[k] >= 0 && r[k] <= 1)) out.rect = { ...r, relative: true };
  // Shares that are a slot's are that slot: "the left two thirds" sent as {x: 0, width: 0.6667,
  // relative} was kept as a rect, so the place read back as no slot (2026-12-08 test laptop rerun,
  // g.today.place.media.left-two-thirds).
  // A rect that is a slot's wins over a slot given with it: it is the more exact of the two
  // ({slot: left, rect: left third}, 2026-12-08 full run, g.place2.media.left-third).
  if (out.rect?.relative === true) {
    const near = (a, b) => typeof a === "number" && Math.abs(a - b) <= 0.01;
    const named = Object.entries(FRACTIONS).find(([, f]) => near(out.rect.x, f[0]) && near(out.rect.y, f[1]) && near(out.rect.width, f[2]) && near(out.rect.height, f[3]));
    if (named) { out.slot = named[0]; delete out.rect; }
  }
  return out;
}

/** Grid sizes for snapping (cells across and down the work area). 12 and 24 divide into the
 * halves, thirds and quarters above, so a snapped window still fills its slot exactly. */
export const GRID_SIZES = Object.freeze({ fine: 24, medium: 12, coarse: 6 });

/**
 * A window snapped to the grid after a move or a resize, or null when it stays.
 * A move (same size) keeps the size and puts the nearer edge on each axis onto a grid line. A
 * resize puts the edges that moved onto grid lines and leaves the others where they are. A
 * window partly outside the work area, or with a stale rectangle, is left alone.
 */
export function snapToGrid(workarea, before, after, cells = GRID_SIZES.medium) {
  if (!workarea || !after || !(workarea.width > 0 && workarea.height > 0)) return null;
  const n = Math.max(2, Math.round(Number(cells) || GRID_SIZES.medium));
  const cw = workarea.width / n;
  const ch = workarea.height / n;
  const edges = (r) => ({ l: r.x, t: r.y, r: r.x + r.width, b: r.y + r.height });
  const a = edges(after);
  if (a.l < workarea.x - 1 || a.t < workarea.y - 1 || a.r > workarea.x + workarea.width + 1 || a.b > workarea.y + workarea.height + 1) return null;
  const lineX = (v) => Math.round(workarea.x + Math.round((v - workarea.x) / cw) * cw);
  const lineY = (v) => Math.round(workarea.y + Math.round((v - workarea.y) / ch) * ch);
  const b = before ? edges(before) : null;
  const resized = b && (Math.abs(before.width - after.width) > 1 || Math.abs(before.height - after.height) > 1);
  let next;
  if (resized) {
    const moved = (k) => Math.abs(a[k] - b[k]) > 1;
    const l = moved("l") ? lineX(a.l) : a.l;
    const t = moved("t") ? lineY(a.t) : a.t;
    const r = moved("r") ? lineX(a.r) : a.r;
    const bt = moved("b") ? lineY(a.b) : a.b;
    if (r - l < cw || bt - t < ch) return null;
    next = { x: l, y: t, width: r - l, height: bt - t };
  } else {
    const nearer = (lo, hi, line) => {
      const dLo = line(lo) - lo;
      const dHi = line(hi) - hi;
      return Math.abs(dLo) <= Math.abs(dHi) ? dLo : dHi;
    };
    const dx = nearer(a.l, a.r, lineX);
    const dy = nearer(a.t, a.b, lineY);
    next = { x: after.x + dx, y: after.y + dy, width: after.width, height: after.height };
    next.x = Math.min(workarea.x + workarea.width - next.width, Math.max(workarea.x, next.x));
    next.y = Math.min(workarea.y + workarea.height - next.height, Math.max(workarea.y, next.y));
  }
  const same = ["x", "y", "width", "height"].every((k) => Math.abs(next[k] - after[k]) <= 1);
  return same ? null : next;
}
