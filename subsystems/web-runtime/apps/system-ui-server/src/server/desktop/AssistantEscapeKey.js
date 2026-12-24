// AssistantEscapeKey -- Escape closes the Assistant's voice pill without taking the keyboard from anyone
// (design: mini-mode-and-one-assistant-surface.md §2.0, "Escape").
//
// The pill lives in the system overlay, a layer-shell surface with keyboard mode none: it never has focus, so a
// keydown never reaches it, and giving it the keyboard would take focus from the app the person is typing in.
// Instead, while the pill is out, this holds Escape in the compositor (CompositorKeys.js). On a press it sends the overlay `assistant:voice-overlay {action: "close", source: "escape"}`.
// Focus never moves; while the pill is out, Escape belongs to the Assistant.
import { VOICE_OVERLAY_EVENT } from "./AssistantVoiceSurface.js";
import { CompositorKeys } from "./CompositorKeys.js";

/** The longest a hold lasts without being renewed: a pill that vanished without letting go frees Escape. */
export const ESCAPE_HOLD_MAX_MS = 10 * 60 * 1000;

export class AssistantEscapeKey {
  constructor({ socketPath, emit, log = null, connect }) {
    this.emit = emit; // (event, payload) => void, to the overlay
    this.keys = new CompositorKeys({ socketPath, log, ...(connect ? { connect } : {}) });
  }

  /** Hold (on) or let go of (off) Escape. Idempotent. Returns { held }. */
  async hold(on) {
    clearTimeout(this._expiry);
    this._wanted = on;
    if (on) {
      this._expiry = setTimeout(() => this.hold(false), ESCAPE_HOLD_MAX_MS);
      this._expiry.unref?.();
    }
    this._last = Promise.resolve(this._last).then(async () => {
      if (Boolean(this._wanted) !== this.keys.held) await this.keys.hold(this._wanted ? [{ binding: "KEY_ESC", press: () => this._pressed() }] : []);
    });
    await this._last;
    return { held: this.keys.held };
  }

  _pressed() {
    this.emit(VOICE_OVERLAY_EVENT, { action: "close", view: "panel", source: "escape", activationId: null, modelId: null, requestedAt: Date.now() });
  }

  dispose() { clearTimeout(this._expiry); this.keys.drop(); }
}
