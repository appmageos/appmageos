// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalogService.js
//
// Phase 1 of local-ai-engine-architecture.md: catalog + eligibility + default-set computation.
// Download/registry/reconciliation (§5) and the actual DownloadManager D-Bus integration are
// separate, later pieces -- this service only answers "what models exist" and "what should run
// on this machine", both pure functions of the catalog + a LocalAiHardwareProfiler profile.

import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { LOCAL_MODEL_CATALOG, getCatalogEntry, getCatalogEntriesByKind } from "./LocalModelCatalog.js";

// Per-tier guaranteed-default picks (§3). T2's LLM pick depends on whether a real GPU was
// detected (CPU-path qwen3-4b vs. GPU-offloaded qwen3-8b) -- everything else is fixed per tier.
// stt: capped at "moonshine-base" for every tier T1+ -- a "moonshine-medium" catalog id existed
// here before this pass but pointed at no real sherpa-onnx conversion (unverifiable against any
// real HF repo, unlike -tiny/-base which are confirmed against csukuangfj's actual releases,
// 2026-09-13). Re-add a bigger STT default once a real larger Moonshine (or other) sherpa-onnx
// conversion is confirmed to exist -- guessing one back in would repeat the exact mistake this
// same pass just fixed for -tiny/-base's file lists.
const DEFAULT_SET_BY_TIER = {
  T0: { llm: "lfm2.5-1.2b-instruct", stt: "moonshine-tiny", tts: "piper-en-single", embed: "all-minilm-l6-v2" },
  // T1 default fixed 2026-09-15 (caught live: test laptop -- an actual T1 machine -- still defaulted to
  // qwen3-1.7b, which wasn't even downloaded, instead of the model that beat it head-to-head in
  // the exact benchmark that WAS run on this same T1 hardware; see lfm2.5-1.2b-instruct's own
  // catalog notes). qwen3-1.7b stays in the catalog as a known-working fallback, same as
  // qwen3-0.6b's own "superseded" note already establishes for this exact situation.
  T1: { llm: "lfm2.5-1.2b-instruct", stt: "moonshine-base", tts: "piper-en-single", embed: "all-minilm-l6-v2" },
  T2: { llm: "qwen3-4b", stt: "moonshine-base", tts: "kokoro-82m", embed: "bge-small-en-v1.5" },
  T3: { llm: "qwen3-14b", stt: "moonshine-base", tts: "kokoro-82m", embed: "bge-small-en-v1.5" },
  T4: { llm: "qwen3-32b", stt: "moonshine-base", tts: "kokoro-82m", embed: "mxbai-embed-large" },
};
const T2_GPU_LLM_OVERRIDE = "qwen3-8b";

export class LocalModelCatalogService extends BaseClass {
  constructor(appServer, hardwareProfiler) {
    super(appServer);
    this.hardwareProfiler = hardwareProfiler;
  }

  listCatalog() {
    return LOCAL_MODEL_CATALOG;
  }

  getEntry(id) {
    return getCatalogEntry(id);
  }

  listByKind(kind) {
    return getCatalogEntriesByKind(kind);
  }

  /** Pure function (exported as a static for tests): does at least one variant of this catalog
   * entry fit the machine's local-AI memory budget? Returns the best-fitting (largest that still
   * fits) variant on success, or a human-readable reason on failure -- this is what disables the
   * Download button in Settings (§7.1) rather than letting a doomed download get queued. */
  /** The download size of a catalog variant: its declared bytes, else its weights (ramRequiredMB is
   * the weights' size, see LocalModelCatalog), else unknown (null). */
  static downloadBytes(variant) {
    if (Number.isFinite(variant?.downloadBytes)) return variant.downloadBytes;
    return Number.isFinite(variant?.ramRequiredMB) ? variant.ramRequiredMB * 1024 * 1024 : null;
  }

  static computeEligibility(entry, profile) {
    const budgetMb = profile?.budget?.cgroupMemMaxMb;
    if (!entry) return { runnable: false, reason: "unknown-model" };
    if (!Number.isFinite(budgetMb)) return { runnable: false, reason: "no-hardware-profile" };

    const variants = Array.isArray(entry.variants) ? entry.variants : [];
    if (variants.length === 0) return { runnable: false, reason: "no-variants-declared" };

    const fitting = variants
      .filter((variant) => Number.isFinite(variant.ramRequiredMB) && variant.ramRequiredMB <= budgetMb)
      .sort((a, b) => b.ramRequiredMB - a.ramRequiredMB)[0];
    if (fitting) return { runnable: true, variant: fitting, reason: null };

    const smallest = [...variants].sort((a, b) => a.ramRequiredMB - b.ramRequiredMB)[0];
    return {
      runnable: false,
      variant: null,
      reason: `needs ${smallest.ramRequiredMB}MB, this machine's local-AI budget is ${budgetMb}MB`,
    };
  }

  /** Pure function (exported as a static for tests): the tier's guaranteed default { llm, stt,
   * tts, embed } catalog ids, resolving T2's GPU-vs-CPU LLM ambiguity from the real profile. */
  static computeDefaultSet(profile) {
    const tier = profile?.tier || "T0";
    const base = DEFAULT_SET_BY_TIER[tier] || DEFAULT_SET_BY_TIER.T0;
    if (tier === "T2" && profile?.gpu?.vramMb) {
      return { ...base, llm: T2_GPU_LLM_OVERRIDE };
    }
    return { ...base };
  }

  async computeEligibilityForCurrentMachine(id) {
    const profile = await this.hardwareProfiler.getProfile();
    return LocalModelCatalogService.computeEligibility(this.getEntry(id), profile);
  }

  async computeDefaultSetForCurrentMachine() {
    const profile = await this.hardwareProfiler.getProfile();
    return LocalModelCatalogService.computeDefaultSet(profile);
  }
}
