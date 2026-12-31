// subsystems/web-runtime/apps/system-ui-server/src/server/ai/AICapabilities.js
// Canonical capabilities and activity definitions for AppMageOS AI subsystem.

export const AI_CAPABILITIES = {
  CHAT: "chat",
  VISION: "vision",
  EMBEDDINGS: "embeddings",
  STT: "stt",
  STT_REALTIME: "stt-realtime",
  TTS: "tts",
  TTS_STREAMING: "tts-streaming",
  VOICE_REALTIME: "voice-realtime",
  CODING_AGENT: "coding-agent",
  TOOL_AGENT: "tool-agent",
  // Generated audio (not speech): music beds/songs, and short sound effects.
  MUSIC: "music",
  SOUND_EFFECTS: "sound-effects",
};

export const AI_ACTIVITIES = {
  CHAT: "chat",
  VISION: "vision",
  EMBEDDINGS: "embeddings",
  AVATAR: "avatar",
  STT: "stt",
  TTS: "tts",
  VOICE_REALTIME: "voice-realtime",
  CODING_AGENT: "coding-agent",
  TOOL_AGENT: "tool-agent",
  MUSIC: "music",
  SOUND_EFFECTS: "sound-effects",
};

export const PROVIDER_CAPABILITY_MAP = {
  openai: [
    AI_CAPABILITIES.CHAT,
    AI_CAPABILITIES.VISION,
    AI_CAPABILITIES.EMBEDDINGS,
    AI_CAPABILITIES.STT,
    AI_CAPABILITIES.TTS,
    AI_CAPABILITIES.VOICE_REALTIME,
    AI_CAPABILITIES.CODING_AGENT,
    AI_CAPABILITIES.TOOL_AGENT,
  ],
  gemini: [
    AI_CAPABILITIES.CHAT,
    AI_CAPABILITIES.VISION,
    AI_CAPABILITIES.EMBEDDINGS,
    AI_CAPABILITIES.STT,
    AI_CAPABILITIES.TTS,
    AI_CAPABILITIES.CODING_AGENT,
    AI_CAPABILITIES.TOOL_AGENT,
    AI_CAPABILITIES.MUSIC, // Lyria
    AI_CAPABILITIES.SOUND_EFFECTS, // Lyria clip model
  ],
  anthropic: [
    AI_CAPABILITIES.CHAT,
    AI_CAPABILITIES.VISION,
    AI_CAPABILITIES.TOOL_AGENT,
    AI_CAPABILITIES.CODING_AGENT,
  ],
  deepseek: [
    AI_CAPABILITIES.CHAT,
    AI_CAPABILITIES.TOOL_AGENT,
    AI_CAPABILITIES.CODING_AGENT,
  ],
  deepgram: [
    AI_CAPABILITIES.STT,
    AI_CAPABILITIES.STT_REALTIME,
    AI_CAPABILITIES.TTS,
    AI_CAPABILITIES.TTS_STREAMING,
  ],
  // Only sound effects are implemented in ai/providers/ElevenLabsProvider.js today; TTS is
  // not, so it is not advertised (routing must never pick a backend that can't answer).
  elevenlabs: [
    AI_CAPABILITIES.SOUND_EFFECTS,
  ],
  // local-ai-engine (local-ai-engine-architecture.md §9): registered via
  // AIBackendManager.registerLocalBackend(), not an Online Account -- capabilities/models here
  // are informational (DEFAULT_MODELS_PER_PROVIDER), the real per-machine model list comes from
  // AIInferenceService's registerLocalBackend() call (LOCAL_MODEL_CATALOG), since it varies by
  // hardware tier. STT_REALTIME only, no batch STT (§3: local STT is streaming-only).
  "local-ai-engine": [
    AI_CAPABILITIES.CHAT,
    AI_CAPABILITIES.TOOL_AGENT,
    AI_CAPABILITIES.EMBEDDINGS,
    AI_CAPABILITIES.STT_REALTIME,
    AI_CAPABILITIES.TTS,
    // LocalAIProvider.streamSpeech() genuinely exists (sentence-buffered chunks, not Deepgram's
    // true word-level stream -- a real, disclosed granularity difference, not a reason to
    // withhold the tag). Kept in sync with AIInferenceService.js's capabilitiesByKind, the
    // actually-authoritative source for a registered local backend's capabilities list -- this
    // map is informational only for local (see this constant's own header comment).
    AI_CAPABILITIES.TTS_STREAMING,
  ],
};

export const DEFAULT_MODELS_PER_PROVIDER = {
  // Recommendation priority (2026-09-14, explicit product direction): Anthropic (Claude Sonnet
  // 5) is the recommended default chat model, not Gemini -- Gemini is flagged least reliably
  // available right now, kept fully functional but no longer the implicit top pick. See
  // models.config.js's `recommended` block for the full, catalog-referencing priority list.
  // Kept in step with models.config.js providerDefaults (2026-12-02).
  gemini: {
    chat: "gemini-4-hydrogen",
    avatar: "gemini-4-hydrogen",
    vision: "gemini-4-hydrogen",
    embeddings: "text-embedding-004",
    stt: "gemini-speech-transcription",
    tts: "gemini-3.8-flash-tts",
    ttsVoice: "Puck",
    music: "lyria-3.5",
    "sound-effects": "lyria-3-clip-preview",
  },
  openai: {
    chat: "gpt-6.1-terra",
    avatar: "gpt-5-mini",
    vision: "gpt-5.4",
    embeddings: "text-embedding-3-small",
    stt: "whisper-1",
    tts: "tts-1",
  },
  anthropic: {
    chat: "claude-haiku-5-5",
    avatar: "claude-haiku-5-5",
    vision: "claude-sonnet-5-5",
    codingAgent: "claude-sonnet-5-5",
  },
  deepseek: {
    chat: "deepseek-v4-pro",
    avatar: "deepseek-v4-flash",
    codingAgent: "deepseek-reasoner",
  },
  // AppMage Cloud, "the router": chat models come from the plan (cheapest first);
  // these are its Deepgram voice models through the portal.
  "appmage-cloud": {
    stt: "appmage-nova-3",
    sttRealtime: "appmage-nova-3",
    tts: "appmage-aura-2",
    ttsStreaming: "appmage-aura-2",
    ttsVoice: "aura-2-thalia-en",
  },
  deepgram: {
    stt: "nova-3",
    sttRealtime: "nova-3",
    tts: "deepgram-aura-tts",
    ttsStreaming: "deepgram-aura-tts",
    ttsVoice: "aura-2-thalia-en",
  },
  elevenlabs: {
    "sound-effects": "eleven_text_to_sound_v2",
    tts: "eleven_multilingual_v2",
    ttsStreaming: "eleven_flash_v2_5",
    ttsVoice: "Rachel",
  },
  // Static T0-safe fallback only -- the real per-machine default is hardware-tier-dependent
  // (LocalModelCatalogService.computeDefaultSet(), local-ai-engine-architecture.md §3), computed
  // at AIInferenceService boot, not a fixed value. This entry exists so any code path reading
  // DEFAULT_MODELS_PER_PROVIDER["local-ai-engine"] directly before that computation runs gets
  // something safe rather than undefined. Deliberately NOT keyed "local" -- that's
  // AIBackendManager's own generic fallback providerId for any unlabeled local backend (see
  // ai-backend-manager.test.js's Ollama-style test double), and hijacking it broke that
  // unrelated default-model resolution (regression caught by the existing test suite).
  "local-ai-engine": {
    chat: "lfm2.5-1.2b-instruct",
    embeddings: "all-minilm-l6-v2",
    stt: "moonshine-tiny",
    tts: "piper-en-ljspeech",
  },
};
