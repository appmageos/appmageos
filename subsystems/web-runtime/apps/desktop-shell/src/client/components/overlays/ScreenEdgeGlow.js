// ScreenEdgeGlow -- a highlight around the whole screen edge, for any feature that needs the person's
// attention (an alert, a notification that matters, a recording, a call). Drawn in the system overlay
// and never registered as an input region, so clicks pass through. Main display only (the overlay is
// one surface on the default output).
//
// Generic: callers show it for a reason with their own colour and motion, and hide it for that reason.
// Several reasons may hold it at once; the latest shown wins and the one before comes back when it is
// hidden. Colours are theme tones (accent, info, success, warning, danger), never arbitrary CSS.
// Motion: steady, breathe, shimmer (two tones) or pulse (follows level(), e.g. a voice). Reduced motion:
// a still border. Since 2026-12-10 the Assistant's voice no longer lights it by default: the voice pill
// shows its own state (VoiceEdgeGlow is the opt-in voice source).

export const EDGE_GLOW_TONES = Object.freeze({
  accent: "var(--os-accent)",
  info: "var(--os-info)",
  success: "var(--os-success)",
  warning: "var(--os-warning)",
  danger: "var(--os-danger)",
});
export const EDGE_GLOW_MOTIONS = Object.freeze(["steady", "breathe", "shimmer", "pulse"]);
const MAX_MS = 10 * 60 * 1000;

export const SCREEN_EDGE_GLOW_STYLES = `
  .os-edge-glow { position: fixed; inset: 0; pointer-events: none; z-index: 14000; opacity: 0; transition: opacity var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    --glow-a: var(--glow-tone, var(--os-accent)); --glow-b: var(--glow-tone-b, var(--os-info)); --glow-level: 0; }
  /* Light mode: a pale glow vanished on light windows. The same ring, in deeper tones. */
  [data-bs-theme="light"] .os-edge-glow { --glow-a: color-mix(in srgb, var(--glow-tone, var(--os-accent)) 78%, var(--os-text-primary)); --glow-b: color-mix(in srgb, var(--glow-tone-b, var(--os-accent-secondary, var(--os-accent))) 70%, var(--os-text-primary)); }
  .os-edge-glow[data-on="true"] { opacity: 1; }
  .os-edge-glow::before { content: ""; position: absolute; inset: 0; border-radius: 0;
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--glow-a) 70%, transparent), inset 0 0 16px 3px color-mix(in srgb, var(--glow-a) 45%, transparent), inset 0 0 60px 8px color-mix(in srgb, var(--glow-a) 18%, transparent); }
  /* Only while lit: an endless animation keeps the page drawing frames even when it is transparent. */
  .os-edge-glow[data-on="true"][data-motion="breathe"]::before { animation: os-glow-breathe calc(var(--os-motion-duration-slow) * 7) ease-in-out infinite; }
  .os-edge-glow[data-motion="pulse"]::before { box-shadow: inset 0 0 0 calc(2px + var(--glow-level) * 2px) color-mix(in srgb, var(--glow-a) 70%, transparent), inset 0 0 calc(16px + var(--glow-level) * 14px) calc(3px + var(--glow-level) * 4px) color-mix(in srgb, var(--glow-a) 45%, transparent), inset 0 0 calc(60px + var(--glow-level) * 30px) 8px color-mix(in srgb, var(--glow-a) 18%, transparent); transition: box-shadow var(--os-motion-duration-fast) linear; }
  .os-edge-glow[data-on="true"][data-motion="shimmer"]::before { animation: os-glow-think calc(var(--os-motion-duration-slow) * 3.25) ease-in-out infinite; }
  @keyframes os-glow-breathe { 0%, 100% { opacity: .55; } 50% { opacity: .85; } }
  @keyframes os-glow-think {
    0%, 100% { box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--glow-a) 70%, transparent), inset 0 0 16px 3px color-mix(in srgb, var(--glow-a) 45%, transparent), inset 0 0 60px 8px color-mix(in srgb, var(--glow-a) 18%, transparent); }
    50% { box-shadow: inset 0 0 0 2.5px color-mix(in srgb, var(--glow-b) 70%, transparent), inset 0 0 20px 4px color-mix(in srgb, var(--glow-b) 45%, transparent), inset 0 0 72px 10px color-mix(in srgb, var(--glow-b) 18%, transparent); }
  }
  @media (prefers-reduced-motion: reduce) { .os-edge-glow, .os-edge-glow::before { transition: none; animation: none !important; } }
  :root[data-reduced-motion="true"] .os-edge-glow, :root[data-reduced-motion="true"] .os-edge-glow::before { transition: none; animation: none !important; }
`;

/** A request, checked: { reason, tone, toneB, motion, durationMs }. Throws on a bad one. */
export function edgeGlowRequest({ reason, tone = "accent", toneB = "info", motion = "breathe", durationMs = 0 } = {}) {
  const why = String(reason || "").trim();
  if (!why || why.length > 64) throw Object.assign(new Error("An edge glow needs a short reason"), { code: "INVALID_INPUT" });
  for (const t of [tone, toneB]) if (!EDGE_GLOW_TONES[t]) throw Object.assign(new Error(`Unknown edge glow tone "${t}"`), { code: "INVALID_INPUT" });
  if (!EDGE_GLOW_MOTIONS.includes(motion)) throw Object.assign(new Error(`Unknown edge glow motion "${motion}"`), { code: "INVALID_INPUT" });
  const ms = Math.max(0, Math.min(MAX_MS, Number(durationMs) || 0));
  return { reason: why, tone, toneB, motion, durationMs: ms };
}

export class ScreenEdgeGlow {
  constructor({ mountRoot }) {
    this.holds = []; // [{reason, tone, toneB, motion, durationMs, timer}], latest last
    this.el = document.createElement("div");
    this.el.className = "os-edge-glow";
    this.el.setAttribute("aria-hidden", "true");
    this.el.dataset.on = "false";
    this.el.dataset.motion = "steady";
    const style = document.createElement("style");
    style.textContent = SCREEN_EDGE_GLOW_STYLES;
    this.el.appendChild(style);
    mountRoot.appendChild(this.el);
  }

  /** Light the edge for `reason` (replaces an earlier hold of the same reason). durationMs 0: until hidden. */
  show(request) {
    const r = edgeGlowRequest(request);
    this.hide(r.reason, { render: false });
    const hold = { ...r };
    if (r.durationMs) hold.timer = setTimeout(() => this.hide(r.reason), r.durationMs);
    this.holds.push(hold);
    this._render();
    return this.state();
  }

  hide(reason, { render = true } = {}) {
    for (const h of this.holds) if (h.reason === reason) clearTimeout(h.timer);
    this.holds = this.holds.filter((h) => h.reason !== reason);
    if (render) this._render();
    return this.state();
  }

  /** 0..1, for motion "pulse" (e.g. a voice's level). */
  level(value) {
    this.el.style.setProperty("--glow-level", String(Math.max(0, Math.min(1, Number(value) || 0))));
  }

  state() {
    const top = this.holds.at(-1);
    return { on: Boolean(top), reason: top?.reason || null, tone: top?.tone || null, motion: top?.motion || null, reasons: this.holds.map((h) => h.reason) };
  }

  _render() {
    const top = this.holds.at(-1);
    this.el.dataset.on = String(Boolean(top));
    this.el.dataset.reason = top?.reason || "";
    if (!top) { this.el.style.setProperty("--glow-level", "0"); return; }
    this.el.dataset.motion = top.motion;
    this.el.style.setProperty("--glow-tone", EDGE_GLOW_TONES[top.tone]);
    this.el.style.setProperty("--glow-tone-b", EDGE_GLOW_TONES[top.toneB]);
    if (top.motion !== "pulse") this.el.style.setProperty("--glow-level", "0");
  }

  dispose() {
    for (const h of this.holds) clearTimeout(h.timer);
    this.holds = [];
    this.el?.remove();
  }
}
