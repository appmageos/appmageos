// subsystems/web-runtime/apps/system-ui-server/src/server/ai/voices.config.js
//
// Curated catalogue of realtime voices supported across AI providers.
// Consumed by AiAgentSettingsPanel and AIAgentService for voice selection.

export default {
  deepgram: [
    // Aura-2 (current generation; ids verified live 2026-12-02)
    { id: "aura-2-thalia-en", name: "Thalia (Aura-2, English US - Clear)", gender: "female", provider: "deepgram" },
    { id: "aura-2-andromeda-en", name: "Andromeda (Aura-2, English US - Casual)", gender: "female", provider: "deepgram" },
    { id: "aura-2-helena-en", name: "Helena (Aura-2, English US - Caring)", gender: "female", provider: "deepgram" },
    { id: "aura-2-luna-en", name: "Luna (Aura-2, English US - Friendly)", gender: "female", provider: "deepgram" },
    { id: "aura-2-athena-en", name: "Athena (Aura-2, English US - Calm)", gender: "female", provider: "deepgram" },
    { id: "aura-2-apollo-en", name: "Apollo (Aura-2, English US - Confident)", gender: "male", provider: "deepgram" },
    { id: "aura-2-arcas-en", name: "Arcas (Aura-2, English US - Natural)", gender: "male", provider: "deepgram" },
    { id: "aura-2-orion-en", name: "Orion (Aura-2, English US - Approachable)", gender: "male", provider: "deepgram" },
    { id: "aura-2-odysseus-en", name: "Odysseus (Aura-2, English US - Calm)", gender: "male", provider: "deepgram" },
    { id: "aura-2-zeus-en", name: "Zeus (Aura-2, English US - Deep)", gender: "male", provider: "deepgram" },
    // Aura (first generation)
    // Female Voices
    { id: "aura-asteria-en", name: "Asteria (English, US - Expressive)", gender: "female", provider: "deepgram" },
    { id: "aura-luna-en", name: "Luna (English, US - Calm)", gender: "female", provider: "deepgram" },
    { id: "aura-stella-en", name: "Stella (English, US - Energetic)", gender: "female", provider: "deepgram" },
    { id: "aura-athena-en", name: "Athena (English, UK - Authoritative)", gender: "female", provider: "deepgram" },
    { id: "aura-hera-en", name: "Hera (English, US - Warm)", gender: "female", provider: "deepgram" },
    // Male Voices
    { id: "aura-orion-en", name: "Orion (English, US - Confident)", gender: "male", provider: "deepgram" },
    { id: "aura-arcas-en", name: "Arcas (English, US - Natural)", gender: "male", provider: "deepgram" },
    { id: "aura-perseus-en", name: "Perseus (English, US - Friendly)", gender: "male", provider: "deepgram" },
    { id: "aura-angus-en", name: "Angus (English, IE - Distinct)", gender: "male", provider: "deepgram" },
    { id: "aura-orpheus-en", name: "Orpheus (English, US - Melodic)", gender: "male", provider: "deepgram" },
    { id: "aura-helios-en", name: "Helios (English, UK - Crisp)", gender: "male", provider: "deepgram" },
    { id: "aura-zeus-en", name: "Zeus (English, US - Deep)", gender: "male", provider: "deepgram" },
  ],
  openai: [
    { id: "alloy", name: "Alloy (Neutral)", gender: "neutral", provider: "openai" },
    { id: "echo", name: "Echo (Warm)", gender: "male", provider: "openai" },
    { id: "fable", name: "Fable (British)", gender: "male", provider: "openai" },
    { id: "onyx", name: "Onyx (Deep)", gender: "male", provider: "openai" },
    { id: "nova", name: "Nova (Energetic)", gender: "female", provider: "openai" },
    { id: "shimmer", name: "Shimmer (Clear)", gender: "female", provider: "openai" },
    { id: "coral", name: "Coral (Expressive)", gender: "female", provider: "openai" },
    { id: "sage", name: "Sage (Calm)", gender: "female", provider: "openai" },
  ],
  elevenlabs: [
    { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel (Calm, Realtime)", gender: "female", provider: "elevenlabs" },
    { id: "AZnzlk1XvdvUeBnXmlld", name: "Domi (Strong, Realtime)", gender: "female", provider: "elevenlabs" },
    { id: "EXAVITQu4vr4xnSDxMaL", name: "Bella (Soft, Realtime)", gender: "female", provider: "elevenlabs" },
    { id: "ErXwobaYiN019PkySvjV", name: "Antoni (Well-rounded, Realtime)", gender: "male", provider: "elevenlabs" },
    { id: "VR6AewLTigWG4xSOukaG", name: "Arnold (Crisp, Realtime)", gender: "male", provider: "elevenlabs" },
    { id: "pNInz6obpgDQGcFmaJgB", name: "Adam (Deep, Realtime)", gender: "male", provider: "elevenlabs" },
  ],
  gemini: [
    { id: "Puck", name: "Puck (Energetic, Natural)", gender: "male", provider: "gemini" },
    { id: "Charon", name: "Charon (Deep, Resonant)", gender: "male", provider: "gemini" },
    { id: "Kore", name: "Kore (Calm, Soft)", gender: "female", provider: "gemini" },
    { id: "Fenrir", name: "Fenrir (Authoritative)", gender: "male", provider: "gemini" },
    { id: "Aoede", name: "Aoede (Warm, Expressive)", gender: "female", provider: "gemini" },
  ],
  kokoro: [
    // The names the speech server knows (KOKORO_VOICES in local-speech-server); the first one is its default.
    { id: "af_heart", name: "Heart (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_alloy", name: "Alloy (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_aoede", name: "Aoede (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_bella", name: "Bella (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_jessica", name: "Jessica (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_kore", name: "Kore (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_nicole", name: "Nicole (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_nova", name: "Nova (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_river", name: "River (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_sarah", name: "Sarah (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "af_sky", name: "Sky (American English)", gender: "female", accent: "american", provider: "local-ai-engine" },
    { id: "am_adam", name: "Adam (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_echo", name: "Echo (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_eric", name: "Eric (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_fenrir", name: "Fenrir (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_liam", name: "Liam (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_michael", name: "Michael (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_onyx", name: "Onyx (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_puck", name: "Puck (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
    { id: "am_santa", name: "Santa (American English)", gender: "male", accent: "american", provider: "local-ai-engine" },
  ],
};
