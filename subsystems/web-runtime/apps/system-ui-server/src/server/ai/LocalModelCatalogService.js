// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalogService.js
//
// Phase 1 of local-ai-engine-architecture.md: catalog + eligibility + default-set computation.
// Download/registry/reconciliation (§5) and the actual DownloadManager D-Bus integration are
// separate, later pieces -- this service only answers "what models exist" and "what should run
// on this machine", both pure functions of the catalog + a LocalAiHardwareProfiler profile.

import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { LOCAL_MODEL_CATALOG, getCatalogEntry, getCatalogEntriesByKind } from "./LocalModelCatalog.js";
import { DEFAULT_SET_BY_TIER, T2_GPU_LLM_OVERRIDE } from "./LocalModelDefaults.js";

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
