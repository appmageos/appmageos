/**
 * The one coordinate-conversion rule for shell pages (desktop-shell-integration-architecture.md, "Coordinate spaces").
 *
 * Three pixel units meet in the shell:
 * - logical pixels: what the compositor speaks (window geometry, work area, layer-shell sizes and margins, input
 *   regions, compositor mirrors, transient anchors with coordinateSpace "output"), output-local;
 * - a page's CSS pixels: what getBoundingClientRect, clientX/Y and innerWidth give;
 * - buffer pixels: logical x output scale, only ever used by the compositor and by captures.
 *
 * On a fractionally scaled output WebKitGTK does not give every surface a CSS pixel of one logical pixel (seen live
 * 2026-12-16 at 125%: the system overlay and panels are 1814 CSS px across a 1536-logical output, the Browser in its
 * own process 1:1). So a page never assumes the ratio and never derives it from devicePixelRatio: it measures its
 * own CSS pixels per logical pixel (cssPerLogical, "k") across a length whose logical size the compositor knows, and
 * converts with the functions here. Nothing else in the shell divides or multiplies by a scale.
 *
 * Rounding: a box the compositor draws inside of (a mirror) rounds inwards so it never spills out of its frame; a
 * box that must take the pointer (an input region) rounds outwards so its edges stay clickable; a reported position
 * (a menu's rectangle, an anchor) rounds to nearest.
 */
const MAX_CSS_PER_LOGICAL = 16;
const EPSILON = 1e-6;

/** A CSS-per-logical ratio, or 1 when it is unknown, not a number or out of range. */
export function validCssPerLogical(value) {
  const k = Number(value);
  return k > 0 && k <= MAX_CSS_PER_LOGICAL ? k : 1;
}

/** CSS pixels per logical pixel from what a surface measured ({cssPerLogical}); 1 when unknown. */
export function cssPerLogicalOf(scale) {
  return validCssPerLogical(scale?.cssPerLogical);
}

/** A page's CSS pixels per logical pixel from one length known in both units; 1 when either is unknown. */
export function measureCssPerLogical(cssLength, logicalLength) {
  const css = Number(cssLength);
  const logical = Number(logicalLength);
  return css > 0 && logical > 0 ? validCssPerLogical(css / logical) : 1;
}

const isVertical = edge => edge === "left" || edge === "right";

/**
 * For a surface docked to an output edge that it spans (a panel, the tour's panel targets): its length along that
 * edge is the output's, so CSS length over the output's logical length is its CSS pixel size.
 * @param {{edge?: string, view?: {innerWidth:number, innerHeight:number, screen?: {width:number,height:number}}, outputSize?: {width:number,height:number}}} input
 *   outputSize is the output's logical size when the caller knows it from the compositor; else view.screen.
 */
export function edgeSurfaceCssPerLogical({ edge = "top", view = globalThis.window, outputSize = null } = {}) {
  const size = outputSize || view?.screen || {};
  return isVertical(edge)
    ? measureCssPerLogical(view?.innerHeight, size.height)
    : measureCssPerLogical(view?.innerWidth, size.width);
}

/**
 * Where an edge-docked surface's top-left sits on its output, in logical pixels: a layer surface fills the output
 * along the axes it spans and hugs the edge it is docked to otherwise (centred on the other axis).
 */
export function edgeSurfaceOrigin({ edge = "top", view = globalThis.window, cssPerLogical = 1, outputSize = null, round = Math.round } = {}) {
  const k = validCssPerLogical(cssPerLogical);
  const width = (Number(view?.innerWidth) || 0) / k;
  const height = (Number(view?.innerHeight) || 0) / k;
  const size = outputSize || view?.screen || {};
  const screenW = Number(size.width) || width;
  const screenH = Number(size.height) || height;
  const x = width >= screenW ? 0 : edge === "right" ? screenW - width : edge === "left" ? 0 : round((screenW - width) / 2);
  const y = height >= screenH ? 0 : edge === "bottom" ? screenH - height : edge === "top" ? 0 : round((screenH - height) / 2);
  return { x, y };
}

const ROUNDERS = {
  inward: { start: v => Math.ceil(v - EPSILON), end: v => Math.floor(v + EPSILON) },
  outward: { start: v => Math.floor(v + EPSILON), end: v => Math.ceil(v - EPSILON) },
  nearest: { start: Math.round, end: Math.round }
};

/**
 * A box in a page's CSS pixels as output-local logical pixels.
 * @param {{x?:number,y?:number,left?:number,top?:number,width:number,height:number}} rect page CSS pixels
 * @param {{origin?:{x?:number,y?:number}, cssPerLogical?:number, round?:"inward"|"outward"|"nearest"}} options
 *   origin: the page's top-left on the output (logical pixels).
 * @returns {{x:number,y:number,width:number,height:number}} integers; width and height at least 1
 */
export function cssRectToLogical(rect, { origin = {}, cssPerLogical = 1, round = "nearest" } = {}) {
  const k = validCssPerLogical(cssPerLogical);
  const r = ROUNDERS[round] || ROUNDERS.nearest;
  const ox = Number(origin?.x) || 0;
  const oy = Number(origin?.y) || 0;
  const bx = Number(rect?.x ?? rect?.left) || 0;
  const by = Number(rect?.y ?? rect?.top) || 0;
  const bw = Number(rect?.width) || 0;
  const bh = Number(rect?.height) || 0;
  if (round === "nearest") {
    // A reported box keeps its size: position and size round on their own.
    return { x: Math.round(ox + bx / k), y: Math.round(oy + by / k), width: Math.max(1, Math.round(bw / k)), height: Math.max(1, Math.round(bh / k)) };
  }
  const left = r.start(ox + bx / k);
  const top = r.start(oy + by / k);
  const right = r.end(ox + (bx + bw) / k);
  const bottom = r.end(oy + (by + bh) / k);
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** A point in a page's CSS pixels as output-local logical pixels (unrounded). */
export function cssPointToLogical(point, { origin = {}, cssPerLogical = 1 } = {}) {
  const k = validCssPerLogical(cssPerLogical);
  return { x: (Number(origin?.x) || 0) + (Number(point?.x) || 0) / k, y: (Number(origin?.y) || 0) + (Number(point?.y) || 0) / k };
}

/** An output-local logical box in a page's CSS pixels (unrounded): the inverse of cssRectToLogical. */
export function logicalRectToCss(rect, { origin = {}, cssPerLogical = 1 } = {}) {
  const k = validCssPerLogical(cssPerLogical);
  return {
    x: ((Number(rect?.x) || 0) - (Number(origin?.x) || 0)) * k,
    y: ((Number(rect?.y) || 0) - (Number(origin?.y) || 0)) * k,
    width: (Number(rect?.width) || 0) * k,
    height: (Number(rect?.height) || 0) * k
  };
}

/**
 * A window-relative popup anchor in this page's CSS pixels, for an overlay that moved to the window's monitor after
 * the server had converted it for the old one. The same conversion as the server's (TransientAnchorSpace.js).
 * @param {{origin?:{x?:number,y?:number}, insets?:{top?:number,left?:number}, rect?:{x?:number,y?:number,width?:number,height?:number}, sourceDpr?:number, dpr?:number, cssPerLogical?:number}} input
 *   origin and insets in logical pixels, rect in the source page's CSS pixels; dpr and cssPerLogical are this page's.
 */
export function windowAnchorInPage({ origin = {}, insets = {}, rect = {}, sourceDpr, dpr, cssPerLogical = 1 } = {}) {
  const k = validCssPerLogical(cssPerLogical);
  const ratio = Number(sourceDpr) > 0 && Number(dpr) > 0 ? Number(sourceDpr) / Number(dpr) : 1;
  const num = value => Number(value) || 0;
  return {
    x: (num(origin.x) - num(insets?.left)) * k + num(rect.x) * ratio,
    y: (num(origin.y) - num(insets?.top)) * k + num(rect.y) * ratio,
    width: Math.max(0, num(rect.width) * ratio),
    height: Math.max(0, num(rect.height) * ratio)
  };
}
