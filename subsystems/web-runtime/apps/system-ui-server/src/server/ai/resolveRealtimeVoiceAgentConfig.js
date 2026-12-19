// subsystems/web-runtime/apps/system-ui-server/src/server/ai/resolveRealtimeVoiceAgentConfig.js
//
// Shared by RealtimeAiRpc.startVoiceSession() (the wakeword/desktop-agent voice path) and
// AgentVoiceSession.open() (the VOIP phone-call path). Both used to independently hardcode
// `sttProvider: settings.sttRealtimeProvider || "deepgram"` / same for tts -- meaning realtime
// voice ALWAYS tried Deepgram regardless of whether any Deepgram account was actually connected,
// even on a fresh machine where local-ai-engine is the only configured backend (text chat already
// correctly auto-resolves to local-ai-engine via AIBackendManager.resolveBackend(); voice mode did
// not, since it never called that resolver at all). A user saying the wake word on a fresh
// install got a chime, a launched Agent window, and then a silent failure ("No account for AI
// provider 'deepgram'") -- not the working local-first experience local-ai-engine-architecture.md
// exists for.
//
// Fix: reuse the exact same resolveBackend({capability}) auto-selection chat already uses --
// prefers a healthy, explicitly-connected cloud account (Deepgram today) when one exists, and
// falls back to local-ai-engine automatically when it doesn't, with zero special-casing here.
//
// Voice policy (ai/voicePolicy.js): voice comes only from AppMage Cloud, then the
// person's own Deepgram account, then on-device only when the person picked it in Settings. Other
// providers are not resolved for voice, and the on-device engine is never chosen automatically.
// A fixed Settings route (routing["stt-realtime"/"tts-streaming"]) is the person's choice; the
// flat sttRealtimeProvider/ttsStreamingProvider fields carry shipped defaults ("deepgram") that
// nobody chose, so they are not a choice here.
import { AI_CAPABILITIES } from "./AICapabilities.js";
import { localVoicePicked, pickVoiceBackend } from "./voicePolicy.js";

/** One voice part through the policy: { providerId, model } or null. */
async function resolvePart(backendManager, backends, settings, { capability, activity, localPicked }) {
  const picked = pickVoiceBackend(backends, { capability, route: settings?.routing?.[activity], localPicked });
  if (!picked) return null;
  const { backend } = picked;
  let model = picked.model;
  if (!model) {
    const resolved = await backendManager.resolveBackend?.({ capability, activity, backendId: backend.id, mode: "fixed", ignoreRouting: true }).catch(() => null);
    model = resolved?.model || null;
  }
  return { providerId: backend.providerId, model };
}

export async function resolveRealtimeVoiceAgentConfig(service, settings, agentName) {
  const name = agentName || settings.name || "Assistant";
  const backendManager = service?.backendManager;

  let sttProvider = null;
  let sttModel = null;
  let ttsProvider = null;
  let ttsModel = null;

  const backends = typeof backendManager?.listBackends === "function" ? await backendManager.listBackends({}).catch(() => null) : null;
  if (Array.isArray(backends)) {
    const localPicked = localVoicePicked(settings, backends);
    const stt = await resolvePart(backendManager, backends, settings, { capability: AI_CAPABILITIES.STT_REALTIME, activity: "stt-realtime", localPicked });
    const tts = await resolvePart(backendManager, backends, settings, { capability: AI_CAPABILITIES.TTS_STREAMING, activity: "tts-streaming", localPicked })
      || await resolvePart(backendManager, backends, settings, { capability: AI_CAPABILITIES.TTS, activity: "tts-streaming", localPicked });
    if (stt) { sttProvider = stt.providerId; sttModel = stt.model; }
    if (tts) { ttsProvider = tts.providerId; ttsModel = tts.model; }
    const chosen = (activity) => settings?.routing?.[activity]?.mode === "fixed" ? settings.routing[activity].model || null : null;
    sttModel = chosen("stt-realtime") && stt ? chosen("stt-realtime") : sttModel;
    ttsModel = chosen("tts-streaming") && tts ? chosen("tts-streaming") : ttsModel;
  } else {
    // No backend list (a test double, early start): the historical explicit fields.
    sttProvider = settings.sttRealtimeProvider || null;
    sttModel = settings.sttRealtimeModel || null;
    ttsProvider = settings.ttsStreamingProvider || null;
    ttsModel = settings.ttsStreamingModel || null;
  }

  // Nothing can serve voice: the Deepgram-shaped defaults (the session then fails with the
  // readiness sentence; readiness already says voice is unavailable, so this is rarely reached).
  sttProvider = sttProvider || "deepgram";
  sttModel = sttModel || (settings.sttModel?.startsWith("nova") ? settings.sttModel : "nova-2");
  ttsProvider = ttsProvider || "deepgram";
  ttsModel = ttsModel || (settings.ttsModel?.includes("aura") ? settings.ttsModel : "deepgram-aura-tts");
  // AppMage Cloud's voice is Deepgram through the router: the same Deepgram voices apply.
  const deepgramVoices = ttsProvider === "deepgram" || ttsProvider === "appmage-cloud";
  const ttsVoice = settings.ttsStreamingVoice
    || (deepgramVoices ? (settings.ttsVoice?.startsWith("aura") ? settings.ttsVoice : (ttsProvider === "deepgram" ? "aura-asteria-en" : "aura-2-thalia-en")) : undefined);

  return { name, sttProvider, sttModel, ttsProvider, ttsModel, ttsVoice };
}
