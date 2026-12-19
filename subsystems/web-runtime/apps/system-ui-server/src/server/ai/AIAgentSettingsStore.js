// subsystems/web-runtime/apps/system-ui-server/src/server/ai/AIAgentSettingsStore.js
//
// System-wide (not per-user) persistence for the single configured AI agent's
// admin settings: enabled/provider/model/avatarModel/name/systemPrompt.
// API keys are stored securely in KeyringService.

import path from "node:path";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AI_DEVICE_POLICY_DIR, writeAiDevicePolicy } from "./AiDevicePolicy.js";

const SETTINGS_DIR = AI_DEVICE_POLICY_DIR;
const SETTINGS_FILE = path.join(SETTINGS_DIR, "settings.json");

const DEFAULTS = {
  enabled: true,
  provider: "openai",
  model: "gpt-5.4-mini",
  avatarProvider: "openai",
  avatarModel: "gpt-5-mini",
  name: "Assistant",
  systemPrompt: "You are the AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine.",

  // Realtime Voice Mode (Live conversations)
  voiceModeEnabled: false,
  sttRealtimeProvider: "deepgram",
  sttRealtimeModel: "nova-2",
  ttsStreamingProvider: "deepgram",
  ttsStreamingModel: "deepgram-aura-tts",
  ttsStreamingVoice: "aura-2-thalia-en",

  // Standard Voice (STT & TTS)
  standardVoiceEnabled: true,
  sttProvider: "openai",
  sttModel: "whisper-1",
  sttVoice: "",
  ttsProvider: "openai",
  ttsModel: "tts-1",
  ttsVoice: "alloy",

  // Knowledge & Vector Embeddings (Semantic Search / RAG)
  embeddingsEnabled: true,
  embeddingsProvider: "openai",
  embeddingsModel: "text-embedding-3-small",

  // Image & Vision Generation
  imageGenEnabled: true,
  imageGenProvider: "openai",
  imageGenModel: "dall-e-3",

  // Video & Motion Generation
  videoGenEnabled: false,
  videoGenProvider: "openai",
  videoGenModel: "sora",
};

export class AIAgentSettingsStore extends BaseClass {
  constructor(appServer) {
    super(appServer);
    this.settingsFile = SETTINGS_FILE;
  }

  async read() {
    const raw = await this.readJson(this.settingsFile, {}, { quarantineCorrupt: true });
    return { ...DEFAULTS, ...raw };
  }

  async write(partialSettings) {
    const current = await this.read();
    const merged = { ...current, ...partialSettings };
    // Root-owned device policy (AiDevicePolicy.js); a test's own file is written directly.
    if (this.settingsFile === SETTINGS_FILE) await writeAiDevicePolicy(this.appServer, "settings", merged);
    else await this.writeJson(this.settingsFile, merged, { mode: 0o644 });
    return merged;
  }
}
