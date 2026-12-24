// Keyboard use of the desktop's panels and menus. Tab already walks the controls;
// this adds what a mouse-free person still lacks: the arrow keys move to the control in that
// direction on screen (so grids of toggles, lists of notifications and rows of buttons all work
// the same way, whatever their markup), Enter and Space press a non-button control, and the panel
// can put focus on its first control when it opens. The focus ring itself comes from the shared
// :focus-visible rule, so it shows for the keyboard only.

import { fieldOwnsKey } from "@appmage/app-sdk/component";

export const FOCUSABLE = [
  "button:not([disabled])", "a[href]", "input:not([disabled]):not([type=hidden])", "select:not([disabled])",
  "textarea:not([disabled])", "[tabindex]:not([tabindex='-1'])", "[role=button]:not([aria-disabled=true])",
].join(",");

const ARROWS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** Whether the focused control uses the arrow keys itself (text, sliders, selects). */
export function ownsArrows(element) {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable) return true;
  if (tag === "INPUT") return !["button", "checkbox", "radio", "submit", "reset", "color", "file"].includes(String(element.type || "text").toLowerCase());
  return Boolean(element.closest?.("[data-own-arrows]"));
}

/**
 * The candidate an arrow key goes to: the nearest whose centre lies that way, favouring ones in
 * line (a row for Left/Right, a column for Up/Down). Rects are {left, top, width, height}.
 * Returns its index, or -1 when nothing lies that way.
 */
export function pickInDirection(from, candidates, key) {
  const cx = (r) => r.left + r.width / 2;
  const cy = (r) => r.top + r.height / 2;
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  let best = -1;
  let bestScore = Infinity;
  candidates.forEach((rect, index) => {
    if (!rect || rect === from) return;
    const along = horizontal ? (cx(rect) - cx(from)) * sign : (cy(rect) - cy(from)) * sign;
    if (along <= 1) return;
    // Sideways distance outside the overlap of the two boxes: zero when they share a row/column.
    const across = horizontal
      ? Math.max(0, Math.max(from.top, rect.top) - Math.min(from.top + from.height, rect.top + rect.height))
      : Math.max(0, Math.max(from.left, rect.left) - Math.min(from.left + from.width, rect.left + rect.width));
    const offset = horizontal ? Math.abs(cy(rect) - cy(from)) : Math.abs(cx(rect) - cx(from));
    const score = along + across * 4 + offset * 0.5;
    if (score < bestScore) { bestScore = score; best = index; }
  });
  return best;
}

const shown = (element) => {
  if (element.hidden || element.closest?.("[hidden], [aria-hidden=true], .hidden")) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};

/** Arrow-key and Enter/Space handling for one panel's root element. */
export class OverlayKeyboardNav {
  constructor(root) {
    this.root = root;
    this.onKeyDown = this.onKeyDown.bind(this);
  }

  attach() {
    this.root?.addEventListener("keydown", this.onKeyDown);
    return this;
  }

  detach() {
    this.root?.removeEventListener("keydown", this.onKeyDown);
  }

  focusables() {
    return [...(this.root?.querySelectorAll(FOCUSABLE) || [])].filter(shown);
  }

  /** Focus the first control, unless focus is already inside the panel. */
  focusFirst() {
    if (!this.root || this.root.contains(document.activeElement)) return;
    this.focusables()[0]?.focus({ preventScroll: true });
  }

  onKeyDown(event) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || fieldOwnsKey(event)) return;
    const active = document.activeElement;
    if ((event.key === "Enter" || event.key === " ") && active?.getAttribute?.("role") === "button" && !/^(BUTTON|A|INPUT)$/u.test(active.tagName)) {
      event.preventDefault();
      active.click();
      return;
    }
    if (!ARROWS.has(event.key) || ownsArrows(active)) return;
    const items = this.focusables();
    if (!items.length) return;
    if (!this.root.contains(active) || !items.includes(active)) {
      event.preventDefault();
      items[0].focus({ preventScroll: false });
      return;
    }
    const rects = items.map((element) => element.getBoundingClientRect());
    const to = pickInDirection(rects[items.indexOf(active)], rects, event.key);
    if (to < 0) return;
    event.preventDefault();
    items[to].focus();
  }
}

/** Up/Down/Home/End within a vertical menu; returns the index to focus, or null. */
export function menuIndex(key, index, count) {
  if (!count) return null;
  switch (key) {
    case "ArrowDown": return index < 0 ? 0 : (index + 1) % count;
    case "ArrowUp": return index < 0 ? count - 1 : (index - 1 + count) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}
