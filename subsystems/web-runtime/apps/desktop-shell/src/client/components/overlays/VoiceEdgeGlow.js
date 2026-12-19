// VoiceEdgeGlow -- the voice session as a source for the generic screen-edge highlight (ScreenEdgeGlow,
// screen-edge glow spec §3). Listening breathes (accent), thinking shimmers between accent and info, speaking pulses
// with the playback level. Opt-in since 2026-12-10: voice shows its state in the Assistant's
// pill border instead, so OsSystemOverlay does not create this by default; a feature that wants the
// whole screen edge to follow a voice call can attach it to the overlay's edge glow.
import { GLOW_OFF, nextGlowState } from "./voiceEdgeGlowState.js";

const EVENTS = ["agentResponse", "voice_session_ended", "agent:voice-level"];
export const VOICE_GLOW_REASON = "voice";
const LOOK = Object.freeze({
  listening: { tone: "accent", motion: "breathe" },
  thinking: { tone: "accent", toneB: "info", motion: "shimmer" },
  speaking: { tone: "info", motion: "pulse" },
});

export class VoiceEdgeGlow {
  constructor({ glow, socket, rpc = null }) {
    this.glow = glow;
    this.socket = socket;
    this.rpc = rpc;
    this.state = GLOW_OFF;
    this._handlers = EVENTS.map((event) => [event, (payload) => this.handle(event, payload)]);
    for (const [event, handler] of this._handlers) this.socket?.on?.(event, handler);
    // The end event may have been missed (server restart, reconnect): ask whether a session is
    // still on, so the glow never stays lit over nothing.
    this._onConnect = () => this.recheck();
    this.socket?.on?.("connect", this._onConnect);
  }

  get phase() { return this.state.phase; }

  async recheck() {
    if (this.state.phase === "off" || typeof this.rpc !== "function") return;
    try {
      const status = await this.rpc("RealtimeAiRpc.getVoiceSessionStatus", {});
      if (!status?.voiceSessionId || (this.state.sessionId && status.voiceSessionId !== this.state.sessionId)) this.handle("voice_session_ended", {});
    } catch (error) {
      this.log.warn("Voice glow: session check failed", { error: error?.message });
    }
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  handle(event, payload = {}) {
    if (event === "agent:voice-level") {
      if (this.state.phase === "speaking" && payload?.source === "playback") this.glow?.level((Number(payload?.rms) || 0) * 4);
      return;
    }
    const next = nextGlowState(this.state, event, payload);
    if (next.phase === this.state.phase && next.sessionId === this.state.sessionId) return;
    this.state = next;
    if (next.phase === "off") this.glow?.hide(VOICE_GLOW_REASON);
    else this.glow?.show({ reason: VOICE_GLOW_REASON, ...LOOK[next.phase] });
  }

  dispose() {
    for (const [event, handler] of this._handlers || []) this.socket?.off?.(event, handler);
    this._handlers = null;
    if (this._onConnect) this.socket?.off?.("connect", this._onConnect);
    if (this.state.phase !== "off") this.glow?.hide(VOICE_GLOW_REASON);
  }
}
