import { test, expect, describe } from "bun:test";

import { computeLocalBackendCapabilities, pickLocalVoiceLlm } from "../src/server/services/AIInferenceService.js";

/** Regression coverage for a real bug caught directly by the user (test laptop, T1, 2026-09-14): an
 * earlier version of this function gated realtime voice behind a flat `parallelSlots >= 2` tier
 * check, reasoning that T1's per-runner ceiling (2560MB, sized for the LLM) x 3 runners = 7.68GB
 * exceeds T1 machines' typical RAM. That compared the wrong numbers -- a 60MB piper TTS model
 * and a 250MB moonshine STT model don't need anywhere near 2560MB each. Fixed to estimate the
 * REAL combined footprint of the current machine's default LLM+STT+TTS picks (each catalog
 * entry's own `ramRequiredMB`, times the same RUNNER_MEMORY_SAFETY_MULTIPLIER
 * LocalAiOrchestrator actually enforces per runner) against a fraction of real available RAM --
 * the same budget LocalAiOrchestrator._evictIfNeeded() enforces at runtime, so this estimate and
 * the orchestrator's own admission decision can't drift apart. */
const CATALOG = [
  { id: "qwen3-0.6b", kind: "llm" },
  { id: "all-minilm-l6-v2", kind: "embed" },
  { id: "moonshine-tiny", kind: "stt" },
  { id: "piper-en-ljspeech", kind: "tts" },
];

/** ramRequiredMB values mirroring the real catalog (LocalModelCatalog.js), not re-derived here,
 * plus a deliberately larger LLM used only for the "doesn't fit" case below. */
const RAM_REQUIRED_MB = {
  "qwen3-1.7b": 1300, // T1's real default LLM pick
  "big-llm": 3000, // still individually eligible on a generous per-runner ceiling, just big
  "moonshine-base": 250, // T1's real default STT pick
  "piper-en-ljspeech": 60, // T1's real default TTS pick
  "qwen3-4b": 3200, // T2's real default LLM pick
  "kokoro-82m": 300, // T2's real default TTS pick
};

function fakeCatalogService() {
  return {
    getEntry: (id) => ({ id, variants: [{ ramRequiredMB: RAM_REQUIRED_MB[id] }] }),
  };
}

// Generous per-runner ceiling (matches computeEligibility's own budgetMb check) so every entry
// below is individually eligible regardless of ramAvailableMb -- these tests are specifically
// about the COMBINED-footprint-vs-available-RAM estimate, not per-model eligibility.
const GENEROUS_BUDGET = { cgroupMemMaxMb: 6144 };

describe("computeLocalBackendCapabilities", () => {
  test("T1 with realistic default picks (qwen3-1.7b + moonshine-base + piper-en-ljspeech, ~1.6GB combined) fits comfortably in real T1 RAM -- realtime voice IS available", () => {
    const profile = { ramAvailableMb: 3800, budget: GENEROUS_BUDGET }; // the test laptop's real `free -h` "available" reading
    const defaultSet = { llm: "qwen3-1.7b", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    const caps = computeLocalBackendCapabilities(CATALOG, profile, fakeCatalogService(), defaultSet);

    expect(caps).toContain("chat");
    expect(caps).toContain("tool-agent");
    expect(caps).toContain("embeddings");
    expect(caps).toContain("stt");
    expect(caps).toContain("stt-realtime");
    expect(caps).toContain("tts");
    expect(caps).toContain("tts-streaming");
  });

  test("a machine that genuinely doesn't have room for the combined default set reports no realtime voice, but chat/batch-tts stay available", () => {
    // big-llm(3000) + moonshine-base(250) + piper-en-ljspeech(60) = 3310MB raw, x1.5 safety
    // multiplier = 4965MB needed vs. a tight 1000MB available x 0.6 = 600MB budget -- genuinely
    // does not fit, even though every model is individually eligible (GENEROUS_BUDGET).
    const profile = { ramAvailableMb: 1000, budget: GENEROUS_BUDGET };
    const defaultSet = { llm: "big-llm", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    const caps = computeLocalBackendCapabilities(CATALOG, profile, fakeCatalogService(), defaultSet);

    expect(caps).toContain("chat");
    expect(caps).toContain("tts"); // batch TTS never needs to coexist with STT/LLM
    expect(caps).not.toContain("stt");
    expect(caps).not.toContain("stt-realtime");
    expect(caps).not.toContain("tts-streaming");
  });

  test("no available-RAM reading at all (missing/malformed hardware profile) defaults to the safe (no realtime voice) side", () => {
    const defaultSet = { llm: "qwen3-1.7b", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    const caps = computeLocalBackendCapabilities(CATALOG, { budget: GENEROUS_BUDGET }, fakeCatalogService(), defaultSet);

    expect(caps).not.toContain("stt-realtime");
    expect(caps).not.toContain("tts-streaming");
    expect(caps).toContain("tts");
  });

  test("a catalog missing a kind entirely (e.g. no stt model at all) never adds that kind's capabilities, even when memory would otherwise allow it", () => {
    const noSttCatalog = CATALOG.filter((e) => e.kind !== "stt");
    const profile = { ramAvailableMb: 3800, budget: GENEROUS_BUDGET };
    const defaultSet = { llm: "qwen3-1.7b", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    const caps = computeLocalBackendCapabilities(noSttCatalog, profile, fakeCatalogService(), defaultSet);

    expect(caps).not.toContain("stt");
    expect(caps).not.toContain("stt-realtime");
  });

  // Found on the 0.2.0 release candidate (2026-12-01): a T2 VM with 7094MB available defaults to
  // qwen3-4b. Default LLM+STT+TTS = (3200+250+300) x1.5 = 5625MB > 0.75 x 7094 = 5320MB, so the
  // old gate withheld realtime voice entirely and voice fell back to Deepgram with no account.
  // A smaller catalog LLM (qwen3-1.7b) fits next to STT+TTS and is what voice should use.
  test("T2 whose default LLM is too big to sit next to STT+TTS still gets realtime voice, on the largest LLM that fits", () => {
    const t2Catalog = [
      { id: "qwen3-4b", kind: "llm" },
      { id: "qwen3-1.7b", kind: "llm" },
      { id: "moonshine-base", kind: "stt" },
      { id: "kokoro-82m", kind: "tts" },
    ];
    const profile = { ramAvailableMb: 7094, budget: GENEROUS_BUDGET };
    const defaultSet = { llm: "qwen3-4b", stt: "moonshine-base", tts: "kokoro-82m" };

    expect(pickLocalVoiceLlm(t2Catalog, profile, fakeCatalogService(), defaultSet)).toBe("qwen3-1.7b");
    const caps = computeLocalBackendCapabilities(t2Catalog, profile, fakeCatalogService(), defaultSet);
    expect(caps).toContain("stt-realtime");
    expect(caps).toContain("tts-streaming");
  });

  test("the default LLM is the voice model whenever it fits next to STT+TTS", () => {
    const catalog = [...CATALOG, { id: "qwen3-1.7b", kind: "llm" }];
    const profile = { ramAvailableMb: 3800, budget: GENEROUS_BUDGET };
    const defaultSet = { llm: "qwen3-1.7b", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    expect(pickLocalVoiceLlm(catalog, profile, fakeCatalogService(), defaultSet)).toBe("qwen3-1.7b");
  });

  test("no LLM fits next to STT+TTS: no voice model and no realtime voice", () => {
    const profile = { ramAvailableMb: 1000, budget: GENEROUS_BUDGET };
    const defaultSet = { llm: "big-llm", stt: "moonshine-base", tts: "piper-en-ljspeech" };
    expect(pickLocalVoiceLlm(CATALOG, profile, fakeCatalogService(), defaultSet)).toBeNull();
  });
});
