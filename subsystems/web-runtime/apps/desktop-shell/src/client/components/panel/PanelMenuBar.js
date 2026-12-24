import { validCssPerLogical } from "../../CoordinateSpace.js";
/**
 * The panel's menu-bar behaviour ("click, then move"): while a menu that a panel applet opened is showing,
 * resting the pointer on another applet opens that applet's menu instead.
 *
 * One controller per panel, and the only place this behaviour lives (desktop-shell-integration-architecture.md,
 * "Panel menu bar"). The rules:
 *
 * - Armed only by the server's transient-surface state: an "interactive" surface whose record carries
 *   `owner: { kind: "panel-applet", panelId }` for this panel. A desktop context menu, a dialog, the launcher
 *   opened by its shortcut or a notification never carry that owner, so they never arm it. It disarms when that
 *   request ends (`transient-surface-ended`), when another interactive surface replaces it, and on reconnect.
 * - Pointer intent: a switch needs the pointer to stay on the other applet for `dwellMs`, and its movement over
 *   the last `dwellMs` must not be heading toward the open menu. "Heading toward" is the safe triangle used by
 *   macOS submenus and menu-aim: the pointer's position one dwell ago, and the two corners of the open menu's
 *   near edge (the edge facing the panel). A pointer inside that triangle (and actually moving toward the menu)
 *   is on its way to the menu, so the check waits; a resting pointer, or one moving along the panel, switches.
 * - Leaving the applet or the panel (downward, into the menu) cancels a pending switch; nothing here closes.
 *
 * Coordinates: the menu's rectangle comes from the overlay host in screen coordinates (its own viewport plus
 * the compositor's reserved insets); the panel's pointer positions are turned into screen coordinates from the
 * panel's edge and its own viewport. Everything is in logical pixels (both are layer-shell surfaces on the same
 * output), so HiDPI scale does not enter, and physical coordinates make right-to-left applet order irrelevant.
 */
export const PANEL_MENU_DWELL_MS = 150;
// How far apart the corners of the near edge are pushed, so a path aimed at the menu's corner still counts.
const CORNER_TOLERANCE_PX = 24;
// Movement smaller than this toward the menu is hand jitter, not a heading.
const MIN_APPROACH_PX = 2;
const HISTORY_MS = 600;

export function isPanelAppletOwner(record, panelId) {
  const owner = record?.owner;
  return Boolean(owner && owner.kind === "panel-applet" && owner.panelId === panelId && typeof owner.appletId === "string");
}

/** The two corners of `rect`'s edge that faces a panel on `edge`, widened by the tolerance. */
export function nearEdgeCorners(rect, edge, tolerance = CORNER_TOLERANCE_PX) {
  const { x, y, width, height } = rect;
  switch (edge) {
    case "bottom": return [{ x: x - tolerance, y: y + height }, { x: x + width + tolerance, y: y + height }];
    case "left": return [{ x, y: y - tolerance }, { x, y: y + height + tolerance }];
    case "right": return [{ x: x + width, y: y - tolerance }, { x: x + width, y: y + height + tolerance }];
    default: return [{ x: x - tolerance, y }, { x: x + width + tolerance, y }];
  }
}

function sign(p, a, b) {
  return (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
}

/** True when `p` lies inside (or on an edge of) the triangle a-b-c. */
export function inTriangle(p, a, b, c) {
  const d1 = sign(p, a, b), d2 = sign(p, b, c), d3 = sign(p, c, a);
  const negative = d1 < 0 || d2 < 0 || d3 < 0;
  const positive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(negative && positive);
}

/** The unit direction from a panel on `edge` toward the screen's middle (where its menus open). */
function inward(edge) {
  return { top: { x: 0, y: 1 }, bottom: { x: 0, y: -1 }, left: { x: 1, y: 0 }, right: { x: -1, y: 0 } }[edge] || { x: 0, y: 1 };
}

/**
 * Whether moving from `from` to `to` heads toward the open menu. With the menu's rectangle known, the safe
 * triangle decides; without it (no geometry reported yet) a move that goes more inward than along the panel does.
 */
export function headsTowardMenu(from, to, { edge = "top", rect = null } = {}) {
  if (!from || !to) return false;
  const dir = inward(edge);
  const dx = to.x - from.x, dy = to.y - from.y;
  const approach = dx * dir.x + dy * dir.y;
  if (approach < MIN_APPROACH_PX) return false;
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
    const along = Math.abs(dx * dir.y) + Math.abs(dy * dir.x);
    return approach > along;
  }
  const [c1, c2] = nearEdgeCorners(rect, edge);
  return inTriangle(to, from, c1, c2);
}

export class PanelMenuBar {
  /**
   * @param {object} options
   * @param {string} options.panelId this panel's id (the owner's panelId)
   * @param {() => string} options.readEdge the panel's edge: top, bottom, left, right
   * @param {() => {width:number,height:number}} options.readViewport the panel surface's own size
   * @param {() => number} [options.readCssPerLogical] the panel page's CSS pixels per logical pixel (1 unless
   *   WebKit gave this surface a different CSS pixel on a fractionally scaled output)
   * @param {() => {x:number,y:number}|null} [options.readOrigin] where the panel is on its monitor (logical pixels)
   * @param {(component:string, appletId:string) => any} options.onSwitch opens that applet's menu
   */
  constructor({ panelId, readEdge = () => "top", readViewport = () => ({ width: 0, height: 0 }), readCssPerLogical = () => 1, readOrigin = () => null, onSwitch,
    dwellMs = PANEL_MENU_DWELL_MS, now = () => Date.now(),
    // Wrapped: stored bare and called as this.setTimer, WebKit throws "Can only call Window.setTimeout on
    // instances of Window" (0.3.0, 2026-12-19), and hovering across the panel menus stopped switching them.
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) } = {}) {
    Object.assign(this, { panelId, readEdge, readViewport, readCssPerLogical, readOrigin, onSwitch, dwellMs, now, setTimer, clearTimer });
    this.open = null; // { requestId, generation, appletId, component, rect, screen }
    this.candidate = null; // { appletId, component }
    this.samples = [];
    this.timer = null;
  }

  get armed() { return Boolean(this.open); }

  /** A `transient-surface-open` record from the server. */
  noteOpen(record) {
    if (!record || record.lane === "passive" || record.lane === "ambient" || record.lane === "stacked") return;
    if (!isPanelAppletOwner(record, this.panelId)) { this.disarm(); return; }
    this.open = {
      requestId: record.requestId, generation: record.generation, appletId: record.owner.appletId,
      component: record.component, rect: record.geometry?.rect || null, screen: record.geometry?.screen || null
    };
    if (this.candidate?.appletId === this.open.appletId) this.cancelCandidate();
  }

  /** `transient-surface-geometry`: where the open menu is, in screen coordinates. */
  noteGeometry({ requestId, generation, rect, screen } = {}) {
    if (!this.open || this.open.requestId !== requestId || this.open.generation !== generation) return;
    this.open.rect = rect || null;
    this.open.screen = screen || null;
  }

  /** `transient-surface-ended`, or any other reason the open menu is gone. */
  noteEnded({ requestId } = {}) {
    if (!this.open) return;
    if (requestId && this.open.requestId !== requestId) return;
    this.disarm();
  }

  disarm() {
    this.open = null;
    this.cancelCandidate();
  }

  /** The panel surface's origin on the screen (it sits flush on its edge). */
  panelOrigin() {
    const known = this.readOrigin?.();
    if (known) return { x: known.x, y: known.y };
    const screen = this.open?.screen;
    const raw = this.readViewport() || {};
    const k = this.cssPerLogical();
    const view = { width: (raw.width || 0) / k, height: (raw.height || 0) / k };
    const edge = this.readEdge();
    if (!screen) return { x: 0, y: 0 };
    if (edge === "bottom") return { x: 0, y: Math.max(0, (screen.height || 0) - (view.height || 0)) };
    if (edge === "right") return { x: Math.max(0, (screen.width || 0) - (view.width || 0)), y: 0 };
    return { x: 0, y: 0 };
  }

  /** The panel page's CSS pixels per logical pixel; 1 when unknown. */
  cssPerLogical() {
    return validCssPerLogical(this.readCssPerLogical?.());
  }

  /** A pointer position in the panel's own (client) coordinates, kept in logical pixels. */
  notePointer(clientX, clientY) {
    const t = this.now();
    const k = this.cssPerLogical();
    this.samples.push({ x: clientX / k, y: clientY / k, t });
    while (this.samples.length > 2 && t - this.samples[0].t > HISTORY_MS) this.samples.shift();
  }

  enterApplet(appletId, component) {
    if (!this.open || !component || appletId === this.open.appletId) { this.cancelCandidate(); return; }
    if (this.candidate?.appletId === appletId) return;
    this.cancelCandidate();
    this.candidate = { appletId, component };
    this.schedule(this.dwellMs);
  }

  leaveApplet(appletId) {
    if (this.candidate?.appletId === appletId) this.cancelCandidate();
  }

  /** The pointer left the panel surface (into the menu, or anywhere else). */
  leavePanel() { this.cancelCandidate(); }

  cancelCandidate() {
    this.candidate = null;
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
  }

  schedule(ms) {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => { this.timer = null; this.check(); }, ms);
  }

  /** Where the pointer was one dwell ago, and where it is now, in screen coordinates. */
  recentPath() {
    if (!this.samples.length) return null;
    const t = this.now();
    const to = this.samples[this.samples.length - 1];
    let from = this.samples[0];
    for (const sample of this.samples) { if (t - sample.t <= this.dwellMs) { break; } from = sample; }
    const origin = this.panelOrigin();
    const screen = point => ({ x: point.x + origin.x, y: point.y + origin.y });
    return { from: screen(from), to: screen(to) };
  }

  movingTowardMenu() {
    const path = this.recentPath();
    if (!path) return false;
    return headsTowardMenu(path.from, path.to, { edge: this.readEdge(), rect: this.open?.rect });
  }

  check() {
    const candidate = this.candidate;
    if (!this.open || !candidate) return;
    // On the way to the open menu: look again shortly; the pointer either leaves the panel (cancelled) or rests.
    if (this.movingTowardMenu()) { this.schedule(Math.max(40, Math.round(this.dwellMs / 2))); return; }
    this.candidate = null;
    this.onSwitch?.(candidate.component, candidate.appletId);
  }
}
