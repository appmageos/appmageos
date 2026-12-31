/**
 * One surface stacked above another in the system overlay.
 *
 * A request in lane "stacked" (Quick Look from the launcher's file results, for example) opens above the
 * surface that is showing instead of replacing it. The surface underneath stays rendered but inert: it
 * takes no pointer, focus or keys (its suspend() hook runs when it has one) and screen readers skip it.
 * Escape, an outside click or the stacked surface's own close end only the top one; the one underneath
 * comes back with focus where it was (resume()). One level: a second stacked request replaces the first.
 *
 * A question or a file window (lane "modal") is never replaced: someone waits for its answer. A menu or
 * the launcher opened meanwhile hides it, and it comes back with what was typed when that one closes.
 * For ANSWER_AFTER_MS it only shows: the second half of a double click must not land on its buttons. A key
 * held since before never answers it. The passphrase window is the exception: it closes, answered "no".
 *
 * The overlay keeps its single active surface (activeOverlay / activeTransient); this holds what is under it.
 */
export const ANSWER_AFTER_MS = 400;

export class OverlayStack {
  constructor() {
    this.under = null; // { key, transient, focus }
    this.returning = null; // { container, focus, timer }: back on the screen, not yet to be answered
    this.heldKey = null; // drops the repeats of a key held since before the question came back
  }

  get active() {
    return Boolean(this.under);
  }

  /** Whether a request opens above the surface showing now. */
  static stacks(request, overlay) {
    return request?.lane === "stacked" && Boolean(overlay.activeOverlay) && overlay.activeOverlay !== request.component;
  }

  /** Whether a request would take the place of a surface somebody waits for. */
  static covers(request, overlay) {
    return overlay.activeTransient?.lane === "modal" && overlay.activeOverlay !== "keyring_prompt" && request?.lane !== "modal" && Boolean(overlay.activeOverlay) && overlay.activeOverlay !== request.component;
  }

  /** Before the stacked surface opens: keep the current one, inert and suspended; `hide` also takes it off the screen. */
  push(overlay, { hide = false } = {}) {
    if (this.under) return; // one level; the current top is replaced by the overlay's normal open
    const key = overlay.activeOverlay;
    const waiting = this.settle(); // covered again before it could be answered: its focus is still to come
    const active = typeof document !== "undefined" ? document.activeElement : null;
    this.under = { key, transient: overlay.activeTransient, focus: active && active !== document.body ? active : waiting?.focus || null, hidden: hide };
    const container = overlay.containers?.[key];
    if (container) {
      container.inert = true;
      container.setAttribute("aria-hidden", "true");
      if (hide) { container.classList.remove("active"); container.style.display = "none"; } // "active" shows a dialog whatever its style says
    }
    overlay.instances?.[key]?.suspend?.();
  }

  /** Keys the overlay must leave shown and active while opening the surface on top. */
  keeps(key) {
    return this.under?.key === key;
  }

  /** The surface underneath, back as the active one; returns it, or null when nothing was stacked. */
  pop(overlay) {
    const under = this.under;
    if (!under) return null;
    this.under = null;
    const container = overlay.containers?.[under.key];
    if (container) {
      container.inert = Boolean(under.hidden);
      container.removeAttribute("aria-hidden");
      if (under.hidden) { container.style.removeProperty("display"); container.classList.add("active"); }
    }
    overlay.activeOverlay = under.key;
    overlay.activeTransient = under.transient;
    overlay.instances?.[under.key]?.resume?.();
    if (under.hidden) this._comeBack(container, under.focus);
    else giveFocus(under.focus);
    return under;
  }

  _comeBack(container, focus) {
    this.settle();
    const timer = setTimeout(() => { this.settle({ keepHeldKey: true }); giveFocus(focus); }, ANSWER_AFTER_MS);
    this.returning = { container, focus, timer };
    if (typeof document === "undefined" || !document.addEventListener) return;
    const onKey = (event) => {
      if (event.type === "keydown" && event.repeat) { event.preventDefault(); event.stopImmediatePropagation(); }
      else this._releaseHeldKey();
    };
    this.heldKey = onKey;
    for (const type of ["keydown", "keyup"]) document.addEventListener(type, onKey, true);
  }

  _releaseHeldKey() {
    if (this.heldKey) for (const type of ["keydown", "keyup"]) document.removeEventListener(type, this.heldKey, true);
    this.heldKey = null;
  }

  /** End the wait of a returned surface now (it is closed, covered or replaced); returns what was waiting. */
  settle({ keepHeldKey = false } = {}) {
    if (!keepHeldKey) this._releaseHeldKey();
    const waiting = this.returning;
    if (!waiting) return null;
    this.returning = null;
    clearTimeout(waiting.timer);
    if (waiting.container) waiting.container.inert = false;
    return waiting;
  }

  /** Whether a server close names the surface underneath. */
  isUnder(requestId, generation) {
    return Boolean(this.under?.transient) && this.under.transient.requestId === requestId && this.under.transient.generation === generation;
  }
}

function giveFocus(element) {
  if (element?.isConnected && typeof element.focus === "function") element.focus();
}
