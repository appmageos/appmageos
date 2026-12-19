// executeStt must not pass a base64 string as `audioBuffer`: providers prefer audioBuffer,
// and Deepgram then uploaded the base64 text as audio ("corrupt or unsupported data").
import { describe, it, expect } from "bun:test";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";

function managerCapturing(calls) {
  const inference = { transcribeAudio: async (provider, model, options) => { calls.push({ provider, model, options }); return { text: "ok" }; }, isRegisteredProvider: () => true };
  return new AIBackendManager({ getService: async () => null }, inference, null);
}

describe("AIBackendManager.executeStt audio handoff", () => {
  const backend = { id: "cloud:deepgram:a", type: "cloud_api", providerId: "deepgram", accountId: null, capabilities: ["stt"] };

  it("base64 input reaches the provider as audioBase64 only", async () => {
    const calls = [];
    const resolved = await managerCapturing(calls)._buildResolvedExecution(backend, "nova-3", "stt", "stt");
    await resolved.executeStt("SGVsbG8=", { mimeType: "audio/mpeg" });
    expect(calls[0].options.audioBase64).toBe("SGVsbG8=");
    expect(calls[0].options.audioBuffer).toBeUndefined();
    expect(calls[0].options.mimeType).toBe("audio/mpeg");
  });

  it("Buffer input is passed through as audioBuffer", async () => {
    const calls = [];
    const resolved = await managerCapturing(calls)._buildResolvedExecution(backend, "nova-3", "stt", "stt");
    const buf = Buffer.from("Hello");
    await resolved.executeStt(buf, {});
    expect(Buffer.isBuffer(calls[0].options.audioBuffer)).toBe(true);
    expect(calls[0].options.audioBase64).toBe(buf.toString("base64"));
  });
});
