import { cssRectToLogical, edgeSurfaceCssPerLogical, edgeSurfaceOrigin } from "../../CoordinateSpace.js";
import { panelCssPerLogical } from "../../PanelGeometry.js";
// The panel's part of "show me how" and the welcome tour. The caption card lives in the
// system overlay, which covers only the workarea, so the panel outlines its own control: the
// first of the payload's targets that is on this panel and visible, plus every one of its "also"
// targets this panel has (a step may point at the dock and the tray together).
//   "applet:<id>"   an applet in this panel's layout (launcher, agenttrigger, quicksettings, ...)
//   "dock:<appId>"  that app's icon in this panel's dock
//   "dock:apps"     the dock's own show-apps / Start button (when the style shows one)

export const TOUR_TARGET_CLASS = "os-tour-target";

// The ring around the real control: a solid accent edge with a glow that breathes outward (review
// 2026-12-17: the old thin outline went unnoticed). The system overlay adds the arrow and dims the rest.
export const TOUR_HIGHLIGHT_STYLES = `
  .${TOUR_TARGET_CLASS} { position: relative; z-index: 2; border-radius: var(--os-radius-md, 10px);
    box-shadow: 0 0 0 3px var(--os-accent), 0 0 18px 6px color-mix(in srgb, var(--os-accent) 55%, transparent);
    animation: os-tour-pulse 1.4s ease-in-out infinite; }
  @keyframes os-tour-pulse {
    0%, 100% { box-shadow: 0 0 0 3px var(--os-accent), 0 0 18px 6px color-mix(in srgb, var(--os-accent) 55%, transparent), 0 0 0 3px color-mix(in srgb, var(--os-accent) 50%, transparent); }
    60% { box-shadow: 0 0 0 3px var(--os-accent), 0 0 26px 10px color-mix(in srgb, var(--os-accent) 40%, transparent), 0 0 0 14px color-mix(in srgb, var(--os-accent) 0%, transparent); } }
  @media (prefers-reduced-motion: reduce) { .${TOUR_TARGET_CLASS} { animation: none; } }
  :root[data-reduced-motion="true"] .${TOUR_TARGET_CLASS} { animation: none; }
`;

/** localStorage keys the panel and the system overlay share for the tour (the desktop's storage bus). */
export const TOUR_TARGET_KEY = "os-tour-target";
export const TOUR_CLICKED_KEY = "os-tour-clicked";
export const TOUR_CLOSED_KEY = "os-tour-closed";

/**
 * Where an element of this panel is on its output, in logical pixels, for the overlay's arrow. The panel spans the
 * edge it is docked to and hugs it otherwise, unless its place is given (`panel`, PanelGeometry); on a fractionally scaled output its CSS pixel is not a logical pixel
 * (the same reading as OsDesktopDock.surfaceOriginOnOutput and PanelMenuBar).
 */
export function tourTargetScreenRect(el, { edge = "top", panel = null, view = globalThis.window } = {}) {
  const r = el?.getBoundingClientRect?.();
  if (!r || !(r.width > 0) || !(r.height > 0)) return null;
  const cssPerLogical = panel ? panelCssPerLogical(panel, view) : edgeSurfaceCssPerLogical({ edge, view });
  const origin = panel || edgeSurfaceOrigin({ edge, view, cssPerLogical, round: value => value });
  return cssRectToLogical(r, { origin, cssPerLogical, round: "nearest" });
}

const cssEscape = (text) => (globalThis.CSS?.escape ? globalThis.CSS.escape(text) : String(text).replace(/["\\]/gu, "\\$&"));

const visible = (el) => {
  if (!el || el.isConnected === false) return false;
  const r = el.getBoundingClientRect?.();
  return Boolean(r && r.width > 0 && r.height > 0);
};

/** The element on this panel a target list points at, or null. applets: Map id -> applet. */
export function findTourTarget(applets, targets = []) {
  for (const target of Array.isArray(targets) ? targets : []) {
    const [kind, ...rest] = String(target || "").split(":");
    const name = rest.join(":");
    if (kind === "applet") {
      const el = applets?.get?.(name)?.element;
      if (visible(el)) return el;
    } else if (kind === "dock") {
      for (const applet of applets?.values?.() || []) {
        // The applet's own element holds the dock row and its apps button; the dock component's
        // element is searched too in case it is mounted elsewhere.
        for (const root of [applet?.element, applet?.dockComponent?.element]) {
          if (!root?.querySelector) continue;
          const el = name === "apps"
            ? root.querySelector(".os-dock-apps")
            : root.querySelector(`.os-dock-icon[data-app-id="${cssEscape(name)}"]`);
          if (visible(el)) return el;
        }
      }
    }
  }
  return null;
}

/** Every element a step outlines on this panel: the first target found, then each "also" target. */
export function findTourTargets(applets, payload = {}) {
  const found = [];
  const first = findTourTarget(applets, payload?.targets);
  if (first) found.push(first);
  for (const target of Array.isArray(payload?.also) ? payload.also : []) {
    const el = findTourTarget(applets, [target]);
    if (el && !found.includes(el)) found.push(el);
  }
  return found;
}

/**
 * Keeps the outlined controls of one step on a panel; cleared by the next caption, the end, or time. It also tells
 * the system overlay where the control is (TOUR_TARGET_KEY, for the arrow) and when the person clicked it
 * (TOUR_CLICKED_KEY: a tour step goes on by itself), and clears when the overlay's card closes (TOUR_CLOSED_KEY).
 */
export class TourHighlighter {
  constructor({ getApplets, getEdge = () => "top", getPanelWindow = () => null, getPanelRect = () => null, document: doc = globalThis.document, view = globalThis.window, storage = globalThis.localStorage, timeoutMs = 45000 }) {
    this.getApplets = getApplets;
    this.getEdge = getEdge;
    this.getPanelWindow = getPanelWindow;
    this.getPanelRect = getPanelRect;
    this.doc = doc;
    this.view = view;
    this.storage = storage;
    this.timeoutMs = timeoutMs;
    this.current = [];
    this._onStorage = (event) => {
      if (event?.key !== TOUR_CLOSED_KEY || !this._payloadId) return;
      let closed = null;
      try { closed = JSON.parse(event.newValue || "null"); } catch { closed = null; }
      if (!closed?.id || closed.id === this._payloadId) this.clear();
    };
    this.view?.addEventListener?.("storage", this._onStorage);
  }

  show(payload = {}) {
    this.clear();
    if (!payload?.targets?.length) return null;
    this._ensureStyles();
    const els = findTourTargets(this.getApplets(), payload);
    if (!els.length) return null;
    for (const el of els) el.classList.add(TOUR_TARGET_CLASS);
    this.current = els;
    this._payloadId = payload.id || null;
    this._publish(payload, els[0]);
    this._listenForClick(payload, els);
    // A tour step stays until the next step or the end; a one-off caption fades with its card.
    if (!payload.tour) this._timer = setTimeout(() => this.clear(), this.timeoutMs);
    return els[0];
  }

  _write(key, value) {
    try { this.storage?.setItem?.(key, JSON.stringify(value)); } catch { /* storage full or unavailable: the overlay just draws no arrow */ }
  }

  _publish(payload, el) {
    const edge = this.getEdge() || "top";
    const rect = tourTargetScreenRect(el, { edge, panel: this.getPanelRect(), view: this.view });
    // panelWindow: the overlay pins itself to this panel's output for the step, two outputs or one.
    if (rect) this._write(TOUR_TARGET_KEY, { id: payload.id || null, edge, rect, panelWindow: this.getPanelWindow?.() || null, at: Date.now() });
  }

  _listenForClick(payload, els) {
    if (!payload.tour || !payload.advanceOnClick) return;
    const onClick = () => this._write(TOUR_CLICKED_KEY, { id: payload.id || null, at: Date.now() });
    // Capture: the control's own handler still runs (it opens the launcher, Quick Settings, ...).
    for (const el of els) el.addEventListener?.("click", onClick, true);
    this._unlisten = () => { for (const el of els) el.removeEventListener?.("click", onClick, true); };
  }

  clear() {
    clearTimeout(this._timer);
    this._unlisten?.();
    this._unlisten = null;
    for (const el of this.current) el.classList.remove(TOUR_TARGET_CLASS);
    this.current = [];
    this._payloadId = null;
  }

  dispose() {
    this.clear();
    this.view?.removeEventListener?.("storage", this._onStorage);
  }

  _ensureStyles() {
    if (!this.doc?.head || this.doc.getElementById("os-tour-highlight-styles")) return;
    const style = this.doc.createElement("style");
    style.id = "os-tour-highlight-styles";
    style.textContent = TOUR_HIGHLIGHT_STYLES;
    this.doc.head.appendChild(style);
  }
}
