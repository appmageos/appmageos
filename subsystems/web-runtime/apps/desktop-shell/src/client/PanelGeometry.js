import { cssRectToLogical, measureCssPerLogical } from "./CoordinateSpace.js";

/**
 * Where the panels are on their monitor, and where a popup of one of their applets goes. The only place that knows
 * either (desktop-shell-integration-architecture.md, "Popups open next to their applet"). Rectangles are physical
 * (x grows to the right in every language) and relative to one monitor, so neither the monitor's position in the
 * arrangement nor its scale enters here.
 */
const EDGES = ["top", "bottom", "left", "right"];
export const edgeOf = panel => (EDGES.includes(panel?.position) ? panel.position : "top");
export const isSideEdge = edge => edge === "left" || edge === "right";
const thicknessOf = panel => Math.max(0, Number(panel?.height ?? 48) || 0);

function takeEdge(area, edge, thickness) {
  const t = Math.min(thickness, isSideEdge(edge) ? area.width : area.height);
  const strip = isSideEdge(edge)
    ? { x: edge === "left" ? area.x : area.x + area.width - t, y: area.y, width: t, height: area.height }
    : { x: area.x, y: edge === "top" ? area.y : area.y + area.height - t, width: area.width, height: t };
  const rest = isSideEdge(edge)
    ? { x: edge === "left" ? area.x + t : area.x, y: area.y, width: area.width - t, height: area.height }
    : { x: area.x, y: edge === "top" ? area.y + t : area.y, width: area.width, height: area.height - t };
  return { strip, rest };
}

/**
 * Each panel's rectangle on a monitor of `size` (logical pixels), as the compositor lays them out: a panel that
 * reserves space takes a strip of what the ones before it left, and an auto-hidden one lies in what is left at the end.
 * @returns {{panels: Map<string, {x:number,y:number,width:number,height:number,edge:string,autoHide:boolean}>, area: object}}
 */
export function panelLayout(panels = [], size = {}) {
  let area = { x: 0, y: 0, width: Number(size.width) || 0, height: Number(size.height) || 0 };
  const found = new Map();
  for (const panel of (panels || []).filter(p => !p.autoHide)) {
    const { strip, rest } = takeEdge(area, edgeOf(panel), thicknessOf(panel));
    found.set(String(panel.id), { ...strip, edge: edgeOf(panel), autoHide: false });
    area = rest;
  }
  for (const panel of (panels || []).filter(p => p.autoHide)) {
    found.set(String(panel.id), { ...takeEdge(area, edgeOf(panel), thicknessOf(panel)).strip, edge: edgeOf(panel), autoHide: true });
  }
  return { panels: found, area };
}

/** A panel page's CSS pixels per logical pixel, from the edge it spans. */
export function panelCssPerLogical(panel, view = globalThis.window) {
  return isSideEdge(panel?.edge) ? measureCssPerLogical(view?.innerHeight, panel?.height) : measureCssPerLogical(view?.innerWidth, panel?.width);
}

/**
 * The anchor a panel page sends for one of its applets (its box) or a click (a point): along the panel it is the
 * applet, across it the whole panel, so a popup clears the panel whatever the applet's height or animation.
 * @param {{x?:number,y?:number,left?:number,top?:number,width?:number,height?:number}} box in the panel page's CSS pixels
 * @returns {{x:number,y:number,width:number,height:number}} logical pixels on the panel's monitor
 */
export function panelAnchor(box, panel, view = globalThis.window) {
  const applet = cssRectToLogical(box, { origin: panel, cssPerLogical: panelCssPerLogical(panel, view) });
  return isSideEdge(panel.edge)
    ? { x: panel.x, y: applet.y, width: panel.width, height: applet.height }
    : { x: applet.x, y: panel.y, width: applet.width, height: panel.height };
}

/** The anchor for a popup opened without a click: the third of the panel that holds its applet. */
export function regionAnchor(region, panel, { rtl = false } = {}) {
  const side = isSideEdge(panel.edge);
  // A panel's areas follow the reading direction; a side panel's run from the top in every language.
  const at = region === "center" ? 0.5 : (region === "right") !== (rtl && !side) ? 1 : 0;
  return side
    ? { x: panel.x, y: panel.y + panel.height * at, width: panel.width, height: 0 }
    : { x: panel.x + panel.width * at, y: panel.y, width: 0, height: panel.height };
}

/**
 * Where a popup goes: away from the panel's edge, centred on the anchor along it, inside the page.
 * The distance is given from the panel's side, so a popup that grows later grows away from the panel.
 * @param {{anchor:object, edge:string, size:{width:number,height:number}, view:{width:number,height:number}, gap?:number, margin?:number, align?:string, rtl?:boolean}} input
 *   all in the CSS pixels of the page that shows the popup; align "screen" centres it on the page instead of the anchor, "start"
 *   begins it at the anchor in the reading direction (a menu at the pointer).
 * @returns {{top?:number,bottom?:number,left?:number,right?:number,maxWidth:number,maxHeight:number}} exactly one of each pair
 */
export function popupPlacement({ anchor = {}, edge = "top", size = {}, view = {}, gap = 4, margin = 8, align = "anchor", rtl = false }) {
  const num = value => Number(value) || 0;
  const side = isSideEdge(edge);
  const [length, breadth] = side ? [num(view.height), num(view.width)] : [num(view.width), num(view.height)];
  const [start, extent] = side ? [num(anchor.y), num(anchor.height)] : [num(anchor.x), num(anchor.width)];
  const [near, far] = side ? [num(anchor.x), num(anchor.x) + num(anchor.width)] : [num(anchor.y), num(anchor.y) + num(anchor.height)];
  // From the panel's edge of the page to the popup.
  const cleared = Math.max(gap, (edge === "bottom" || edge === "right" ? breadth - near : far) + gap);
  const maxAlong = Math.max(0, length - 2 * margin);
  const maxAcross = Math.max(0, breadth - cleared - margin);
  const along = Math.min(num(side ? size.height : size.width), maxAlong);
  const wanted = align === "start" ? (rtl && !side ? start + extent - along : start)
    : (align === "screen" && !side ? length / 2 : start + extent / 2) - along / 2;
  const position = Math.round(Math.max(margin, Math.min(wanted, length - along - margin)));
  return {
    [side ? "top" : "left"]: position, [edge]: Math.round(cleared),
    maxWidth: Math.floor(side ? maxAcross : maxAlong), maxHeight: Math.floor(side ? maxAlong : maxAcross)
  };
}

/** The panel under a point of a monitor (logical pixels), or null. */
export function panelAt(point, layout) {
  for (const [id, r] of layout?.panels || []) {
    if (point.x >= r.x && point.x < r.x + r.width && point.y >= r.y && point.y < r.y + r.height) return { id, ...r };
  }
  return null;
}
