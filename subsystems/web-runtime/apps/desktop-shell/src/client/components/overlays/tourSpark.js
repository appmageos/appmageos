// Spark (the desktop avatar) hosts the welcome tour ("are you involving voice and Spark ... and
// falling back?"). Flow and fallbacks: project/docs/architecture/design/ui/settings-history-and-privacy-indicators.md
// ("Welcome tour v2"). The card always says which mode it is in before any sound plays, and never falls back
// silently (first-run spec §1):
//   voice  Spark is on, AssistantReadiness says voice works (the step's payload.voice, from the server) and the
//          language has a voice: Spark speaks each caption and points at the control.
//   silent Spark is on but cannot speak (voice not ready, or no voice for this language): it still points.
//   muted  the person chose "Read instead" (kept for the tour in this user's storage).
//   text   Spark is off: card, arrow and dim only. The tour never turns Spark on.

export const TOUR_NARRATE_KEY = "os-tour-narrate";
/** Languages Spark's voice speaks (first-run spec §3: Aura-2 voices for English and Spanish only). */
export const VOICE_LANGUAGES = Object.freeze(["en", "es"]);

/** Why Spark can't speak, in a newcomer's words (no provider names in the welcome; those are in
 * Settings). Keyed by the step's voice.why from the server's readiness. */
export const SILENT_NOTES = Object.freeze({
  "sign-in": "Sign in to your AppMage Account to hear Spark. For now I'll show the steps as text.",
  offline: "You're offline, so Spark can't speak yet. For now I'll show the steps as text.",
  unavailable: "Spark can't speak right now, so the tour is text only.",
});

/** The mode for a step and the one line the card shows for it (an i18n key; the caller translates). */
export function narrationMode({ sparkAvailable, voice = {}, language = "en", muted = false } = {}) {
  if (!sparkAvailable) return { mode: "text", note: "Spark is off, so this tour is text only. You can turn Spark on in Settings › Assistant." };
  const lang = String(language || "en").toLowerCase().split(/[-_]/u)[0];
  if (voice?.ready !== true) return { mode: "silent", note: SILENT_NOTES[voice?.why] || SILENT_NOTES.unavailable };
  if (!VOICE_LANGUAGES.includes(lang)) return { mode: "silent", note: "Spoken narration isn't available in your language yet." };
  if (muted) return { mode: "muted", note: "Spark's voice is off. You can read along." };
  return { mode: "voice", note: "Spark reads each step aloud." };
}

const area = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/**
 * Where Spark stands for a step: in clear space beside the card or near the target, never over an open window's
 * content (review 2026-12-17: Spark covered the installer's text). Candidates are the card's four sides, below
 * or beside the target, and the screen's side gutters at the card's height; the one covering the least window, then
 * nearest the card, wins. The card and the target are never covered. All rectangles in overlay CSS px; returns
 * Spark's centre as fractions of the viewport.
 */
// The desktop's icons sit along the start edge: between two equally clear gutters, the far one wins.
const ICON_SIDE = 60;

export function sparkSpot({ card, target = null, windows = [], vw, vh, size = { width: 180, height: 220 } }) {
  const w = Math.max(40, Number(size?.width) || 180);
  const h = Math.max(40, Number(size?.height) || 220);
  const gap = 16;
  const cx = card.x + card.width / 2;
  const cy = card.y + card.height / 2;
  const centres = [
    [card.x + card.width + gap + w / 2, cy], [card.x - gap - w / 2, cy],
    [cx, card.y + card.height + gap + h / 2], [cx, card.y - gap - h / 2],
    [vw - w / 2 - gap, cy], [w / 2 + gap, cy, ICON_SIDE],
  ];
  if (target) {
    const tx = target.x + target.width / 2;
    const below = Math.max(0, target.y + target.height) + gap + h / 2;
    centres.push([tx, below], [tx + target.width / 2 + gap + w / 2, below], [tx - target.width / 2 - gap - w / 2, below]);
  }
  let best = null;
  for (const [x0, y0, extra = 0] of centres) {
    const x = Math.min(vw - w / 2, Math.max(w / 2, x0));
    const y = Math.min(vh - h / 2, Math.max(h / 2, y0));
    const box = { x: x - w / 2, y: y - h / 2, width: w, height: h };
    const blocked = area(box, card) + (target ? area(box, target) : 0);
    const covered = windows.reduce((sum, win) => sum + area(box, win), 0);
    const score = blocked * 100 + covered + Math.hypot(x - cx, y - cy) * 0.5 + extra;
    if (!best || score < best.score) best = { x, y, score, covered, blocked };
  }
  return { x: best.x / vw, y: best.y / vh, covered: best.covered, blocked: best.blocked };
}

export class TourSpark {
  /** avatar: the AgentAvatarLayer (isAvailable / host / stopHosting), or null. */
  constructor({ avatar = null, storage = globalThis.localStorage } = {}) {
    this.avatar = avatar;
    this.storage = storage;
  }

  get available() {
    try { return Boolean(this.avatar?.isAvailable?.()); } catch { return false; }
  }

  get muted() {
    try { return this.storage?.getItem?.(TOUR_NARRATE_KEY) === "off"; } catch { return false; }
  }

  setMuted(muted) {
    try { this.storage?.setItem?.(TOUR_NARRATE_KEY, muted ? "off" : "on"); } catch { /* not kept: still muted now */ }
    if (muted) this.stop();
  }

  mode(payload, language) {
    return narrationMode({ sparkAvailable: this.available, voice: payload?.voice, language, muted: this.muted });
  }

  /**
   * Present a step: glide beside the card, then wave (hello) or point toward the target, and speak when the mode
   * is voice. card/target: CSS rectangles; vw/vh: the viewport. Never throws; Spark failing leaves the card as it is.
   */
  async present({ mode, text, card, target, windows = [], vw, vh, hello = false, reducedMotion = false }) {
    if (!this.available || !card) return false;
    this.stop();
    let size = null;
    try { size = this.avatar.footprint?.() || null; } catch { size = null; }
    const spot = sparkSpot({ card, target, windows, vw, vh, size: size || undefined });
    const at = reducedMotion ? null : { x: spot.x, y: spot.y };
    const pointX = target ? Math.min(1, Math.max(0, (target.x + target.width / 2) / vw)) : null;
    try {
      return await this.avatar.host({ at, wave: hello, pointX, text: mode === "voice" ? text : null });
    } catch {
      return false;
    }
  }

  /** The tour is over: Spark is quiet and goes back to its own place. */
  leave() {
    try { Promise.resolve((this.avatar?.endHosting || this.avatar?.stopHosting)?.call(this.avatar)).catch(() => null); } catch { /* the card is gone either way */ }
  }

  stop() {
    try { this.avatar?.stopHosting?.(); } catch { /* nothing to stop */ }
  }
}
