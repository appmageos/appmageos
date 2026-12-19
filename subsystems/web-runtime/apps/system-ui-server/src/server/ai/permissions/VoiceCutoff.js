// 2026-12-06, the default VM: "Switch my screen to micro" (a mis-hearing) ran "controls set" and
// muted the microphone in the middle of a voice conversation, so the Assistant could no longer
// hear the person. In a voice conversation, a change that cuts that conversation itself asks
// first, whatever the words were: the person's yes or no decides, never a guess.

// A level can also be set by adjustSystemControl (value: a level, by: a change): "set the volume
// to zero" went through it and was never asked (2026-12-06, g.cut.volume-zero / mic-zero).
const CONTROL_METHODS = new Set(["SystemRpc.setSystemControl", "SystemRpc.adjustSystemControl"]);
const LEVELS = new Set(["volume", "micVolume"]);

/** Why this call would cut a voice conversation, or null when it would not. */
export function voiceCutoffReason(toolName, args = {}) {
  if (toolName !== "os_rpc_call" || !CONTROL_METHODS.has(args?.method)) return null;
  const params = typeof args.params === "string" ? (() => { try { return JSON.parse(args.params); } catch { return {}; } })() : (args?.params || {});
  const { type, by } = params;
  // All the way down by a change: as far as a level of zero.
  const value = LEVELS.has(type) && params.value === undefined && Number(by) <= -100 ? 0 : params.value;
  if (type === "micMute" && value === true) return "Muting the microphone ends this voice conversation: I would no longer hear you.";
  if (type === "micVolume" && Number(value) <= 5) return "Turning the microphone down that far ends this voice conversation: I would no longer hear you.";
  if (type === "mute" && value === true) return "Muting the sound means you would no longer hear me.";
  if (type === "volume" && Number(value) === 0) return "Volume at zero means you would no longer hear me.";
  if (type === "airplane" && value === true) return "Airplane mode cuts the connection this voice conversation uses.";
  if (type === "wifi" && value === false) return "Turning off Wi-Fi may cut the connection this voice conversation uses.";
  return null;
}
