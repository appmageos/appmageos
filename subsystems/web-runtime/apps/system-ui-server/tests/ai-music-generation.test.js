// Generated music / sound effects through the common AI API (Gemini provider = Lyria).
import { describe, it, expect } from "bun:test";
import { GeminiProvider, lyriaMusicPrompt, lyriaSoundEffectPrompt, parseLyriaResponse } from "../src/server/ai/providers/GeminiProvider.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { PROVIDER_CAPABILITY_MAP, DEFAULT_MODELS_PER_PROVIDER } from "../src/server/ai/AICapabilities.js";

function provider(responseJson, seen) {
  const p = new GeminiProvider();
  p.log = { info() {}, warn() {}, error() {}, debug() {} };
  p.apiConfig = { apiKey: "test-key", model: "lyria-3.5" };
  p.baseUrl = "https://example.invalid/v1beta";
  p.fetchWithRetry = async (url, init) => { seen.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, json: async () => responseJson }; };
  return p;
}
const reply = { candidates: [{ content: { parts: [{ text: "[Verse] hello" }, { inlineData: { mimeType: "audio/mpeg", data: "QUJD" } }] } }] };

describe("Lyria music and sound effects", () => {
  it("prompts carry length, structure, lyrics or instrumental", () => {
    expect(lyriaMusicPrompt({ prompt: "Upbeat synthwave", durationSeconds: 44.6, structure: "[0:00-0:08] intro" }))
      .toBe("Upbeat synthwave\nLength: about 45 seconds.\nStructure: [0:00-0:08] intro\nInstrumental only, no vocals.");
    expect(lyriaMusicPrompt({ prompt: "Pop", lyrics: "[Chorus] la la" })).toBe("Pop\nLyrics:\n[Chorus] la la");
    expect(lyriaSoundEffectPrompt({ prompt: "soft whoosh", durationSeconds: 0.8 })).toMatch(/^Sound effect only: soft whoosh lasting about 0.8 seconds\..*no music/);
  });

  it("parses audio wherever it is among the parts, and keeps the text", () => {
    expect(parseLyriaResponse(reply)).toEqual({ audio: { audioBase64: "QUJD", mimeType: "audio/mpeg" }, text: "[Verse] hello" });
    expect(parseLyriaResponse({ candidates: [{ content: { parts: [{ text: "blocked" }] } }] }).audio).toBeNull();
  });

  it("generateMusic calls lyria with the key in a header (never the URL) and WAV when asked", async () => {
    const seen = [];
    const r = await provider(reply, seen).generateMusic({ prompt: "Calm piano", format: "wav" });
    expect(seen[0].url).toBe("https://example.invalid/v1beta/models/lyria-3.5:generateContent");
    expect(seen[0].url).not.toContain("test-key");
    expect(seen[0].init.headers["x-goog-api-key"]).toBe("test-key");
    expect(seen[0].body.generationConfig).toEqual({ responseModalities: ["AUDIO", "TEXT"], responseFormat: { audio: { mimeType: "AUDIO_WAV" } } });
    expect(r).toMatchObject({ audioBase64: "QUJD", mimeType: "audio/mpeg", text: "[Verse] hello", model: "lyria-3.5" });
  });

  it("sound effects default to the clip model, which has no WAV option", async () => {
    const seen = [];
    const p = provider(reply, seen); p.apiConfig.model = "gemini-4-hydrogen";
    await p.generateSoundEffect({ prompt: "click", format: "wav" });
    expect(seen[0].url).toContain("/models/lyria-3-clip-preview:generateContent");
    expect(seen[0].body.generationConfig.responseFormat).toBeUndefined();
  });

  it("no audio in the reply is an error that says why", async () => {
    const p = provider({ candidates: [{ content: { parts: [{ text: "Prompt blocked: artist voice" }] } }] }, []);
    await expect(p.generateMusic({ prompt: "x" })).rejects.toThrow(/returned no audio: Prompt blocked/);
  });

  it("Gemini advertises music and sound effects with Lyria defaults", () => {
    expect(PROVIDER_CAPABILITY_MAP.gemini).toContain("music");
    expect(PROVIDER_CAPABILITY_MAP.gemini).toContain("sound-effects");
    expect(DEFAULT_MODELS_PER_PROVIDER.gemini.music).toBe("lyria-3.5");
  });

  it("the backend executor forwards options and model to the inference manager", async () => {
    const calls = [];
    const inference = { isRegisteredProvider: () => true, generateMusic: async (prov, model, options) => { calls.push({ prov, model, options }); return { audioBase64: "x" }; } };
    const m = new AIBackendManager({ getService: async () => null }, inference, null);
    const resolved = await m._buildResolvedExecution({ id: "cloud:gemini:a", type: "cloud_api", providerId: "gemini", accountId: null, capabilities: ["music"] }, null, "music", "music");
    expect(resolved.model).toBe("lyria-3.5");
    await resolved.executeMusic({ prompt: "p", durationSeconds: 30 });
    expect(calls[0]).toMatchObject({ prov: "gemini", model: "lyria-3.5", options: { prompt: "p", durationSeconds: 30, model: "lyria-3.5" } });
  });
});

import { ElevenLabsProvider, elevenLabsSoundBody } from "../src/server/ai/providers/ElevenLabsProvider.js";
import { AI_CAPABILITIES } from "../src/server/ai/AICapabilities.js";
import { test } from "bun:test";

test("ElevenLabs sound body clamps duration to the API's 0.5-30 s range", () => {
  expect(elevenLabsSoundBody({ prompt: " whoosh ", durationSeconds: 0.2 })).toEqual({ text: "whoosh", prompt_influence: 0.6, model_id: "eleven_text_to_sound_v2", duration_seconds: 0.5 });
  expect(elevenLabsSoundBody({ prompt: "rain", durationSeconds: 90 }).duration_seconds).toBe(30);
  expect(elevenLabsSoundBody({ prompt: "rain" }).duration_seconds).toBeUndefined();
});

test("ElevenLabs generateSoundEffect sends the key as a header and returns mp3", async () => {
  const p = new ElevenLabsProvider();
  await p.initialize({ apiKey: "k-test" });
  let seen;
  p.fetchWithRetry = async (url, init) => { seen = { url, init }; return new Response(new Uint8Array([1, 2, 3])); };
  const r = await p.generateSoundEffect({ prompt: "click", durationSeconds: 0.5, model: "lyria-3-clip-preview" });
  expect(seen.url).toContain("/sound-generation?output_format=mp3_44100_128");
  expect(seen.url).not.toContain("k-test");
  expect(seen.init.headers["xi-api-key"]).toBe("k-test");
  expect(JSON.parse(seen.init.body).model_id).toBe("eleven_text_to_sound_v2");
  expect(r).toMatchObject({ mimeType: "audio/mpeg", audioBase64: "AQID", model: "eleven_text_to_sound_v2" });
});

test("ElevenLabs advertises only what it implements", () => {
  const caps = PROVIDER_CAPABILITY_MAP.elevenlabs ?? [];
  expect(caps).toContain(AI_CAPABILITIES.SOUND_EFFECTS);
  expect(caps).not.toContain(AI_CAPABILITIES.TTS);
});
