/**
 * One surface stacked above another in the system overlay.
 *
 * A request in lane "stacked" (Quick Look from the launcher's file results, for example) opens above the
 * surface that is showing instead of replacing it. The surface underneath stays rendered but inert: it
 * takes no pointer, focus or keys (its suspend() hook runs when it has one) and screen readers skip it.
 * Escape, an outside click or the stacked surface's own close end only the top one; the one underneath
 * comes back with focus where it was (resume()). One level: a second stacked request replaces the first.
 *
 * The overlay keeps its single active surface (activeOverlay / activeTransient); this holds what is under it.
 */
export class OverlayStack {
  constructor() {
    this.under = null; // { key, transient, focus }
  }

  get active() {
    return Boolean(this.under);
  }

  /** Whether a request opens above the surface showing now. */
  static stacks(request, overlay) {
    return request?.lane === "stacked" && Boolean(overlay.activeOverlay) && overlay.activeOverlay !== request.component;
  }

  /** Before the stacked surface opens: keep the current one, inert and suspended. */
  push(overlay) {
    if (this.under) return; // one level; the current top is replaced by the overlay's normal open
    const key = overlay.activeOverlay;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    this.under = { key, transient: overlay.activeTransient, focus: active && active !== document.body ? active : null };
    const container = overlay.containers?.[key];
    if (container) {
      container.inert = true;
      container.setAttribute("aria-hidden", "true");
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
      container.inert = false;
      container.removeAttribute("aria-hidden");
    }
    overlay.activeOverlay = under.key;
    overlay.activeTransient = under.transient;
    overlay.instances?.[under.key]?.resume?.();
    const focus = under.focus;
    if (focus?.isConnected && typeof focus.focus === "function") focus.focus();
    return under;
  }

  /** Whether a server close names the surface underneath. */
  isUnder(requestId, generation) {
    return Boolean(this.under?.transient) && this.under.transient.requestId === requestId && this.under.transient.generation === generation;
  }
}
