// Which accounts give the Assistant its voice (policy since 2026-12-16). Listening (STT) and
// speech (TTS) come only from:
//   1. the AppMage Account (AppMage Cloud: Deepgram through the portal), or
//   2. the person's own Deepgram account.
// On-device voice stays available but is "not recommended: still being improved": it is never
// chosen automatically and never the default, only when the person picked it in Settings. Other
// providers' voice paths (Gemini, OpenAI realtime/TTS, ...) are kept in code but not offered or
// resolved for voice. One place decides this: readiness (AssistantReadiness), the resolver
// (resolveRealtimeVoiceAgentConfig) and Settings' voice pickers (AIAgentService._modelChoices).

export const VOICE_PROVIDERS = Object.freeze(["appmage-cloud", "deepgram"]);
/** The Settings routes that are the voice (live conversation). */
export const VOICE_ACTIVITIES = Object.freeze(["stt-realtime", "tts-streaming"]);
export const ON_DEVICE_VOICE_NOTE = "Not recommended: still being improved";

export const isLocalBackend = (b) => Boolean(b) && b.type !== "cloud_api" && b.type !== "cli_session";
export const isVoiceProvider = (b) => Boolean(b) && !isLocalBackend(b) && VOICE_PROVIDERS.includes(b.providerId);
export const isVoiceActivity = (activity) => VOICE_ACTIVITIES.includes(activity);

/**
 * Did the person pick on-device voice? A fixed Settings route for listening or speech that names
 * an on-device account (or, from older saves, an on-device provider id).
 */
export function localVoicePicked(settings, backends = []) {
  const local = (ref) => Boolean(ref) && backends.some((b) => isLocalBackend(b) && (b.id === ref || b.providerId === ref));
  return VOICE_ACTIVITIES.some((activity) => {
    const route = settings?.routing?.[activity];
    return route?.mode === "fixed" && local(route.backendId);
  }) || local(settings?.sttRealtimeProvider) || local(settings?.ttsStreamingProvider);
}

/** The accounts that may serve voice now: AppMage Cloud, own Deepgram, on-device only when picked. */
export function voiceBackends(backends = [], { localPicked = false } = {}) {
  return backends.filter((b) => isVoiceProvider(b) || (localPicked && isLocalBackend(b)));
}

const rank = (b) => (b.providerId === "appmage-cloud" ? 0 : b.providerId === "deepgram" ? 1 : 2);
const serves = (b, capability) => !capability || (b.capabilities || []).includes(capability);
const working = (b) => !b.health || b.health === "healthy";

/**
 * The account for one voice part (capability stt-realtime / tts / tts-streaming): the person's
 * fixed route when it is an allowed voice account, else AppMage Cloud, then own Deepgram, then
 * on-device only when picked. Null when none can.
 */
export function pickVoiceBackend(backends = [], { capability = null, route = null, localPicked = false } = {}) {
  const allowed = voiceBackends(backends, { localPicked }).filter((b) => serves(b, capability));
  if (route?.mode === "fixed" && route.backendId) {
    const fixed = allowed.find((b) => b.id === route.backendId || b.accountId === route.backendId);
    if (fixed && working(fixed)) return { backend: fixed, model: route.model || null };
  }
  const ordered = allowed.filter(working).sort((a, b) => rank(a) - rank(b));
  const first = ordered[0];
  return first ? { backend: first, model: null } : null;
}
