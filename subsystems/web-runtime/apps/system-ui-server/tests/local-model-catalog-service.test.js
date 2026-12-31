import { test, expect, describe } from "bun:test";

import { LocalModelCatalogService } from "../src/server/ai/LocalModelCatalogService.js";
import { getCatalogEntry, LOCAL_MODEL_CATALOG } from "../src/server/ai/LocalModelCatalog.js";
import { LocalAiHardwareProfiler } from "../src/server/ai/LocalAiHardwareProfiler.js";

// Real profiles captured during Phase 0 live-hardware validation (2026-09-12), used as fixtures
// so this suite is grounded in actual machines, not just synthetic numbers.
const ACER_PROFILE = { tier: "T1", ramAvailableMb: 4744, cpuCores: 12, gpu: { vendor: "amd", vramMb: 512, vulkan: true }, reason: "ram-available", budget: LocalAiHardwareProfiler.getBudget("T1") };
const TRYINFRA_PROFILE = { tier: "T4", ramAvailableMb: 58881, cpuCores: 8, gpu: { vendor: "amd", vramMb: 4096, vulkan: true }, reason: "ram-available", budget: LocalAiHardwareProfiler.getBudget("T4") };

describe("LocalModelCatalog data integrity", () => {
  test("every catalog entry has at least one variant with a positive ramRequiredMB", () => {
    for (const entry of LOCAL_MODEL_CATALOG) {
      expect(entry.variants.length).toBeGreaterThan(0);
      for (const variant of entry.variants) {
        expect(variant.ramRequiredMB).toBeGreaterThan(0);
      }
    }
  });

  test("every DEFAULT_SET_BY_TIER id (checked indirectly via computeDefaultSet) exists in the catalog", () => {
    for (const tier of ["T0", "T1", "T2", "T3", "T4"]) {
      const set = LocalModelCatalogService.computeDefaultSet({ tier, gpu: null });
      for (const id of Object.values(set)) {
        expect(getCatalogEntry(id)).not.toBeNull();
      }
    }
  });

  test("a retired model is no default, names an offered one instead, and comes after every offered model of its kind", () => {
    const defaults = new Set(["T0", "T1", "T2", "T3", "T4"].flatMap((tier) => Object.values(LocalModelCatalogService.computeDefaultSet({ tier, gpu: null }))));
    const retired = LOCAL_MODEL_CATALOG.filter((entry) => entry.retired);
    expect(retired.map((entry) => entry.id)).toContain("piper-en-single");
    for (const entry of retired) {
      expect(defaults.has(entry.id)).toBe(false);
      const next = getCatalogEntry(entry.retired.replacedBy);
      expect(next).toMatchObject({ kind: entry.kind });
      expect(next.retired).toBeUndefined();
      const kin = LOCAL_MODEL_CATALOG.filter((other) => other.kind === entry.kind);
      expect(kin.slice(kin.indexOf(entry)).every((other) => other.retired)).toBe(true);
    }
  });
});

describe("LocalModelCatalogService.computeEligibility", () => {
  test("unknown model id is never eligible", () => {
    expect(LocalModelCatalogService.computeEligibility(null, ACER_PROFILE)).toMatchObject({ runnable: false, reason: "unknown-model" });
  });

  test("missing hardware profile fails safe (not runnable), not a throw", () => {
    const entry = getCatalogEntry("qwen3-0.6b");
    expect(LocalModelCatalogService.computeEligibility(entry, null)).toMatchObject({ runnable: false, reason: "no-hardware-profile" });
  });

  test("T0 default (qwen3-0.6b) is eligible even on a test laptop's T1 budget", () => {
    const entry = getCatalogEntry("qwen3-0.6b");
    const result = LocalModelCatalogService.computeEligibility(entry, ACER_PROFILE);
    expect(result.runnable).toBe(true);
    expect(result.variant.quant).toBe("Q4_K_M");
  });

  test("qwen3-32b is blocked on a test laptop's T1 budget with a human-readable reason", () => {
    const entry = getCatalogEntry("qwen3-32b");
    const result = LocalModelCatalogService.computeEligibility(entry, ACER_PROFILE);
    expect(result.runnable).toBe(false);
    expect(result.reason).toContain("MB");
  });

  test("qwen3-32b IS eligible on the test machine's T4 budget", () => {
    const entry = getCatalogEntry("qwen3-32b");
    const result = LocalModelCatalogService.computeEligibility(entry, TRYINFRA_PROFILE);
    expect(result.runnable).toBe(true);
  });

  test("picks the best-fitting (largest) variant, not just the first one", () => {
    const entry = getCatalogEntry("qwen3-8b"); // has Q4_K_M (~6200MB) and Q5_K_M (~7400MB)
    const result = LocalModelCatalogService.computeEligibility(entry, TRYINFRA_PROFILE); // 24576MB budget
    expect(result.variant.quant).toBe("Q5_K_M");
  });

  test("an entry with no variants array is handled without throwing", () => {
    expect(LocalModelCatalogService.computeEligibility({ id: "broken" }, ACER_PROFILE))
      .toMatchObject({ runnable: false, reason: "no-variants-declared" });
  });
});

describe("LocalModelCatalogService.computeDefaultSet", () => {
  test("T0 default set matches the spec table exactly", () => {
    expect(LocalModelCatalogService.computeDefaultSet({ tier: "T0", gpu: null })).toEqual({
      llm: "lfm2.5-1.2b-instruct", stt: "moonshine-tiny", tts: "piper-en-ljspeech", embed: "all-minilm-l6-v2",
    });
  });

  test("T2 without a real GPU picks the CPU-path LLM (qwen3-4b)", () => {
    const result = LocalModelCatalogService.computeDefaultSet({ tier: "T2", gpu: null });
    expect(result.llm).toBe("qwen3-4b");
  });

  test("T2 WITH a real GPU picks the GPU-offloaded LLM (qwen3-8b)", () => {
    const result = LocalModelCatalogService.computeDefaultSet({ tier: "T2", gpu: { vendor: "nvidia", vramMb: 6144 } });
    expect(result.llm).toBe("qwen3-8b");
  });

  test("T3/T4 are unaffected by the GPU-presence check (no ambiguity at those tiers)", () => {
    expect(LocalModelCatalogService.computeDefaultSet({ tier: "T3", gpu: { vendor: "amd", vramMb: 8192 } }).llm).toBe("qwen3-14b");
    expect(LocalModelCatalogService.computeDefaultSet({ tier: "T4", gpu: null }).llm).toBe("qwen3-32b");
  });

  test("missing/malformed profile degrades to the T0 default set, not a throw", () => {
    expect(LocalModelCatalogService.computeDefaultSet(null).llm).toBe("lfm2.5-1.2b-instruct");
    expect(LocalModelCatalogService.computeDefaultSet({}).llm).toBe("lfm2.5-1.2b-instruct");
  });

  test("real-hardware regression: a test desktop's actual captured profile (T4 via RAM, modest 4GB GPU) " +
    "still resolves a coherent default set", () => {
    const result = LocalModelCatalogService.computeDefaultSet(TRYINFRA_PROFILE);
    expect(result).toEqual({ llm: "qwen3-32b", stt: "moonshine-base", tts: "piper-en-ljspeech", embed: "mxbai-embed-large" });
    // and that LLM pick must itself be eligible on the real budget -- ties the two functions together
    expect(LocalModelCatalogService.computeEligibility(getCatalogEntry(result.llm), TRYINFRA_PROFILE).runnable).toBe(true);
  });
});
