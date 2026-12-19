// Gemini speech generation (2026-12-02). Before this, synthesizeSpeech called an
// invented model id ("gemini-audio-tts", or a chat model by default) and returned
// Gemini's raw 24 kHz PCM labelled as-is, which nothing downstream could play.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider, pcmToWavResult } from "../src/server/ai/providers/GeminiProvider.js";

function makeProvider(captured) {
  const provider = Object.create(GeminiProvider.prototype);
  provider.log = { error: () => {}, warn: () => {}, info: () => {} };
  provider.baseUrl = "https://example.invalid/v1beta";
  provider.apiConfig = { apiKey: "k", model: "gemini-3.8-flash" };
  const pcm = Buffer.alloc(4800, 1); // 0.1 s of 24 kHz mono s16le
  provider.fetchWithRetry = async (url, init) => {
    captured.url = url;
    captured.headers = init.headers;
    captured.body = JSON.parse(init.body);
    if (url.endsWith("/interactions")) {
      // Interactions API: unary responses carry a WAV, base64, in steps[].content[] of the model output.
      return { ok: true, json: async () => ({ steps: [
        { type: "user_input", content: [{ type: "text", text: "x" }] },
        { type: "model_output", content: [{ type: "audio", mime_type: "audio/wav", data: pcmToWavResult(pcm.toString("base64"), "audio/L16;rate=24000").audioBase64 }] },
      ] }) };
    }
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }] }) };
  };
  return provider;
}

test("uses a real TTS model: chat models and the old invented id map to the default (3.8, Interactions API)", async () => {
  for (const model of [undefined, "gemini-3.8-flash", "gemini-audio-tts", "gemini-3.8-flash-lite-tts"]) {
    const captured = {};
    await makeProvider(captured).synthesizeSpeech({ text: "Hello", model });
    assert.equal(captured.url, "https://example.invalid/v1beta/interactions");
    assert.equal(captured.body.model, model === "gemini-3.8-flash-lite-tts" ? model : "gemini-3.8-flash-tts");
    assert.equal(captured.headers["x-goog-api-key"], "k", "the key travels in a header, not the URL");
  }
});

// Regression (2026-12-03): the style was put in front of the text ("Warm, confident narrator:\n\nMeet ...") and
// Gemini 3.8, which speaks its text verbatim, read the direction aloud in every narration.
test("3.8: only the script is spoken; voice and style go in their own fields", async () => {
  const captured = {};
  await makeProvider(captured).synthesizeSpeech({ text: "Meet AppMageOS.", voice: "Kore", style: "Warm, confident product narrator" });
  const content = captured.body.input[0].content[0];
  assert.equal(content.text, "Meet AppMageOS.");
  assert.deepEqual(content.annotations, [{ type: "speech_metadata", style: "Warm, confident product narrator" }]);
  assert.deepEqual(captured.body.generation_config.speech_config, [{ voice: "Kore" }]);
  assert.deepEqual(captured.body.response_format, { type: "audio" });
  const plain = {};
  await makeProvider(plain).synthesizeSpeech({ text: "Hi", voice: "Puck" });
  assert.equal(plain.body.input[0].content[0].text, "Hi");
  assert.equal(plain.body.input[0].content[0].annotations, undefined, "no style, no annotation, nothing extra spoken");
});

test("older preview TTS models keep generateContent with plain-text direction", async () => {
  const captured = {};
  await makeProvider(captured).synthesizeSpeech({ text: "Meet AppMageOS.", voice: "Kore", style: "Warm", model: "gemini-3.1-flash-tts-preview" });
  assert.match(captured.url, /\/models\/gemini-3\.1-flash-tts-preview:generateContent/);
  assert.equal(captured.body.contents[0].parts[0].text, "Warm:\n\nMeet AppMageOS.");
});

test("raw PCM comes back as a playable WAV with the right rate and length", async () => {
  const captured = {};
  const result = await makeProvider(captured).synthesizeSpeech({ text: "Hi", model: "gemini-3.1-flash-tts-preview" });
  assert.equal(result.mimeType, "audio/wav");
  const wav = Buffer.from(result.audioBase64, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(40), 4800);
  assert.equal(wav.length, 44 + 4800);
  const viaInteractions = await makeProvider({}).synthesizeSpeech({ text: "Hi" });
  assert.equal(viaInteractions.mimeType, "audio/wav");
  assert.equal(Buffer.from(viaInteractions.audioBase64, "base64").length, 44 + 4800);
});

test("audio that is already in a container passes through unchanged", () => {
  assert.deepEqual(pcmToWavResult("QUJD", "audio/mpeg"), { audioBase64: "QUJD", mimeType: "audio/mpeg" });
  assert.deepEqual(pcmToWavResult("QUJD", "audio/wav"), { audioBase64: "QUJD", mimeType: "audio/wav" });
});
