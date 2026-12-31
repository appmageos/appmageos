// subsystems/web-runtime/apps/system-ui-server/src/server/ai/models.config.js
//
// AppMageOS's curated model catalogue: maps providers, flagship LLMs,
// realtime STT/TTS, Image, and Video generation models.
// Consumed by AiAgentRpc.listModels() -> Settings and AI inference services.

import voices from "./voices.config.js";

export default {
  // Recommended-first defaults (2026-09-14, explicit product direction, reconciled after an
  // initial misread): Gemini 3.8 Flash is the single top/default recommendation for LLM,
  // Deepgram for realtime STT/TTS -- see `recommended` below for the full, catalog-referencing
  // priority list. Claude Sonnet
  // 5 and GPT-5.5 Mini ("Astra") are NOT deprioritized alternatives to Gemini -- they remain each
  // provider's own PROVIDER-SPECIFIC default (providerDefaults below), used when the user has
  // specifically configured that provider, a separate concept from the one global recommendation.
  // These top-level fields remain the last-resort fallback when NONE of the recommended models
  // are configured.
  // Per-minute limits model calls are paced under (CallPacer): "provider" applies to every model
  // of that provider, "provider:model" overrides it. Gemini limits are per project and model; these
  // are the paid Tier 1 table's Flash-Lite / Flash figures (ai.google.dev/gemini-api/docs/rate-limits)
  // and should match the project's Rate Limits page in AI Studio -- lower them there if needed.
  // A provider with no entry is not paced.
  rateLimits: {
    gemini: { rpm: 1000, tpm: 1000000 },
    // The portal gateway paces each account at 20 requests a minute (OSPortal AiGatewayService).
    "appmage-cloud": { rpm: 20 },
    "gemini:gemini-3.5-flash-lite": { rpm: 4000, tpm: 4000000 },
    "gemini:gemini-3.1-flash-lite": { rpm: 4000, tpm: 4000000 },
  },
  defaultProvider: "gemini",
  defaultModel: "gemini-3.8-flash",
  defaultAvatarModel: "gpt-5-mini",
  defaultSttModel: "whisper-1",
  defaultTtsModel: "tts-1",
  defaultRealtimeSttModel: "nova-2",
  defaultRealtimeTtsModel: "deepgram-aura-tts",
  defaultEmbeddingsModel: "text-embedding-3-small",
  defaultImageModel: "imagen-3.0-generate-002",
  defaultVideoModel: "veo-2.0-generate-001",

  // Explicit, priority-ordered recommendation lists. Nothing reads them at runtime any more: the
  // pickers' Auto choice comes from the server (ModelChoices `auto` / AIBackendManager
  // resolveBackend), and Settings' old client-side default pick (_getPreferredDefaultModel) was
  // removed 2026-12-07 as dead code. Kept as the product's stated order. Terra (gpt-6.1-terra) first for chat, then Gemini 4 Hydrogen / 3.8 Flash;
  // Claude Sonnet 5 / Astra are fallbacks in this list only when neither is configured, not a
  // ranking against them -- each provider's own default (below) is what's used once configured.
  recommended: {
    chat: ["gpt-6.1-terra", "gemini-4-hydrogen", "gemini-3.8-flash", "claude-sonnet-5", "gpt-5.5-mini"],
    stt: ["nova-3"],
    sttRealtime: ["nova-3"],
    ttsStreaming: ["deepgram-aura-tts"],
  },

  providerDefaults: {
    openai: {
      chat: "gpt-6.1-terra",
      avatar: "gpt-5-mini",
      stt: "whisper-1",
      tts: "tts-1",
      ttsVoice: "alloy",
      embeddings: "text-embedding-3-small",
      image: "dall-e-3",
      video: "sora",
    },
    gemini: {
      chat: "gemini-4-hydrogen",
      avatar: "gemini-3.1-flash-lite",
      stt: "gemini-speech-transcription",
      tts: "gemini-3.8-flash-tts",
      ttsVoice: "Puck",
      music: "lyria-3.5",
      "sound-effects": "lyria-3-clip-preview",
      embeddings: "text-embedding-004",
      image: "imagen-3.0-generate-002",
      video: "veo-2.0-generate-001",
    },
    anthropic: {
      // Haiku 5.5 for chat and the avatar (cheap, fast); Sonnet 5.5 for code.
      chat: "claude-haiku-5-5",
      avatar: "claude-haiku-5-5",
      codingAgent: "claude-sonnet-5-5",
      embeddings: "voyage-3-large",
      video: "runway-gen3",
    },
    deepseek: {
      chat: "deepseek-chat",
      avatar: "deepseek-v4-flash",
      codingAgent: "deepseek-reasoner",
      image: "flux-1.1-pro",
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
  },

  providers: {
    gemini: { name: "Google (Gemini)", supportsThinking: true },
    // AI through the AppMage Account (the portal's pooled gateway; Gemini-shaped API).
    "appmage-cloud": { name: "AppMage Cloud", supportsThinking: true },
    openai: { name: "OpenAI", supportsThinking: true },
    deepseek: { name: "DeepSeek", supportsThinking: true },
    anthropic: { name: "Anthropic (Claude)", supportsThinking: true },
    deepgram: { name: "Deepgram (Realtime Voice)", supportsThinking: false },
    elevenlabs: { name: "ElevenLabs (Expressive Voice)", supportsThinking: false },
  },

  models: [
    // ==========================================
    // --- Google Gemini (LLM) ---
    // ==========================================
    {
      id: "gemini-3.8-flash",
      name: "Gemini 3.8 Flash (Production Flagship)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gemini-3.5-flash",
      name: "Gemini 3.5 Flash (Production Flagship)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gemini-3.1-pro-preview",
      name: "Gemini 3.1 Pro (Deep Analysis Preview)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      // Newest low-cost Google tier (Gemini 4 family, cheapest of Hydrogen/Neon/Carbon/Argon,
      // only one with a free tier). Tool calling verified live 2026-12-02.
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen (Low-cost Gemini 4)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      // Newest Flash-Lite (GA 2026-07-21; minimal thinking by default). Candidate voice model
      // (comparison, 2026-12-05). Rejects a request whose last turn is the model's.
      id: "gemini-3.5-flash-lite",
      name: "Gemini 3.5 Flash Lite (Fast, low-cost)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      // AppMage Cloud's router model: Haiku through the portal for chat,
      // voice-mode turns and background workers. The older ids below stay accepted (a plan or a
      // saved choice that still names them keeps working).
      id: "appmage-haiku",
      name: "AppMage Cloud · haiku",
      provider: "appmage-cloud",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 200000,
      maxOutputTokens: 8192,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      // AppMage Cloud, older id: the basic model, served by Gemini 3.5 Flash-Lite through
      // the portal's AI gateway; weighted 0.5x in the plan's AI pool. Still accepted.
      id: "appmage-basic",
      name: "AppMage Cloud · basic",
      provider: "appmage-cloud",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1048576,
      maxOutputTokens: 8192,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    // The router: Google's models through the AppMage Account, `appmage-` + the upstream
    // name, so they read differently from the same model on the person's own Gemini key.
    {
      id: "appmage-gemini-3.5-flash-lite",
      name: "AppMage Cloud · gemini-3.5-flash-lite",
      provider: "appmage-cloud",
      upstreamModel: "gemini-3.5-flash-lite",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1048576,
      maxOutputTokens: 8192,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "appmage-gemini-4-hydrogen",
      name: "AppMage Cloud · gemini-4-hydrogen",
      provider: "appmage-cloud",
      upstreamModel: "gemini-4-hydrogen",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1048576,
      maxOutputTokens: 8192,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gemini-3.1-flash-lite",
      name: "Gemini 3.1 Flash Lite (Ultra-fast Companion)",
      provider: "gemini",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in", "audio-in", "video-in"],
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true },
    },

    // ==========================================
    // --- OpenAI (LLM) ---
    // ==========================================
    {
      // Tools + reasoning need /v1/responses for this model (OpenAIResponsesFormat.js).
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra (Fast Agentic)",
      provider: "openai",
      type: "chat",
      api: "responses",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true, computerUse: true },
    },
    {
      id: "gpt-5.5",
      name: "GPT-5.5 (Frontier Multimodal Reasoning)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gpt-5.5-pro",
      name: "GPT-5.5 Pro (Deepest Reasoning)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gpt-5.4",
      name: "GPT-5.4 (High-Efficiency Reasoning)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gpt-5.4-mini",
      name: "GPT-5.4 Mini (Fast Reasoning)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true },
    },
    {
      id: "gpt-5.5-mini",
      name: "GPT-5.5 Mini \"Astra\" (Fast Reasoning)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 400000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "gpt-5-mini",
      name: "GPT-5 Mini (Compact Agentic)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 200000,
      maxOutputTokens: 64000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true },
    },
    {
      id: "gpt-5-nano",
      name: "GPT-5 Nano (Ultra-Fast Lightweight)",
      provider: "openai",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 128000,
      maxOutputTokens: 32000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true },
    },

    // ==========================================
    // --- DeepSeek (LLM) ---
    // ==========================================
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek-V4-Pro (Flagship Reasoning)",
      provider: "deepseek",
      type: "chat",
      modality: "text",
      modalities: ["text-in", "text-out"],
      contextWindow: 131072,
      maxOutputTokens: 32768,
      capabilities: { reasoning: true, toolUse: true, streaming: true, agentic: true },
    },
    {
      id: "deepseek-v4-flash",
      name: "DeepSeek-V4-Flash (High Throughput)",
      provider: "deepseek",
      type: "chat",
      modality: "text",
      modalities: ["text-in", "text-out"],
      contextWindow: 131072,
      maxOutputTokens: 32768,
      capabilities: { reasoning: true, toolUse: true, streaming: true },
    },
    {
      id: "deepseek-reasoner",
      name: "DeepSeek Reasoner (R2 Deep Logic)",
      provider: "deepseek",
      type: "chat",
      modality: "text",
      modalities: ["text-in", "text-out"],
      contextWindow: 131072,
      maxOutputTokens: 32768,
      capabilities: { reasoning: true, toolUse: true, streaming: true },
    },
    {
      id: "deepseek-chat",
      name: "DeepSeek Chat (V3.2 Conversational)",
      provider: "deepseek",
      type: "chat",
      modality: "text",
      modalities: ["text-in", "text-out"],
      contextWindow: 131072,
      maxOutputTokens: 32768,
      capabilities: { reasoning: true, toolUse: true, streaming: true },
    },

    // ==========================================
    // --- Anthropic Claude (LLM) ---
    // ==========================================
    // Current Claude models (Anthropic model table, checked 2026-12-03): 1M context, 128K output,
    // API ids use hyphens (claude-haiku-4-5, not 4.5); Claude 3.7 Sonnet is retired (removed 2026-12-10).
    // adaptive thinking whose depth is set with output_config.effort.
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5 (Recommended Frontier Coding & Reasoning)",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 64000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6 (Frontier Coding & Reasoning)",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 64000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6 (Maximum Intelligence)",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 1000000,
      maxOutputTokens: 64000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true, agentic: true },
    },
    {
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5 (Ultra-fast Agentic)",
      provider: "anthropic",
      type: "chat",
      modality: "multimodal",
      modalities: ["text-in", "text-out", "image-in"],
      contextWindow: 200000,
      maxOutputTokens: 64000,
      capabilities: { reasoning: true, toolUse: true, multimodal: true, streaming: true },
    },

    // ==========================================
    // --- Realtime & Batch Speech-to-Text (STT) ---
    // ==========================================
    {
      id: "nova-2",
      name: "Deepgram Nova-2 (Default Realtime STT - $0.0043/min)",
      provider: "deepgram",
      type: "stt",
      realtime: true,
      latency: "<200ms",
      pricing: { perMinute: 0.0043 },
    },
    {
      id: "nova-3",
      name: "Deepgram Nova-3 (Recommended STT - $0.0077/min)",
      provider: "deepgram",
      type: "stt",
      realtime: true,
      latency: "<180ms",
      pricing: { perMinute: 0.0077 },
    },
    // Deepgram through the router: billed to the AppMage plan's listening minutes.
    {
      id: "appmage-nova-3",
      name: "AppMage Cloud · nova-3",
      provider: "appmage-cloud",
      upstreamModel: "nova-3",
      type: "stt",
      realtime: true,
      latency: "<200ms",
    },
    {
      id: "whisper-1",
      name: "OpenAI Whisper (Universal Multilingual STT)",
      provider: "openai",
      type: "stt",
      realtime: false,
      pricing: { perMinute: 0.006 },
    },
    // local-ai-engine (local-ai-engine-architecture.md §9): had NO entry here at all before this
    // fix -- VoiceSelectorRpc.getVoices() iterates this file, not the AI model catalog
    // (LocalModelCatalog.js), so the Settings voice picker had zero visibility into local STT/TTS
    // even though they're fully wired end-to-end at the AIInferenceManager layer. `id` matches
    // LOCAL_MODEL_CATALOG's default T0 picks (LocalModelCatalogService.DEFAULT_SET_BY_TIER) --
    // the real per-machine default varies by hardware tier, this is just the catalogue-listing
    // identity, same relationship every other provider's id-vs-actual-served-model already has.
    {
      id: "moonshine-tiny",
      name: "Local Moonshine (On-Device STT, Free)",
      provider: "local-ai-engine",
      type: "stt",
      realtime: true,
      pricing: { perMinute: 0 },
    },

    // ==========================================
    // --- Realtime & Expressive Text-to-Speech (TTS) ---
    // ==========================================
    {
      id: "deepgram-aura-tts",
      name: "Deepgram Aura-2 (Realtime Expressive TTS - <150ms)",
      provider: "deepgram",
      type: "tts",
      realtime: true,
      latency: "<150ms",
      pricing: { per1MChars: 15.00 },
      voices: voices.deepgram,
    },
    // Deepgram Aura-2 through the router: billed to the plan's speech allowance.
    {
      id: "appmage-aura-2",
      name: "AppMage Cloud · aura-2",
      provider: "appmage-cloud",
      upstreamModel: "aura-2",
      type: "tts",
      realtime: true,
      latency: "<200ms",
      voices: voices.deepgram,
    },
    // On-device voices: the ids of LocalModelCatalog.js.
    // No explicit `voices` array -- the underlying sherpa-onnx VITS/piper model genuinely has
    // exactly one voice (unlike Deepgram/OpenAI/ElevenLabs, which each expose several), so
    // VoiceSelectorRpc.getVoices()'s own fallback branch (`else if (model.type === "tts")`)
    // correctly surfaces a single "default" voice option rather than this file fabricating a
    // named voice id for a model that doesn't have one.
    {
      id: "piper-en-ljspeech",
      name: "Local Piper, woman's voice (On-Device TTS, Free)",
      provider: "local-ai-engine",
      type: "tts",
      realtime: true,
      pricing: { per1MChars: 0 },
    },
    {
      id: "piper-en-norman",
      name: "Local Piper, man's voice (On-Device TTS, Free)",
      provider: "local-ai-engine",
      type: "tts",
      realtime: true,
      pricing: { per1MChars: 0 },
    },
    {
      // Retired in LocalModelCatalog.js: only offered where it is on disk.
      id: "piper-en-single",
      name: "Local Piper, earlier voice (On-Device TTS, Free)",
      provider: "local-ai-engine",
      type: "tts",
      realtime: true,
      pricing: { per1MChars: 0 },
    },
    {
      id: "kokoro-82m",
      name: "Local Kokoro (On-Device TTS, Free)",
      provider: "local-ai-engine",
      type: "tts",
      realtime: true,
      pricing: { per1MChars: 0 },
      voices: voices.kokoro,
    },
    {
      id: "eleven_flash_v2_5",
      name: "ElevenLabs Flash v2.5 (Realtime Low Latency TTS)",
      provider: "elevenlabs",
      type: "tts",
      realtime: true,
      latency: "<250ms",
      pricing: { per1MChars: 7.50 },
      voices: voices.elevenlabs,
    },
    {
      id: "eleven_multilingual_v2",
      name: "ElevenLabs Multilingual v2 (High-Fidelity Expressive TTS)",
      provider: "elevenlabs",
      type: "tts",
      realtime: false,
      pricing: { per1MChars: 15.00 },
      voices: voices.elevenlabs,
    },
    {
      id: "tts-1",
      name: "OpenAI TTS-1 (Standard Voice Synthesis)",
      provider: "openai",
      type: "tts",
      realtime: false,
      pricing: { per1MChars: 15.00 },
      voices: voices.openai,
    },
    {
      id: "tts-1-hd",
      name: "OpenAI TTS-1 HD (High-Definition Voice)",
      provider: "openai",
      type: "tts",
      realtime: false,
      pricing: { per1MChars: 30.00 },
      voices: voices.openai,
    },
    {
      id: "gemini-speech-transcription",
      name: "Gemini Native Audio Transcription (Multilingual STT)",
      provider: "gemini",
      type: "stt",
      realtime: false,
      pricing: { per1MChars: 0.15 },
    },
    // Gemini speech generation (ai.google.dev/gemini-api/docs/speech-generation,
    // checked 2026-12-02): Flash for expressive, high-fidelity narration; Flash-Lite
    // for volume. Both take a natural-language style direction and return 24 kHz PCM.
    {
      id: "gemini-3.8-flash-tts",
      name: "Gemini 3.8 Flash TTS (Expressive, High-Fidelity)",
      provider: "gemini",
      type: "tts",
      realtime: false,
      pricing: { per1MChars: 10.00 },
      voices: voices.gemini,
    },
    {
      id: "gemini-3.8-flash-lite-tts",
      name: "Gemini 3.8 Flash-Lite TTS (Fast, High-Volume)",
      provider: "gemini",
      type: "tts",
      realtime: false,
      pricing: { per1MChars: 5.00 },
      voices: voices.gemini,
    },

    // ==========================================
    // --- Vector & Semantic Search (Embeddings) ---
    // ==========================================
    {
      id: "text-embedding-004",
      name: "Google Gemini text-embedding-004 (768d High Precision)",
      provider: "gemini",
      type: "embeddings",
      dimensions: 768,
      maxInputTokens: 2048,
    },
    {
      id: "text-embedding-3-small",
      name: "OpenAI text-embedding-3-small (1536d Efficient)",
      provider: "openai",
      type: "embeddings",
      dimensions: 1536,
      maxInputTokens: 8191,
    },
    {
      id: "text-embedding-3-large",
      name: "OpenAI text-embedding-3-large (3072d Frontier)",
      provider: "openai",
      type: "embeddings",
      dimensions: 3072,
      maxInputTokens: 8191,
    },
    {
      id: "voyage-3-large",
      name: "Voyage AI voyage-3-large (1024d State-of-the-Art)",
      provider: "anthropic",
      type: "embeddings",
      dimensions: 1024,
      maxInputTokens: 32000,
    },

    // ==========================================
    // --- Image Generation ---
    // ==========================================
    {
      id: "imagen-3.0-generate-002",
      name: "Google Imagen 3 (Photorealistic Synthesis)",
      provider: "gemini",
      type: "image_generation",
      modality: "image",
    },
    {
      id: "dall-e-3",
      name: "OpenAI DALL-E 3 (High Prompt Adherence)",
      provider: "openai",
      type: "image_generation",
      modality: "image",
    },
    {
      id: "flux-1.1-pro",
      name: "Flux 1.1 Pro (Next-Gen Open Image Synthesis)",
      provider: "deepseek",
      type: "image_generation",
      modality: "image",
    },

    // ==========================================
    // --- Video Generation ---
    // ==========================================
    {
      id: "veo-2.0-generate-001",
      name: "Google Veo 2 (High-Definition Video)",
      provider: "gemini",
      type: "video_generation",
      modality: "video",
    },
    {
      id: "sora",
      name: "OpenAI Sora (Cinematic Video Synthesis)",
      provider: "openai",
      type: "video_generation",
      modality: "video",
    },
    {
      id: "runway-gen3",
      name: "Runway Gen-3 Alpha (Motion Video Generation)",
      provider: "anthropic",
      type: "video_generation",
      modality: "video",
    },

    // ==========================================
    // --- Audio & Sound Effects Generation ---
    // ==========================================
    {
      id: "eleven-music-gen-1",
      name: "ElevenLabs Music Generation",
      provider: "elevenlabs",
      type: "music_generation",
      modality: "audio",
    },
    // Google Lyria (music + sound effects through the common API; GeminiProvider). Priced per
    // request, not per second: about $0.08 per lyria-3.5 song, $0.04 per 30 s clip (2026-12-02).
    // Output carries a SynthID watermark; lyria-3 models are legacy next to lyria-3.5.
    {
      id: "lyria-3.5",
      name: "Lyria 3.5 (Songs, music beds - up to a few minutes)",
      provider: "gemini",
      type: "music",
      pricing: { perRequest: 0.08 },
      capabilities: { vocals: true, lyrics: true, instrumental: true, imageInput: true, formats: ["mp3", "wav"] },
    },
    {
      id: "lyria-3-clip-preview",
      name: "Lyria 3 Clip (30 s clips, loops, sound effects)",
      provider: "gemini",
      type: "music",
      pricing: { perRequest: 0.04 },
      capabilities: { vocals: true, instrumental: true, fixedDurationSeconds: 30, formats: ["mp3"] },
    },
    {
      // Real API model id (verified live 2026-12-02); used for the `sound-effects` activity.
      id: "eleven_text_to_sound_v2",
      name: "ElevenLabs Sound Effects (0.5-30 s, recommended for SFX)",
      provider: "elevenlabs",
      type: "sfx_generation",
      modality: "audio",
    },
  ],
};
