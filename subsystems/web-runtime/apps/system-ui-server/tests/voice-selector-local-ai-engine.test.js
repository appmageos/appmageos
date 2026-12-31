import { test, expect, describe } from "bun:test";

import voicesConfig from "../src/server/ai/voices.config.js";
import VoiceSelectorRpc from "../src/server/rpc/VoiceSelectorRpc.js";

/** Regression coverage: models.config.js had NO "local-ai-engine" entries at all before this
 * fix -- VoiceSelectorRpc.getVoices() (the Settings voice picker's data source) iterates THIS
 * file, not LocalModelCatalog.js, so local TTS/STT were fully wired at the AIInferenceManager
 * layer but completely invisible in Settings -- a user could never see or preview a local voice
 * even on a machine where it's the only working backend. */
describe("VoiceSelectorRpc surfaces local-ai-engine voices", () => {
  test("getVoices({provider: 'local-ai-engine'}) returns the voices of each local model, not an empty list", async () => {
    const rpc = new VoiceSelectorRpc(null, null);
    const voices = await rpc.getVoices({ filters: { provider: "local-ai-engine", isTts: true } });

    expect(voices.filter((v) => v.modelId === "piper-en-ljspeech").length).toBe(1);
    expect(voices.filter((v) => v.modelId === "kokoro-82m").map((v) => v.id).sort()).toEqual(voicesConfig.kokoro.map((v) => v.id).sort());
    expect(voices.find((v) => v.modelId === "piper-en-ljspeech").id).toBe("default");
    expect(voices.every((v) => v.provider === "local-ai-engine")).toBe(true);
  });

  test("a voice that is no longer offered is listed only where it is downloaded", async () => {
    const listed = async (state) => {
      const localOrchestrator = { registry: { getState: () => ({ state }) } };
      const rpc = new VoiceSelectorRpc(null, { getService: async () => ({ localOrchestrator }) });
      return (await rpc.getVoices({ filters: { provider: "local-ai-engine" } })).some((v) => v.modelId === "piper-en-single");
    };
    expect(await listed("not-downloaded")).toBe(false);
    expect(await listed("downloaded")).toBe(true);
  });

  test("getVoices({isRealtime: true}) includes local-ai-engine's stt and tts models alongside cloud providers", async () => {
    const rpc = new VoiceSelectorRpc(null, null);
    const voices = await rpc.getVoices({ filters: { isRealtime: true } });

    const localProviders = voices.filter((v) => v.provider === "local-ai-engine").map((v) => v.modelId);
    expect(new Set(localProviders)).toEqual(new Set(["piper-en-ljspeech", "piper-en-norman", "kokoro-82m"]));
    // Deepgram's realtime voices should still be present too -- this is additive, not a
    // replacement of the existing cloud voice list.
    expect(voices.some((v) => v.provider === "deepgram")).toBe(true);
  });
});
