// server/core/voice/engines/VoiceEngineFactory.js
// 100% AppBuilder Framework VoiceEngineFactory.

import { CustomRealtimeVoiceEngine } from "./CustomRealtimeVoiceEngine.js";

export class VoiceEngineFactory {
  static async create(appServer, context) {
    return new CustomRealtimeVoiceEngine(appServer, context);
  }
}
