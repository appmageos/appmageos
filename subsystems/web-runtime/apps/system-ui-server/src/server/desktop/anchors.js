// anchors -- where a mini window sits: nine places in the screen's work area.

export const ANCHORS = Object.freeze(["top-left", "top-center", "top-right", "middle-left", "center", "middle-right", "bottom-left", "bottom-center", "bottom-right"]);
export const DEFAULT_MINI_ANCHOR = "bottom-right";
export const MARGIN = 24;

export const isAnchor = (value) => ANCHORS.includes(value);

const column = (a) => (a.endsWith("left") ? 0 : a.endsWith("right") ? 2 : 1);
const row = (a) => (a.startsWith("top") ? 0 : a.startsWith("bottom") ? 2 : 1);

/** Top-left point for a window of `size` at `anchor` inside `area`. */
export function anchorPoint(area, size, anchor, margin = MARGIN) {
  const a = isAnchor(anchor) ? anchor : DEFAULT_MINI_ANCHOR;
  const c = column(a), r = row(a);
  return {
    x: Math.round(c === 0 ? area.x + margin : c === 2 ? area.x + area.width - size.width - margin : area.x + (area.width - size.width) / 2),
    y: Math.round(r === 0 ? area.y + margin : r === 2 ? area.y + area.height - size.height - margin : area.y + (area.height - size.height) / 2),
  };
}

/** Smooth steps from one rectangle to another (ease-out), the last one exact. */
export function glideSteps(from, to, steps) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    if (i === steps) { out.push({ ...to }); break; }
    const f = 1 - (1 - i / steps) ** 3;
    out.push(Object.fromEntries(Object.keys(to).map((k) => [k, Math.round((from[k] ?? to[k]) + (to[k] - (from[k] ?? to[k])) * f)])));
  }
  return out;
}
