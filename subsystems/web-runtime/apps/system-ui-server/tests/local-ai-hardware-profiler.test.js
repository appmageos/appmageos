import { test, expect, describe } from "bun:test";

import { LocalAiHardwareProfiler, TIERS } from "../src/server/ai/LocalAiHardwareProfiler.js";

function leaf(state, reason) {
  return { state, reason };
}

function snapshotWith({ ramMb, cpuCores = 4, gpus = [] } = {}) {
  const capabilities = {
    "mem.available_mb": ramMb == null ? leaf("unknown", "meminfo-unreadable") : leaf("available", String(ramMb)),
    "cpu.cores": leaf("available", String(cpuCores)),
  };
  gpus.forEach((gpu, index) => {
    capabilities[`gpu.${index}.vendor`] = leaf(gpu.vendor === "unknown" ? "unknown" : "available", gpu.vendor);
    capabilities[`gpu.${index}.vram_mb`] = gpu.vramMb == null
      ? leaf("unknown", gpu.vramReason ?? "no-standard-sysfs-path")
      : leaf("available", String(gpu.vramMb));
    capabilities[`gpu.${index}.vulkan`] = leaf(gpu.vulkan === false ? "unavailable" : "available", gpu.vulkan === false ? "no-icd" : "icd-present");
  });
  return { schemaVersion: 1, generation: 1, environment: { kind: "host", technology: "none" }, capabilities };
}

describe("LocalAiHardwareProfiler.computeTier", () => {
  test("missing/malformed snapshot degrades to T0, not a throw", () => {
    expect(LocalAiHardwareProfiler.computeTier(null)).toMatchObject({ tier: "T0", reason: "no-snapshot" });
    expect(LocalAiHardwareProfiler.computeTier(undefined)).toMatchObject({ tier: "T0" });
    expect(LocalAiHardwareProfiler.computeTier("not-an-object")).toMatchObject({ tier: "T0" });
  });

  test("the /try-infra floor (~4GB available, no dGPU) lands on T0", () => {
    const result = LocalAiHardwareProfiler.computeTier(snapshotWith({ ramMb: 2600 }));
    expect(result.tier).toBe("T0");
    expect(result.gpu).toBeNull();
    expect(result.ramAvailableMb).toBe(2600);
  });

  test("no GPU, 5-8GB RAM lands on T1", () => {
    const result = LocalAiHardwareProfiler.computeTier(snapshotWith({ ramMb: 6000 }));
    expect(result.tier).toBe("T1");
  });

  test("a weak iGPU (no measurable VRAM) with generous RAM stays RAM-tiered, never force-promoted (§3 rule)", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 30000, gpus: [{ vendor: "intel", vramMb: null, vramReason: "shared-with-system-memory" }] })
    );
    expect(result.tier).toBe("T4"); // 30GB available RAM alone already crosses the top RAM threshold
    expect(result.gpu).toBeNull(); // the iGPU contributed nothing -- confirms it wasn't the reason
    expect(result.reason).toBe("ram-available");
  });

  test("a weak iGPU on a modest-RAM machine does NOT get promoted past its RAM tier", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 6000, gpus: [{ vendor: "intel", vramMb: null }] })
    );
    expect(result.tier).toBe("T1"); // same as the no-GPU 6000MB case above
  });

  test("4-8GB VRAM dGPU promotes to T2 even on modest RAM", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 6000, gpus: [{ vendor: "nvidia", vramMb: 6144 }] })
    );
    expect(result.tier).toBe("T2");
    expect(result.gpu.vendor).toBe("nvidia");
    expect(result.reason).toBe("gpu-vram");
  });

  test("real-hardware regression (a test desktop, 2026-09-12): huge RAM + a modest 4GB GPU " +
    "reaches T4 via RAM, and callers MUST use profile.gpu.vramMb (not budget.preferredGpuLayers) " +
    "for actual n_gpu_layers sizing -- this exact machine would OOM its GPU if a Phase-2 consumer " +
    "ever treated the tier-level budget hint as authoritative instead of doing the real per-model " +
    "pre-flight math against the true VRAM figure (§6).", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 58881, cpuCores: 8, gpus: [{ vendor: "amd", vramMb: 4096 }] })
    );
    expect(result.tier).toBe("T4");
    expect(result.reason).toBe("ram-available"); // NOT gpu-vram -- got here on RAM, not the GPU
    expect(result.gpu.vramMb).toBe(4096); // the true, modest figure -- must stay visible to Phase 2
    const budget = LocalAiHardwareProfiler.getBudget(result.tier);
    expect(budget.preferredGpuLayers).toBeGreaterThan(0); // a generic per-tier hint only
    // The point of this test: budget.preferredGpuLayers (999, "offload everything") is NOT a
    // safe instruction on its own for this machine -- a consumer must combine it with
    // result.gpu.vramMb (4096MB, real) before computing an actual n_gpu_layers value.
    expect(budget.preferredGpuLayers).not.toBe(result.gpu.vramMb);
  });

  test("8-16GB VRAM promotes to T3, 16GB+ promotes to T4", () => {
    expect(LocalAiHardwareProfiler.computeTier(snapshotWith({ ramMb: 8000, gpus: [{ vendor: "amd", vramMb: 8192 }] })).tier).toBe("T3");
    expect(LocalAiHardwareProfiler.computeTier(snapshotWith({ ramMb: 8000, gpus: [{ vendor: "amd", vramMb: 16384 }] })).tier).toBe("T4");
  });

  test("the best of multiple GPUs wins", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 16000, gpus: [{ vendor: "intel", vramMb: null }, { vendor: "nvidia", vramMb: 16384 }] })
    );
    expect(result.tier).toBe("T4");
    expect(result.gpu.vendor).toBe("nvidia");
  });

  test("an unknown-vendor GPU entry is ignored entirely", () => {
    const result = LocalAiHardwareProfiler.computeTier(
      snapshotWith({ ramMb: 6000, gpus: [{ vendor: "unknown", vramMb: 99999 }] })
    );
    expect(result.tier).toBe("T1");
    expect(result.gpu).toBeNull();
  });

  test("unreadable RAM leaf fails toward the safest tier, not a crash", () => {
    const result = LocalAiHardwareProfiler.computeTier(snapshotWith({ ramMb: null }));
    expect(result.tier).toBe("T0");
    expect(result.ramAvailableMb).toBeNull();
  });
});

describe("LocalAiHardwareProfiler.getBudget", () => {
  test("every declared tier has a budget", () => {
    for (const tier of TIERS) {
      const budget = LocalAiHardwareProfiler.getBudget(tier);
      expect(budget.cgroupMemMaxMb).toBeGreaterThan(0);
      expect(budget.maxNCtx).toBeGreaterThan(0);
      expect(budget.parallelSlots).toBeGreaterThanOrEqual(1);
    }
  });

  test("budgets scale monotonically with tier", () => {
    const budgets = TIERS.map((tier) => LocalAiHardwareProfiler.getBudget(tier));
    for (let index = 1; index < budgets.length; index++) {
      expect(budgets[index].cgroupMemMaxMb).toBeGreaterThan(budgets[index - 1].cgroupMemMaxMb);
      expect(budgets[index].maxNCtx).toBeGreaterThanOrEqual(budgets[index - 1].maxNCtx);
    }
  });

  test("an unrecognized tier falls back to T0's budget rather than throwing", () => {
    expect(LocalAiHardwareProfiler.getBudget("T99")).toEqual(LocalAiHardwareProfiler.getBudget("T0"));
  });
});
