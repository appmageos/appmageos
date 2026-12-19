// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalAiHardwareProfiler.js
//
// Reads the platform-capabilities snapshot (subsystems/platform-capabilities, extended for
// local-ai-engine Phase 0 with cpu.cores/mem.available_mb/gpu.N.*) and derives the T0-T4
// hardware tier + a per-tier resource budget, per
// project/docs/architecture/specs/local-ai-engine-architecture.md §3/§6.
//
// Tier is computed as max(GPU-derived tier, RAM-derived tier) -- a weak iGPU with generous RAM
// must not be force-promoted into a GPU tier it can't actually use (§3).

import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

const SNAPSHOT_PATH = "/run/appmage/platform-capabilities.json";

export const TIERS = ["T0", "T1", "T2", "T3", "T4"];

// Provisional thresholds (§13 open item: confirm/tune against real hardware, incl. a test laptop
// instance, before these are treated as final). MemAvailable-based, not MemTotal, per §3.
const RAM_TIER_MB = [3584, 6656, 14336, 28672]; // upper bound (exclusive) for T0..T3; >= last is T4
const GPU_TIER_VRAM_MB = [4096, 8192, 16384]; // lower bound (inclusive) for T2..T4

// Per-tier resource budget defaults (§6 OOM safety, §10.4 idle-unload). maxNCtx and
// preferredGpuLayers are conservative starting points, not tuned against real inference yet.
const TIER_BUDGETS = {
  T0: { cgroupMemMaxMb: 1536, maxNCtx: 4096, preferredGpuLayers: 0, parallelSlots: 1, idleUnloadSeconds: 180 },
  T1: { cgroupMemMaxMb: 2560, maxNCtx: 8192, preferredGpuLayers: 0, parallelSlots: 1, idleUnloadSeconds: 300 },
  T2: { cgroupMemMaxMb: 6144, maxNCtx: 16384, preferredGpuLayers: 999, parallelSlots: 2, idleUnloadSeconds: 600 },
  T3: { cgroupMemMaxMb: 12288, maxNCtx: 32768, preferredGpuLayers: 999, parallelSlots: 2, idleUnloadSeconds: 900 },
  T4: { cgroupMemMaxMb: 24576, maxNCtx: 65536, preferredGpuLayers: 999, parallelSlots: 4, idleUnloadSeconds: 1200 },
};

function leafReason(snapshot, id) {
  const leaf = snapshot?.capabilities?.[id];
  return leaf && leaf.state !== "unknown" ? leaf.reason : null;
}

function leafState(snapshot, id) {
  return snapshot?.capabilities?.[id]?.state ?? null;
}

/** Parses the reason field back into a number for leaves that carry a numeric value as a string
 * (mem.available_mb, cpu.cores, gpu.N.vram_mb) -- see main.rs's leaf()/reason-as-value convention. */
function numericLeaf(snapshot, id) {
  const raw = leafReason(snapshot, id);
  const value = raw == null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Best (largest known-VRAM) GPU across the up-to-4 enumerated slots, ignoring GPUs whose vendor
 * is unknown or whose VRAM couldn't be determined (e.g. Intel iGPU, no sysfs path, no nvidia-smi). */
function bestGpu(snapshot) {
  let best = null;
  for (let index = 0; index < 4; index++) {
    if (leafState(snapshot, `gpu.${index}.vendor`) !== "available") continue;
    const vendor = leafReason(snapshot, `gpu.${index}.vendor`);
    const vramMb = numericLeaf(snapshot, `gpu.${index}.vram_mb`);
    const vulkan = leafState(snapshot, `gpu.${index}.vulkan`) === "available";
    if (vramMb == null) continue; // present but unmeasured (e.g. Intel shared memory) -- doesn't count toward a GPU tier
    if (!best || vramMb > best.vramMb) best = { index, vendor, vramMb, vulkan };
  }
  return best;
}

function ramTierIndex(availableMb) {
  if (availableMb == null) return 0; // unknown RAM -- fail toward the safest (smallest) tier
  for (let index = 0; index < RAM_TIER_MB.length; index++) {
    if (availableMb < RAM_TIER_MB[index]) return index;
  }
  return TIERS.length - 1;
}

function gpuTierIndex(vramMb) {
  if (vramMb == null) return -1; // no GPU tier contribution
  for (let index = GPU_TIER_VRAM_MB.length - 1; index >= 0; index--) {
    if (vramMb >= GPU_TIER_VRAM_MB[index]) return index + 2; // GPU_TIER_VRAM_MB[0] maps to T2
  }
  return -1;
}

export class LocalAiHardwareProfiler extends BaseClass {
  constructor(appServer) {
    super(appServer);
    this._cached = null;
  }

  async readSnapshot() {
    return this.readJson(SNAPSHOT_PATH, null);
  }

  /** Pure function (exported for tests): derive { tier, ramAvailableMb, cpuCores, gpu, reason }
   * from a platform-capabilities snapshot object. Never throws -- a missing/malformed snapshot
   * degrades to T0 with a clear reason rather than crashing whatever calls it. */
  static computeTier(snapshot) {
    if (!snapshot || typeof snapshot !== "object") {
      return { tier: "T0", ramAvailableMb: null, cpuCores: null, gpu: null, reason: "no-snapshot" };
    }
    const ramAvailableMb = numericLeaf(snapshot, "mem.available_mb");
    const cpuCores = numericLeaf(snapshot, "cpu.cores");
    const gpu = bestGpu(snapshot);

    const ramIndex = ramTierIndex(ramAvailableMb);
    const gpuIndex = gpuTierIndex(gpu?.vramMb ?? null);
    const finalIndex = Math.max(ramIndex, gpuIndex);

    return {
      tier: TIERS[finalIndex],
      ramAvailableMb,
      cpuCores,
      gpu,
      reason: gpuIndex > ramIndex ? "gpu-vram" : "ram-available",
    };
  }

  static getBudget(tier) {
    return TIER_BUDGETS[tier] ?? TIER_BUDGETS.T0;
  }

  /** Cached end-to-end read+compute; callers needing a fresh read after a hotplug event should
   * call refresh() explicitly rather than relying on TTL expiry (none here by design -- the
   * platform-capabilities snapshot is only regenerated on boot/hotplug, so staleness is a
   * hotplug-event-driven refresh() call, not a polling concern). */
  async getProfile() {
    if (this._cached) return this._cached;
    return this.refresh();
  }

  async refresh() {
    const snapshot = await this.readSnapshot();
    const profile = LocalAiHardwareProfiler.computeTier(snapshot);
    profile.budget = LocalAiHardwareProfiler.getBudget(profile.tier);
    this._cached = profile;
    return profile;
  }
}
