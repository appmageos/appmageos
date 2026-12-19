// Thin BaseService wrapper around AIInferenceManager so it can be resolved via the
// normal appServer.getService("AIInferenceService") registry, like every other
// AppMageOS service. AIInferenceManager itself intentionally has no AppMageOS/
// AppBuilder BaseService coupling — it's a plain, portable class (see its own header
// comment for the rewrite rationale vs. the AppBuilder original).
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AIInferenceManager } from "../ai/AIInferenceManager.js";
import { AIBackendManager } from "../ai/AIBackendManager.js";
import { UserAiSettingsStore } from "../ai/UserAiSettingsStore.js";
import { LocalAiHardwareProfiler } from "../ai/LocalAiHardwareProfiler.js";
import { LocalModelCatalogService } from "../ai/LocalModelCatalogService.js";
import { LocalModelDownloadService } from "../ai/LocalModelDownloadService.js";
import { LocalModelRegistry } from "../ai/LocalModelRegistry.js";
import { LocalAiOrchestrator, DefaultRunnerLauncher, RUNNER_MEMORY_SAFETY_MULTIPLIER, TOTAL_RUNNER_BUDGET_FRACTION } from "../ai/LocalAiOrchestrator.js";
import { LocalAIProvider } from "../ai/LocalAIProvider.js";
import { AppMageCloudProvider, APPMAGE_CLOUD_PROVIDER } from "../ai/providers/AppMageCloudProvider.js";
import { appMageCloudBackend } from "../ai/AppMageCloudBackend.js";
import { LOCAL_MODEL_CATALOG } from "../ai/LocalModelCatalog.js";
import { ModelState } from "../ai/LocalModelRegistry.js";
import { AssistantReadinessTracker } from "../ai/AssistantReadiness.js";

export const LOCAL_BACKEND_ID = "local-ai-engine";
const LOCAL_CAPS_BY_KIND = { llm: ["chat", "tool-agent"], embed: ["embeddings"], stt: ["stt", "stt-realtime"], tts: ["tts", "tts-streaming"] };

/**
 * First-run spec §3: whether the on-device engine may answer, and with what. It counts
 * only when the person chose it (an activity routed to it in Settings › Assistant, or
 * `localAi.enabled`) AND a model of that kind is already downloaded: a signed-out person gets the
 * AppMage Account sign-in card, never a silent small model, and a message never starts a
 * download (that is an explicit step in Settings › AI Models).
 * @returns {{ health: string, capabilities: string[], downloaded: Record<string,string[]> }}
 */
export function localBackendAvailability({ settings = null, states = {}, catalog = LOCAL_MODEL_CATALOG, capabilities = [] } = {}) {
  const downloaded = {};
  for (const entry of catalog) {
    if (states?.[entry.id]?.state === ModelState.DOWNLOADED) (downloaded[entry.kind] ||= []).push(entry.id);
  }
  const chosen = Object.values(settings?.routing || {}).some((route) => route?.mode === "fixed" && (route.backendId === LOCAL_BACKEND_ID || route.providerId === LOCAL_BACKEND_ID));
  const enabled = chosen || settings?.localAi?.enabled === true;
  const offered = new Set(capabilities);
  const ready = enabled ? [...new Set(Object.keys(downloaded).flatMap((kind) => LOCAL_CAPS_BY_KIND[kind] || []))].filter((cap) => offered.has(cap)) : [];
  const health = !enabled ? "off" : ready.includes("chat") ? "healthy" : "not-downloaded";
  // Listed with everything it could do (Settings offers its models); only `ready` is served.
  return { health, capabilities: health === "healthy" ? ready : capabilities, downloaded };
}

/**
 * local-ai-engine-architecture.md §9. A realtime voice session needs THREE runners resident at
 * once (STT connected for the whole session, LLM and TTS each spun up per turn).
 *
 * An earlier version of this function gated stt-realtime/tts-streaming behind a flat
 * `parallelSlots >= 2` (T2+) tier check, reasoning that T1's per-runner ceiling (cgroupMemMaxMb:
 * 2560) x 3 runners = 7.68GB, more than the test laptop's whole 7.1GB of RAM. That reasoning was wrong,
 * caught directly by the user (2026-09-14): 2560MB is the LLM-sized flat tier ceiling, not what
 * a 60MB piper TTS model or a 250MB moonshine STT model actually needs. Real math, using each
 * default pick's own catalog `ramRequiredMB` (T1: qwen3-1.7b ~1.3GB + moonshine-base ~250MB +
 * piper-en-single ~60MB = ~1.6GB, times the same RUNNER_MEMORY_SAFETY_MULTIPLIER
 * LocalAiOrchestrator actually enforces per runner) comfortably fits inside T1's real available
 * RAM. Fixed to estimate the ACTUAL combined footprint of the current machine's default LLM+STT+
 * TTS picks against `TOTAL_RUNNER_BUDGET_FRACTION` of real available RAM -- the exact same
 * budget LocalAiOrchestrator._evictIfNeeded() enforces at runtime, so this capability estimate
 * and the orchestrator's own admission decision can't drift apart. A machine that's genuinely
 * too tight (an unusual T0 with very little RAM, say) still correctly reports voice unavailable;
 * a T1 with normal RAM now correctly reports it available and lets the orchestrator's own
 * memory-aware eviction be the real, live arbiter.
 *
 * Local STT is streaming-only (LocalAIProvider.transcribeAudio() throws for batch) -- with no
 * realtime capability there is nothing left to offer, so no "stt" tag at all when it doesn't fit.
 * Batch "tts" (avatar's non-realtime speak() preview) stays available regardless -- it never
 * needs to coexist with STT/LLM.
 */
/**
 * The local chat model a realtime voice session should use: the largest runnable catalog LLM
 * that fits ALONGSIDE the default STT and TTS picks within the same runner budget
 * LocalAiOrchestrator._evictIfNeeded() enforces, preferring the default chat pick when it fits.
 * Returns null when no LLM fits (or there is no STT/TTS pick, or no RAM reading at all).
 *
 * Why a separate pick (found on the 0.2.0 release candidate, 2026-12-01): the gate used to test
 * the DEFAULT chat model + STT + TTS. A T2 machine (7.1GB available) defaults to qwen3-4b
 * (3200MB x1.5 = 4800MB), so 4800 + 375 + 450 = 5625MB > 0.75 x 7094 = 5320MB and realtime
 * voice was withheld entirely -- the resolver then fell back to Deepgram with no account and
 * Spark silently stopped hearing anyone. More RAM => bigger default LLM => no voice. A voice
 * turn needs a model that can stay resident next to STT+TTS (or the orchestrator evicts one
 * every turn), not the biggest chat model the machine can hold on its own.
 */
export function pickLocalVoiceLlm(catalogEntries, profile, catalogService, defaultSet) {
  const ramRequiredMbFor = (id) => {
    const entry = catalogService?.getEntry(id);
    const eligibility = LocalModelCatalogService.computeEligibility(entry, profile);
    return eligibility.runnable ? eligibility.variant.ramRequiredMB : null;
  };
  const withSafety = (mb) => Math.ceil(mb * RUNNER_MEMORY_SAFETY_MULTIPLIER);
  const sttMb = ramRequiredMbFor(defaultSet?.stt);
  const ttsMb = ramRequiredMbFor(defaultSet?.tts);
  if (!Number.isFinite(sttMb) || !Number.isFinite(ttsMb)) return null;
  const totalBudgetMb = (profile?.ramAvailableMb ?? 0) * TOTAL_RUNNER_BUDGET_FRACTION;
  const remainingMb = totalBudgetMb - withSafety(sttMb) - withSafety(ttsMb);
  if (!(remainingMb > 0)) return null;

  const candidateIds = [...new Set([
    defaultSet?.llm,
    ...(catalogEntries || []).filter((entry) => entry.kind === "llm").map((entry) => entry.id),
  ].filter(Boolean))];
  const fitting = candidateIds
    .map((id) => ({ id, mb: ramRequiredMbFor(id) }))
    .filter(({ mb }) => Number.isFinite(mb) && withSafety(mb) <= remainingMb);
  if (fitting.length === 0) return null;
  const preferred = fitting.find(({ id }) => id === defaultSet?.llm);
  return (preferred || fitting.sort((x, y) => y.mb - x.mb)[0]).id;
}

export function computeLocalBackendCapabilities(catalogEntries, profile, catalogService, defaultSet) {
  const supportsRealtimeVoice = pickLocalVoiceLlm(catalogEntries, profile, catalogService, defaultSet) !== null;

  const capabilitiesByKind = {
    llm: ["chat", "tool-agent"],
    embed: ["embeddings"],
    stt: supportsRealtimeVoice ? ["stt", "stt-realtime"] : [],
    tts: supportsRealtimeVoice ? ["tts", "tts-streaming"] : ["tts"],
  };
  return [...new Set(catalogEntries.flatMap((entry) => capabilitiesByKind[entry.kind] || []))];
}

export default class AIInferenceService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.manager = new AIInferenceManager(appServer);
  }

  async initialize() {
    const osConfig = await this.appServer.getService("OSConfigurationService");
    const identity = await this.appServer.getService("OSIdentityService");
    const elevation = await this.appServer.getService("OSElevationService");

    this.settingsStore = new UserAiSettingsStore(this.appServer, osConfig, identity, elevation);
    this.backendManager = new AIBackendManager(this.appServer, this.manager, this.settingsStore);

    await this._initializeLocalBackend();
    this._initializeAppMageCloud();

    // One readiness state for every Assistant surface, pushed on change.
    this.readiness = new AssistantReadinessTracker({
      appServer: this.appServer,
      listBackends: () => this.backendManager.listBackends({}),
      log: this.log,
    });
    this.backendManager.setReadiness(this.readiness);
    this.readiness.start();
  }

  async destroy() {
    this.readiness?.stop();
    await super.destroy?.();
  }

  /**
   * AppMage Cloud: AI through the person's AppMage Account (the portal's pooled
   * gateway), signed with the account session instead of a key. Listed as a backend only while an
   * account with the `ai` scope is signed in; then it is the default in auto routing (chat, voice,
   * background) unless the person chose an account explicitly (appmage-cloud-ai.md).
   */
  _initializeAppMageCloud() {
    const service = async () => {
      const found = await Promise.resolve(this.appServer.getService("AppMageAccountService")).catch(() => null);
      if (!found) throw new Error("AppMage Cloud: no AppMage Account service here.");
      return found;
    };
    const account = {
      portalUrl: async () => (await service()).portalUrl(),
      accessToken: async () => (await service()).accessToken(),
      refreshAccessToken: async () => (await service()).refreshAccessToken(),
      aiUsage: async (options) => (await service()).aiUsage(options),
    };
    this.manager.registerLocalProvider(APPMAGE_CLOUD_PROVIDER, AppMageCloudProvider, { account });
    // A portal that can't be reached keeps AppMage Cloud listed (health "unreachable")
    // instead of dropping it, so a conversation bound to it is never "not configured".
    let lastReachable = null;
    this.backendManager.registerBackendSource(async () => {
      const found = await service().catch(() => null);
      const status = typeof found?.aiUsageStatus === "function"
        ? await found.aiUsageStatus().catch(() => ({ value: null, signedIn: false, reachable: true }))
        : { value: await account.aiUsage().catch(() => null), signedIn: true, reachable: true };
      if (lastReachable !== null && lastReachable !== status.reachable) this.readiness?.refresh().catch(() => {});
      lastReachable = status.reachable;
      return appMageCloudBackend(status.value, { signedIn: status.signedIn, reachable: status.reachable });
    });
  }

  /**
   * Wires the local-ai-engine (local-ai-engine-architecture.md §9, corrected per review):
   * "everything goes through AIInferenceManager, local is one among all the providers" --
   * LocalAIProvider is registered into AIInferenceManager exactly like a cloud provider class
   * (registerLocalProvider(), no API key required), and AIBackendManager.registerLocalBackend()
   * is used ONLY for discoverability (listBackends()/routing/capabilities/quality-tier) with
   * `handler: null` -- AIBackendManager's own dispatch now recognizes "local-ai-engine" as an
   * AIInferenceManager-registered provider and routes through `this.inference.*` uniformly, the
   * same path a cloud account uses, never touching a "local handler" escape hatch.
   *
   * KNOWN PLACEMENT DEVIATION FROM §2 (tracked, not silent): the spec places
   * LocalAiOrchestrator inside user-session-server@%i, with system-ui-server calling it over an
   * existing IPC channel. Implemented here in-process within system-ui-server instead, for now --
   * fully functional and independently testable, but not yet moved across that process boundary.
   * Follow-up: relocate the orchestrator once the exact IPC channel is confirmed and wired.
   */
  async _initializeLocalBackend() {
    const hardwareProfiler = new LocalAiHardwareProfiler(this.appServer);
    const catalogService = new LocalModelCatalogService(this.appServer, hardwareProfiler);
    const downloadService = new LocalModelDownloadService(this.appServer);
    const registry = new LocalModelRegistry(this.appServer);
    await registry.reconcile();

    this.localOrchestrator = new LocalAiOrchestrator(this.appServer, {
      runnerLauncher: new DefaultRunnerLauncher(),
      hardwareProfiler,
      catalogService,
      downloadService,
      registry,
    });

    // Deliberately NOT "local" -- that's AIBackendManager's own generic fallback providerId
    // for any unlabeled local backend registration, and colliding with it broke an unrelated
    // test's default-model resolution (see AICapabilities.js's comment on this same key).
    const providerId = "local-ai-engine";
    this.manager.registerLocalProvider(providerId, LocalAIProvider, {
      orchestrator: this.localOrchestrator,
      catalogService,
    });

    // §8: a single backend-level qualityTier is an approximation for a multi-model backend
    // (chat/stt/tts/embed can each resolve a different catalog entry with a different tier) --
    // representative of the LLM pick specifically, since chat/tool-agent is the most
    // user-visible activity. Per-activity precision is a documented follow-up (§8.1 note), not
    // silently pretended here.
    const profile = await hardwareProfiler.getProfile();
    const defaultSet = LocalModelCatalogService.computeDefaultSet(profile);
    const qualityTier = catalogService.getEntry(defaultSet.llm)?.qualityTier;

    // See computeLocalBackendCapabilities's own doc comment: local-only voiceMode.available
    // correctness (the tts-streaming tag) and the realtime-voice memory-fit estimate (does the
    // real default LLM+STT+TTS footprint fit in available RAM) both live there.
    const capabilities = computeLocalBackendCapabilities(LOCAL_MODEL_CATALOG, profile, catalogService, defaultSet);
    // The chat model voice turns use on this backend (null: no realtime voice locally). Read by
    // AIAgentService.converse() for voiceMode turns resolved to local-ai-engine.
    this.localVoiceLlm = pickLocalVoiceLlm(LOCAL_MODEL_CATALOG, profile, catalogService, defaultSet);

    this.backendManager.registerLocalBackend({
      id: LOCAL_BACKEND_ID,
      name: "Local AI (on-device)",
      providerId,
      capabilities,
      models: LOCAL_MODEL_CATALOG.map((entry) => entry.id),
      qualityTier,
      // No handler: AIBackendManager routes "local-ai-engine" through AIInferenceManager
      // (registered above) since it recognizes the providerId, exactly like a cloud account.
      handler: null,
      // Healthy only when chosen and downloaded (localBackendAvailability).
      availability: async () => localBackendAvailability({
        settings: await this.settingsStore.read().catch(() => null),
        states: registry.getAllStates(),
        capabilities,
      }),
    });
  }
}

