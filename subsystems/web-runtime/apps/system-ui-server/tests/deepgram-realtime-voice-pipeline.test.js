// tests/deepgram-realtime-voice-pipeline.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";
import { AIInferenceManager } from "../src/server/ai/AIInferenceManager.js";
import modelsConfig from "../src/server/ai/models.config.js";
import voicesConfig from "../src/server/ai/voices.config.js";

test("AIInferenceManager supports deepgram provider", () => {
  const providers = AIInferenceManager.supportedProviders();
  assert.ok(providers.includes("deepgram"), "deepgram should be registered in AIInferenceManager");
  assert.ok(providers.includes("openai"), "openai should be registered");
  assert.ok(providers.includes("gemini"), "gemini should be registered");
});

test("models.config.js contains Deepgram Nova-3 STT and Aura TTS models", () => {
  const dgModels = modelsConfig.models.filter((m) => m.provider === "deepgram");
  assert.ok(dgModels.length >= 2, "Deepgram should have at least 2 models registered");

  const nova3 = dgModels.find((m) => m.id === "nova-3");
  assert.ok(nova3, "nova-3 model should be present");
  assert.equal(nova3.type, "stt");
  assert.equal(nova3.realtime, true);

  const auraTts = dgModels.find((m) => m.id === "deepgram-aura-tts");
  assert.ok(auraTts, "deepgram-aura-tts should be present");
  assert.equal(auraTts.type, "tts");
  assert.equal(auraTts.realtime, true);
  assert.ok(auraTts.voices.length >= 10, "Aura voices should be present");
});

test("voices.config.js contains Deepgram Aura voices", () => {
  assert.ok(Array.isArray(voicesConfig.deepgram), "Deepgram voices array exists");
  assert.ok(voicesConfig.deepgram.some((v) => v.id === "aura-asteria-en"), "aura-asteria-en voice present");
  assert.ok(voicesConfig.deepgram.some((v) => v.id === "aura-orion-en"), "aura-orion-en voice present");
});

test("DeepgramProvider validates input requirements", async () => {
  const dummyAppServer = {
    getService: async () => null,
  };
  const dummyManager = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };

  const provider = new DeepgramProvider(dummyAppServer, dummyManager);
  await provider.initialize({ apiKey: "test-key", model: "nova-3" });

  await assert.rejects(
    async () => {
      await provider.transcribeAudio({});
    },
    /audioBase64 or audioBuffer is required/
  );

  await assert.rejects(
    async () => {
      await provider.synthesizeSpeech({});
    },
    /text is required/
  );
});
