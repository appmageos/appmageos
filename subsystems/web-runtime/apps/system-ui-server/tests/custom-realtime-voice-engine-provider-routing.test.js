import { test, expect, describe } from "bun:test";

import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

/** Regression coverage for a real bug: agentConfig.sttProvider/ttsProvider (computed by
 * resolveRealtimeVoiceAgentConfig.js in RealtimeAiRpc/AgentVoiceSession) were previously
 * read nowhere in this engine -- it always called AIInferenceManager with no `provider` option,
 * silently relying on hardcoded Deepgram-shaped model names instead of whichever backend was
 * actually resolved/configured (local-ai-engine included). */
function makeFakeAiInfManager() {
  const startLiveTranscriptionCalls = [];
  const streamSpeechCalls = [];
  return {
    startLiveTranscriptionCalls, streamSpeechCalls,
    async startLiveTranscription(model, options) {
      startLiveTranscriptionCalls.push({ model, options });
      return { sendAudio: () => {}, close: () => {} };
    },
    async* streamSpeech(model, textIterator, options) {
      streamSpeechCalls.push({ model, options });
    },
  };
}

describe("CustomRealtimeVoiceEngine reads and forwards agentConfig.sttProvider/ttsProvider", () => {
  test("start() stores sttProvider/ttsProvider from agentConfig", async () => {
    const engine = new CustomRealtimeVoiceEngine(
      { getService: async () => ({ manager: makeFakeAiInfManager() }) },
      { agentConfig: { sttProvider: "local-ai-engine", sttModel: "moonshine-tiny", ttsProvider: "local-ai-engine", ttsModel: "piper-en-single" }, systemContext: {} },
    );
    engine._connectSTT = async () => {};
    await engine.start();

    expect(engine.sttProvider).toBe("local-ai-engine");
    expect(engine.ttsProvider).toBe("local-ai-engine");
  });

  test("_connectSTT passes provider through to AIInferenceManager.startLiveTranscription", async () => {
    const aiInfManager = makeFakeAiInfManager();
    const engine = new CustomRealtimeVoiceEngine(
      { getService: async (name) => (name === "AIInferenceService" ? { manager: aiInfManager } : { converse: async () => {} }) },
      { agentConfig: { sttProvider: "local-ai-engine", sttModel: "moonshine-tiny" }, systemContext: {} },
    );
    await engine.start();

    expect(aiInfManager.startLiveTranscriptionCalls.length).toBe(1);
    expect(aiInfManager.startLiveTranscriptionCalls[0].model).toBe("moonshine-tiny");
    expect(aiInfManager.startLiveTranscriptionCalls[0].options.provider).toBe("local-ai-engine");
  });

  test("ttsVoice defaults to undefined for a non-deepgram provider, not the Deepgram voice id", async () => {
    const engine = new CustomRealtimeVoiceEngine(
      { getService: async () => ({ manager: makeFakeAiInfManager() }) },
      { agentConfig: { ttsProvider: "local-ai-engine", ttsModel: "piper-en-single" }, systemContext: {} },
    );
    engine._connectSTT = async () => {};
    await engine.start();

    expect(engine.ttsVoice).toBeUndefined();
  });

  test("ttsVoice defaults to the Aura-2 voice aura-2-thalia-en for the deepgram provider (the same default as AppMage Cloud)", async () => {
    const engine = new CustomRealtimeVoiceEngine(
      { getService: async () => ({ manager: makeFakeAiInfManager() }) },
      { agentConfig: { ttsProvider: "deepgram", ttsModel: "deepgram-aura-tts" }, systemContext: {} },
    );
    engine._connectSTT = async () => {};
    await engine.start();

    expect(engine.ttsVoice).toBe("aura-2-thalia-en");
  });
});
