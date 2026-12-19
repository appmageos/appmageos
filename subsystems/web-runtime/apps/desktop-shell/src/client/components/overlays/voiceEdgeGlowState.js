// The screen-edge glow's state, from the voice session's broadcast events.
// Pure, so it is testable without a DOM: next(state, event, payload) -> state.

export const GLOW_OFF = Object.freeze({ phase: "off", sessionId: null });

export function nextGlowState(state = GLOW_OFF, event, payload = {}) {
  const sid = payload?.voiceSessionId || null;
  const on = state.phase !== "off";
  // A different session's late events never move the glow of the current one.
  const other = on && sid && state.sessionId && sid !== state.sessionId;
  if (event === "voice_session_ended") return other ? state : GLOW_OFF;
  if (other) return state;
  if (event === "agentResponse") {
    if (payload.type === "status") {
      if (payload.status === "listening") return { phase: "listening", sessionId: sid || state.sessionId };
      if (payload.status === "speaking") return { phase: "speaking", sessionId: sid || state.sessionId };
      return state;
    }
    if (!on) return state;
    if (payload.type === "interrupt") return { ...state, phase: "listening" };
    if (payload.type === "voice_transcript" && payload.isFinal && payload.speaker === "user" && state.phase === "listening") {
      return { ...state, phase: "thinking" };
    }
  }
  return state;
}
