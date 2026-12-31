// RPC surface for the Settings -> AI Models panel (local-ai-engine-architecture.md §7.1):
// list the on-device model catalog with live eligibility/install state, and let any signed-in
// user (admin-free per §5) download or delete a model by id. Model *selection* (which model an
// activity actually uses) stays entirely in AiAgentRpc/UserAiSettingsStore's routing -- this
// surface only manages what's on disk, per explicit scoping instruction.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { LOCAL_MODEL_CATALOG, getCatalogEntry, isOffered } from "../ai/LocalModelCatalog.js";
import { LocalModelCatalogService } from "../ai/LocalModelCatalogService.js";
import { IMAGE_MODEL_RIGHTS, MODEL_RIGHTS, shownRights } from "../ai/ModelRights.js";
import { assertLiveSpace } from "../helpers/availability.js";

export default class LocalModelsRpc extends BaseRpc {

  async _orchestrator() {
    const inferenceService = await this.appServer.getService("AIInferenceService");
    if (!inferenceService?.localOrchestrator) {
      throw new Error("The local AI engine is not available on this machine.");
    }
    return inferenceService.localOrchestrator;
  }

  _emit(id, payload) {
    this.appServer.io?.emit("local-ai:model-download-status", { id, ...payload });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "The AI models that run on this computer itself: which are offered and which are downloaded, whether this machine can run each, its size, licence, training data and limits on its use, plus a hardware summary.",
    intents: ["what local AI models are there", "which models run on this computer", "which AI models have I downloaded"],
    schema: z.object({}).optional(),
  })
  async list() {
    const orchestrator = await this._orchestrator();
    const profile = await orchestrator.hardwareProfiler.getProfile();
    const models = LOCAL_MODEL_CATALOG.filter((entry) => isOffered(entry, orchestrator.registry.getState(entry.id).state === "downloaded")).map((entry) => {
      const eligibility = LocalModelCatalogService.computeEligibility(entry, profile);
      const state = orchestrator.registry.getState(entry.id);
      const variant = state.variant || eligibility.variant || entry.variants?.[0] || null;
      return {
        id: entry.id,
        kind: entry.kind,
        family: entry.family,
        qualityTier: entry.qualityTier,
        license: entry.license,
        // Licence, training data and what limits its use: shown before a download.
        rights: shownRights(MODEL_RIGHTS[entry.id]),
        // { replacedBy } for a model that is no longer offered but still works here.
        retired: entry.retired ?? null,
        contextMax: entry.contextMax ?? null,
        quant: variant?.quant ?? null,
        ramRequiredMB: variant?.ramRequiredMB ?? null,
        runnable: eligibility.runnable,
        eligibilityReason: eligibility.reason,
        state: state.state,
        // "waiting-for-network" while a download pauses for the internet.
        phase: state.state === "downloading" ? (state.phase || "downloading") : null,
        errorReason: state.reason || null,
        // DownloadFailedError code; Settings words the failure from it, never from errorReason.
        errorCode: state.code || null,
      };
    });
    return {
      hardware: { tier: profile.tier, ramAvailableMb: profile.ramAvailableMb, cpuCores: profile.cpuCores, gpu: profile.gpu || null },
      // Which model id this exact machine auto-selects per kind (LocalModelCatalogService's
      // hardware-tier default, the same computation AIInferenceService uses to pick the real
      // local-ai-engine backend) -- lets Settings preselect "Auto" and show what it actually
      // resolves to, instead of the picker defaulting to an arbitrary catalog entry.
      defaultSet: LocalModelCatalogService.computeDefaultSet(profile),
      models,
      // The models that are part of the system, for the credits.
      builtIn: Object.entries(IMAGE_MODEL_RIGHTS).map(([id, rights]) => ({ id, rights: shownRights(rights) })),
    };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    description: "Start downloading a catalog model by id. Refuses (no download starts) if this machine can't actually run the model -- eligibility is re-checked here, not just trusted from the client. Returns immediately; progress streams over the 'local-ai:model-download-status' socket event.",
    intents: ["download an AI model for this computer"],
    schema: z.object({ id: z.string(), spaceConfirmed: z.boolean().optional() }),
  })
  async download({ id, spaceConfirmed = false }) {
    const orchestrator = await this._orchestrator();
    const entry = getCatalogEntry(id);
    if (!entry) throw new Error(`Unknown model id '${id}'.`);

    if (entry.retired) throw new Error(`'${id}' is no longer offered; use '${entry.retired.replacedBy}'.`);

    const profile = await orchestrator.hardwareProfiler.getProfile();
    const eligibility = LocalModelCatalogService.computeEligibility(entry, profile);
    if (!eligibility.runnable) {
      throw new Error(`This machine can't run '${id}': ${eligibility.reason}`);
    }

    const current = orchestrator.registry.getState(id);
    if (current.state === "downloading") return { started: false, reason: "already-downloading" };
    // While trying AppMageOS the model would be kept in memory: say so before it starts.
    await assertLiveSpace(LocalModelCatalogService.downloadBytes(eligibility.variant), { confirmed: spaceConfirmed });

    orchestrator.registry.markDownloading(id);
    this._emit(id, { state: "downloading", percent: 0 });

    // Fire-and-forget: the RPC call returns immediately, the actual transfer (which can take
    // minutes) streams progress over the socket instead of holding the request open.
    orchestrator.downloadService
      .downloadEntry(entry, eligibility.variant, {
        onProgress: ({ percent, fileIndex, totalFiles, phase = "downloading" }) => {
          if (orchestrator.registry.getState(id)?.phase !== phase) orchestrator.registry.markDownloading(id, phase);
          this._emit(id, { state: "downloading", phase, percent, fileIndex, totalFiles });
        },
      })
      .then(() => {
        orchestrator.registry.markDownloaded(id, eligibility.variant);
        this._emit(id, { state: "downloaded" });
      })
      .catch((err) => {
        if (err.code === "cancelled") {
          orchestrator.registry.markNotDownloaded(id);
          this._emit(id, { state: "not-downloaded" });
          return;
        }
        orchestrator.registry.markError(id, err.message, err.code || null);
        this._emit(id, { state: "error", reason: err.message, code: err.code || null });
        this.log?.warn?.("LocalModelsRpc: download failed", { id, error: err.message, code: err.code || null, detail: err.detail || null });
      });

    return { started: true };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", check: "LocalModelsRpc.list",
    description: "Cancel a model download that is running or waiting for the internet connection. Stops the transfer job and the wait; the model goes back to not downloaded. Returns {cancelled:false} when nothing is downloading.",
    intents: ["stop the AI model download"],
    schema: z.object({ id: z.string() }),
  })
  async cancelDownload({ id }) {
    const orchestrator = await this._orchestrator();
    if (!getCatalogEntry(id)) throw new Error(`Unknown model id '${id}'.`);
    if (orchestrator.registry.getState(id).state !== "downloading") return { cancelled: false, reason: "not-downloading" };
    const cancelled = orchestrator.downloadService.cancelEntry?.(id) === true;
    return cancelled ? { cancelled: true } : { cancelled: false, reason: "not-cancellable" };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", check: "LocalModelsRpc.list",
    description: "Delete a downloaded catalog model's files by id, freeing disk space. Refuses while a download is in progress.",
    intents: ["remove a downloaded AI model", "free the space a local model takes"],
    schema: z.object({ id: z.string() }),
  })
  async deleteModel({ id }) {
    const orchestrator = await this._orchestrator();
    const entry = getCatalogEntry(id);
    if (!entry) throw new Error(`Unknown model id '${id}'.`);

    const current = orchestrator.registry.getState(id);
    if (current.state === "downloading") {
      throw new Error(`Can't delete '${id}' while it is downloading.`);
    }

    await orchestrator.downloadService.deleteEntry(entry);
    await orchestrator.registry.reconcile();
    const state = orchestrator.registry.getState(id);
    this._emit(id, { state: state.state });
    return { ok: true, state: state.state };
  }
}
