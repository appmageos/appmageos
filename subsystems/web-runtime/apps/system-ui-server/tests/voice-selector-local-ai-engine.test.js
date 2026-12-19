import { test, expect, describe } from "bun:test";

import VoiceSelectorRpc from "../src/server/rpc/VoiceSelectorRpc.js";

/** Regression coverage: models.config.js had NO "local-ai-engine" entries at all before this
 * fix -- VoiceSelectorRpc.getVoices() (the Settings voice picker's data source) iterates THIS
 * file, not LocalModelCatalog.js, so local TTS/STT were fully wired at the AIInferenceManager
 * layer but completely invisible in Settings -- a user could never see or preview a local voice
 * even on a machine where it's the only working backend. */
describe("VoiceSelectorRpc surfaces local-ai-engine voices", () => {
  test("getVoices({provider: 'local-ai-engine'}) returns a single default TTS voice, not an empty list", async () => {
    const rpc = new VoiceSelectorRpc(null, null);
    const voices = await rpc.getVoices({ filters: { provider: "local-ai-engine", isTts: true } });

    expect(voices.length).toBe(1);
    expect(voices[0].modelId).toBe("piper-en-single");
    expect(voices[0].id).toBe("default");
    expect(voices[0].provider).toBe("local-ai-engine");
  });

  test("getVoices({isRealtime: true}) includes local-ai-engine's stt and tts models alongside cloud providers", async () => {
    const rpc = new VoiceSelectorRpc(null, null);
    const voices = await rpc.getVoices({ filters: { isRealtime: true } });

    const localProviders = voices.filter((v) => v.provider === "local-ai-engine").map((v) => v.modelId);
    expect(new Set(localProviders)).toEqual(new Set(["piper-en-single"]));
    // Deepgram's realtime voices should still be present too -- this is additive, not a
    // replacement of the existing cloud voice list.
    expect(voices.some((v) => v.provider === "deepgram")).toBe(true);
  });
});
