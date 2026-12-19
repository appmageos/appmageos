// The welcome tour's and "show me how"'s attention cue in the system overlay (review 2026-12-17: "whatever
// it's highlighting is not coming to the user's notice ... in our video engine we used animated arrows"): the rest
// of the workarea dims, and an animated arrow runs from the card to the real control. The look is the Studio
// highlight's (apps/studio/src/server/engine/plugins/highlight.js, Spark's arrow): a gently bowed curve, a glowing
// accent stroke with a chevron head, a dotted trail behind it, and the tip nudging toward the target about once a
// second. Drawn here as SVG + CSS; nothing depends on Studio.
//
// The dim and the arrow are click-through: the overlay only takes the pointer inside registered regions (the card),
// so windows and the panel keep working, and the control the arrow points at stays clickable. The panel is its own
// surface and is not dimmed, which is what makes a panel control stand out. Reduced motion: drawn still.
// Geometry is physical screen geometry (the same in RTL), like the outlines.

const NS = "http://www.w3.org/2000/svg";

export const TOUR_STAGE_STYLES = `
  .os-tour-stage { position: absolute; inset: 0; pointer-events: none; opacity: 0;
    transition: opacity var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard, ease-out); }
  .os-tour-stage.is-on { opacity: 1; }
  .os-tour-stage[hidden] { display: none; }
  .os-tour-stage svg { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; }
  .os-tour-dim { fill: color-mix(in srgb, var(--os-shadow-color, black) 52%, transparent); }
  .os-tour-trail { fill: none; stroke: var(--os-accent); stroke-width: 3.2; stroke-linecap: round; stroke-dasharray: 0 13; opacity: .55; }
  .os-tour-arrow, .os-tour-head { fill: none; stroke: var(--os-accent); stroke-linecap: round; stroke-linejoin: round;
    filter: drop-shadow(0 0 6px color-mix(in srgb, var(--os-accent) 70%, transparent)) drop-shadow(0 2px 3px color-mix(in srgb, var(--os-shadow-color, black) 45%, transparent)); }
  .os-tour-arrow { stroke-width: 6; stroke-dasharray: 1; stroke-dashoffset: 1; animation: os-tour-draw calc(var(--os-motion-duration-slow) * 1.5) var(--os-motion-easing-standard) var(--os-motion-duration-instant) forwards; }
  .os-tour-head { stroke-width: 6.5; opacity: 0; transform-box: fill-box; transform-origin: center; animation: os-tour-pop var(--os-motion-duration-base) var(--os-motion-easing-decelerate) calc(var(--os-motion-duration-slow) * 1.5) forwards; }
  .os-tour-tip { animation: os-tour-nudge 1.1s ease-in-out .8s infinite; }
  .os-tour-glint { fill: var(--os-accent); opacity: 0; filter: blur(6px); animation: os-tour-glint 1.1s ease-in-out .8s infinite; }
  @keyframes os-tour-draw { to { stroke-dashoffset: 0; } }
  @keyframes os-tour-pop { from { opacity: 0; transform: scale(.6); } to { opacity: 1; transform: none; } }
  @keyframes os-tour-nudge { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(var(--os-tour-nx, 0px), var(--os-tour-ny, 0px)); } }
  @keyframes os-tour-glint { 0%, 100% { opacity: 0; } 50% { opacity: .55; } }
  @media (prefers-reduced-motion: reduce) {
    .os-tour-stage { transition: none; }
    .os-tour-arrow { animation: none; stroke-dashoffset: 0; }
    .os-tour-head { animation: none; opacity: 1; }
    .os-tour-tip, .os-tour-glint { animation: none; }
  }
  :root[data-reduced-motion="true"] .os-tour-stage { transition: none; }
  :root[data-reduced-motion="true"] .os-tour-arrow { animation: none; stroke-dashoffset: 0; }
  :root[data-reduced-motion="true"] .os-tour-head { animation: none; opacity: 1; }
  :root[data-reduced-motion="true"] .os-tour-tip, :root[data-reduced-motion="true"] .os-tour-glint { animation: none; }
`;

const isRect = (r) => Boolean(r) && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;

/**
 * A control's rectangle on the output (logical pixels, as the panel reports it) in this overlay page's CSS pixels:
 * the overlay starts after the edges the compositor reserves (insets, logical) and its CSS pixel is cssPerLogical
 * logical pixels. A panel control lands outside the viewport (above it for a top panel); that is expected.
 */
export function targetInOverlay(rect, { insets = {}, cssPerLogical = 1 } = {}) {
  if (!isRect(rect)) return null;
  const k = Number(cssPerLogical) > 0 ? Number(cssPerLogical) : 1;
  return { x: (rect.x - (Number(insets.left) || 0)) * k, y: (rect.y - (Number(insets.top) || 0)) * k, width: rect.width * k, height: rect.height * k };
}

/** Which side of the viewport the target is on ("top", "bottom", "left", "right"), or "inside". */
export function targetSide(target, vw, vh) {
  const cx = target.x + target.width / 2;
  const cy = target.y + target.height / 2;
  if (cy < 0) return "top";
  if (cy > vh) return "bottom";
  if (cx < 0) return "left";
  if (cx > vw) return "right";
  return "inside";
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Where the arrow's tip goes: just inside the edge the target sits beyond, else just outside the target. */
export function arrowTip(target, vw, vh) {
  const side = targetSide(target, vw, vh);
  const cx = target.x + target.width / 2;
  const cy = target.y + target.height / 2;
  if (side === "top") return { x: clamp(cx, 12, vw - 12), y: 10, side };
  if (side === "bottom") return { x: clamp(cx, 12, vw - 12), y: vh - 10, side };
  if (side === "left") return { x: 10, y: clamp(cy, 12, vh - 12), side };
  if (side === "right") return { x: vw - 10, y: clamp(cy, 12, vh - 12), side };
  return { x: cx, y: target.y + target.height + 10 <= vh - 8 ? target.y + target.height + 10 : target.y - 10, side };
}

/**
 * The card's spot for a target: across from the edge the target sits on, near it, leaving the arrow room (about a
 * card's gap). Returns { left, top } in CSS pixels, kept inside the viewport with an 16 px margin.
 */
export function tourCardSpot({ vw, vh, width, height, target }) {
  const m = 16;
  const tip = arrowTip(target, vw, vh);
  const gap = clamp(Math.min(vw, vh) * 0.16, 90, 170);
  const along = (c, size, room) => clamp(c - size * 0.35, m, room - size - m);
  let left;
  let top;
  if (tip.side === "top") { left = along(tip.x, width, vw); top = tip.y + gap; }
  else if (tip.side === "bottom") { left = along(tip.x, width, vw); top = tip.y - gap - height; }
  else if (tip.side === "left") { left = tip.x + gap; top = along(tip.y, height, vh); }
  else if (tip.side === "right") { left = tip.x - gap - width; top = along(tip.y, height, vh); }
  else {
    left = clamp(target.x + (target.width - width) / 2, m, vw - width - m);
    top = target.y + target.height + gap <= vh - height - m ? target.y + target.height + gap : target.y - gap - height;
  }
  return { left: Math.round(clamp(left, m, Math.max(m, vw - width - m))), top: Math.round(clamp(top, m, Math.max(m, vh - height - m))) };
}

/** Where a ray from the box's centre toward (tx, ty) leaves the box, pushed out by `pad`. */
function exitPoint(box, tx, ty, pad = 8) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  let dx = tx - cx;
  let dy = ty - cy;
  const d = Math.hypot(dx, dy) || 1;
  dx /= d; dy /= d;
  const sx = dx ? (box.width / 2) / Math.abs(dx) : Infinity;
  const sy = dy ? (box.height / 2) / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy) + pad;
  return { x: cx + dx * s, y: cy + dy * s };
}

/**
 * The arrow from the card to the tip, as the Studio arrow draws it: a quadratic curve bowed perpendicular to the
 * throw (toward the screen's middle), the solid body over its last stretch, a chevron head along the curve's end
 * direction, and the nudge vector (a few pixels back along the direction). Null when the two are too close.
 */
export function tourArrow(card, tip, { vw = 1920 } = {}) {
  if (!isRect(card) || !tip) return null;
  const start = exitPoint(card, tip.x, tip.y, 10);
  const end = { x: tip.x, y: tip.y };
  let dx = end.x - start.x;
  let dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 36) return null;
  dx /= len; dy /= len;
  let nx = -dy;
  let ny = dx;
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  if ((nx > 0) === (mid.x > vw / 2)) { nx = -nx; ny = -ny; } // bow toward the screen's middle
  const bow = Math.min(0.2 * len, 70);
  const q = { x: mid.x + nx * bow, y: mid.y + ny * bow };
  const at = (s) => ({ x: (1 - s) ** 2 * start.x + 2 * (1 - s) * s * q.x + s * s * end.x, y: (1 - s) ** 2 * start.y + 2 * (1 - s) * s * q.y + s * s * end.y });
  const f = (n) => n.toFixed(1);
  // The solid body: the last ~110 px (or the whole curve when shorter); the dotted trail runs behind it to the card.
  const bodyFrom = Math.max(0, 1 - 110 / len);
  const pts = [];
  for (let i = 0; i <= 24; i += 1) pts.push(at(bodyFrom + (1 - bodyFrom) * (i / 24)));
  const body = pts.map((p, i) => `${i ? "L" : "M"}${f(p.x)} ${f(p.y)}`).join("");
  const trail = `M${f(start.x)} ${f(start.y)}Q${f(q.x)} ${f(q.y)} ${f(end.x)} ${f(end.y)}`;
  // Direction at the tip: the curve's tangent there (from the control point).
  let tx = end.x - q.x;
  let ty = end.y - q.y;
  const tl = Math.hypot(tx, ty) || 1;
  tx /= tl; ty /= tl;
  const head = 20;
  const ang = (32 * Math.PI) / 180;
  const back = (sgn) => ({ x: end.x - head * (tx * Math.cos(sgn * ang) - ty * Math.sin(sgn * ang)), y: end.y - head * (ty * Math.cos(sgn * ang) + tx * Math.sin(sgn * ang)) });
  const l = back(1);
  const r = back(-1);
  return { trail, body, head: `M${f(l.x)} ${f(l.y)}L${f(end.x)} ${f(end.y)}L${f(r.x)} ${f(r.y)}`,
    tip: end, start, nudge: { x: Math.round(tx * 7 * 10) / 10, y: Math.round(ty * 7 * 10) / 10 } };
}

/** The dim, with a hole around a target inside the viewport (a window, a spot); none for a panel control. */
export function dimPath(vw, vh, hole = null) {
  const outer = `M0 0H${vw}V${vh}H0Z`;
  if (!isRect(hole)) return outer;
  const p = 8;
  const x = Math.max(0, hole.x - p);
  const y = Math.max(0, hole.y - p);
  const w = Math.min(vw, hole.x + hole.width + p) - x;
  const h = Math.min(vh, hole.y + hole.height + p) - y;
  if (!(w > 0 && h > 0)) return outer;
  // Counter-clockwise inner rectangle with evenodd: a hole.
  return `${outer}M${x} ${y}V${y + h}H${x + w}V${y}Z`;
}

/** Draws the dim and the arrow into a layer of the overlay. */
export class TourStage {
  constructor({ layer, before = null }) {
    this.el = document.createElement("div");
    this.el.className = "os-tour-stage";
    this.el.hidden = true;
    this.el.setAttribute("aria-hidden", "true");
    layer.insertBefore(this.el, before);
  }

  /** card, target: CSS-pixel rectangles in this viewport (target may lie beyond an edge); dim: whether to dim. */
  draw({ card, target, vw, vh, dim = true }) {
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${vw} ${vh}`);
    const parts = [];
    const inside = target && targetSide(target, vw, vh) === "inside";
    if (dim) parts.push(this._path("os-tour-dim", dimPath(vw, vh, inside ? target : null), { "fill-rule": "evenodd" }));
    const arrow = target ? tourArrow(card, arrowTip(target, vw, vh), { vw }) : null;
    if (arrow) {
      parts.push(this._path("os-tour-trail", arrow.trail));
      const tip = document.createElementNS(NS, "g");
      tip.setAttribute("class", "os-tour-tip");
      tip.setAttribute("style", `--os-tour-nx: ${arrow.nudge.x}px; --os-tour-ny: ${arrow.nudge.y}px;`);
      const glint = document.createElementNS(NS, "circle");
      glint.setAttribute("class", "os-tour-glint");
      glint.setAttribute("cx", String(arrow.tip.x));
      glint.setAttribute("cy", String(arrow.tip.y));
      glint.setAttribute("r", "14");
      tip.append(glint, this._path("os-tour-arrow", arrow.body, { pathLength: "1" }), this._path("os-tour-head", arrow.head));
      parts.push(tip);
    }
    svg.append(...parts);
    this.el.replaceChildren(svg);
    this.el.hidden = false;
    requestAnimationFrame(() => this.el.classList.add("is-on"));
    return arrow;
  }

  _path(cls, d, attrs = {}) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("class", cls);
    path.setAttribute("d", d);
    for (const [k, v] of Object.entries(attrs)) path.setAttribute(k, v);
    return path;
  }

  hide() {
    this.el.classList.remove("is-on");
    this.el.hidden = true;
    this.el.replaceChildren();
  }

  dispose() {
    this.el.remove();
  }
}
