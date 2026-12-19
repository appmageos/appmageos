// subsystems/web-runtime/apps/system-ui-server/src/server/ai/AIBackendManager.js
// Centralized capability-based AI backend resolution and execution engine for AppMageOS.

import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import {
  AI_CAPABILITIES,
  AI_ACTIVITIES,
  PROVIDER_CAPABILITY_MAP,
  DEFAULT_MODELS_PER_PROVIDER,
} from "./AICapabilities.js";
import { FAILURE } from "./providerFailure.js";

/** AppMage Cloud, the router (AppMageCloudProvider.APPMAGE_CLOUD_PROVIDER; not imported, to keep
 * provider code out of this module). */
const APPMAGE_CLOUD_PROVIDER = "appmage-cloud";

/** A coded resolution failure: the turn says it in plain words (providerFailure.reachSentence). */
const coded = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });

export class AIBackendManager extends BaseClass {
  constructor(appServer, inferenceManager, userAiSettingsStore) {
    super(appServer);
    this.inference = inferenceManager;
    this.settingsStore = userAiSettingsStore;
    this.localBackends = new Map(); // id -> backend definition
    this._healthSource = null; // async () => ModelAccountHealth | null (set by AIAgentService)
    this.readiness = null; // AssistantReadinessTracker (set by AIInferenceService)
  }

  /** The AssistantReadiness tracker every Assistant surface reads. */
  setReadiness(tracker) {
    this.readiness = tracker || null;
  }

  /** AppMage Cloud refused voice because the allowance is used up: readiness says voice is off until it's back. */
  noteVoiceAllowance(refusal) {
    this.readiness?.noteVoiceAllowance?.(refusal);
  }

  /** The current AssistantReadiness, or null when there is no tracker (tests, early start). */
  async getReadiness({ fresh = false } = {}) {
    if (!this.readiness) return null;
    try {
      return fresh ? await this.readiness.refresh() : await this.readiness.get();
    } catch (error) {
      this.log?.warn?.("AIBackendManager: readiness not computed", { error: error?.message });
      return null;
    }
  }

  /**
   * Where accounts out of credit are recorded (ModelAccountHealth, per user). listBackends()
   * then shows such an account as unavailable with the reason, and resolveBackend() moves to the
   * next working account instead of sending a turn that will be refused ("model must work").
   * @param {(() => Promise<any>)|null} source
   */
  setHealthSource(source) {
    this._healthSource = typeof source === "function" ? source : null;
  }

  async _accountHealth() {
    if (!this._healthSource) return null;
    try {
      return await this._healthSource();
    } catch (error) {
      this.log?.warn?.("AIBackendManager: account health not read", { error: error?.message });
      return null;
    }
  }

  async _getAccountService() {
    return (
      this.appServer?.getService?.("UserAccountService") ||
      this.appServer?._services?.get?.("UserAccountService")
    );
  }

  /**
   * Register a local or custom backend without an Online Account.
   */
  registerLocalBackend(backend) {
    if (!backend?.id || !backend?.name) {
      throw new Error("Local backend must provide 'id' and 'name'.");
    }
    const sanitized = {
      id: backend.id,
      name: backend.name,
      type: "local",
      providerId: backend.providerId || "local",
      accountId: null,
      capabilities: Array.isArray(backend.capabilities) ? backend.capabilities : [],
      models: Array.isArray(backend.models) ? backend.models : [backend.model || "local-default"],
      health: backend.health || "healthy",
      // local-ai-engine-architecture.md §8: "minimal" | "standard" | "premium" -- drives the
      // non-invasive "connect a better model" nudge uniformly across local and cloud backends.
      // Additive field; omitted entirely (not defaulted to a guessed tier) for any backend that
      // doesn't declare one, so downstream UI can distinguish "unknown" from "confirmed minimal".
      ...(backend.qualityTier ? { qualityTier: backend.qualityTier } : {}),
      handler: backend.handler || null,
      // Async () => { health, capabilities, downloaded } -- whether the person chose this
      // engine and which of its models are on disk (AIInferenceService.localBackendAvailability).
      availability: typeof backend.availability === "function" ? backend.availability : null,
    };
    this.localBackends.set(sanitized.id, sanitized);
    this.log?.info?.(`Registered local AI backend '${sanitized.id}' with capabilities [${sanitized.capabilities.join(", ")}]`);
    return sanitized;
  }

  unregisterLocalBackend(backendId) {
    return this.localBackends.delete(backendId);
  }

  /**
   * A backend that comes and goes with something else (AppMage Cloud: an AppMage Account signed
   * in). `source()` returns a backend descriptor or null; a failing source is skipped.
   */
  registerBackendSource(source) {
    (this.backendSources ||= []).push(source);
  }

  /**
   * List all available AI backends across Online Accounts and local runtimes.
   * Strips all secret material.
   */
  async listBackends(filter = {}, user = null) {
    const backends = [];

    // 1. Local backends
    for (const lb of this.localBackends.values()) {
      const { handler, availability, ...safeDescriptor } = lb;
      const now = availability ? await Promise.resolve().then(availability).catch((error) => {
        this.log?.warn?.(`Local AI backend '${lb.id}' availability not read: ${error?.message}`);
        return { health: "off" };
      }) : null;
      backends.push(now ? {
        ...safeDescriptor,
        health: now.health || safeDescriptor.health,
        ...(Array.isArray(now.capabilities) ? { capabilities: now.capabilities } : {}),
        ...(now.downloaded ? { downloaded: now.downloaded } : {}),
      } : { ...safeDescriptor });
    }

    // 2. Online Accounts backends
    const accountService = await this._getAccountService();
    if (accountService) {
      const accounts = (await accountService.listAccounts({ service: "ai" })) || [];

      for (const acc of accounts) {
        // Only include accounts where AI service is enabled
        if (acc.services?.ai && !acc.services.ai.enabled) {
          continue;
        }

        const providerId = acc.providerId;
        const capabilities = PROVIDER_CAPABILITY_MAP[providerId] || acc.capabilities || [];
        if (capabilities.length === 0) continue;

        // Stage 7 forward-compat: cli_session providers are only active if registered and healthy
        if (acc.authMode === "cli_session") {
          const cliReady = this.localBackends.has(`cli:${providerId}:${acc.id}`);
          if (!cliReady) continue;
        }

        let health = acc.health || "connected";
        if (acc.paused) health = "paused";

        backends.push({
          id: `cloud:${providerId}:${acc.id}`,
          name: acc.label || `${acc.providerName || providerId} (${acc.id})`,
          type: "cloud_api",
          providerId,
          provider: providerId,
          accountId: acc.id,
          scope: acc.scope || "user",
          capabilities,
          models: this._getModelsForProvider(providerId),
          health: health === "connected" ? "healthy" : health,
          agentAccess: acc.agentAccess || { enabled: true, services: ["ai"] },
        });
      }
    }

    // 3. Backends that come with another account (AppMage Cloud, the router). Listed after the
    // person's own accounts; resolveBackend() still makes the router the default when present.
    for (const source of this.backendSources || []) {
      const backend = await Promise.resolve().then(source).catch((error) => {
        this.log?.warn?.(`AI backend source failed: ${error.message}`);
        return null;
      });
      if (backend?.id) backends.push(backend);
    }

    // Accounts out of credit: unavailable with the reason until the mark lapses (re-probe).
    const health = await this._accountHealth();
    let result = health ? health.annotate(backends) : backends;
    if (filter.capability) {
      result = result.filter((b) => b.capabilities.includes(filter.capability));
    }
    if (filter.activity) {
      const mappedCap = this._activityToCapability(filter.activity);
      if (mappedCap) {
        result = result.filter((b) => b.capabilities.includes(mappedCap));
      }
    }
    if (filter.healthyOnly) {
      result = result.filter((b) => b.health === "healthy");
    }
    if (filter.type) {
      result = result.filter((b) => b.type === filter.type);
    }
    if (filter.agentOnly) {
      result = result.filter((b) => b.agentAccess?.enabled !== false);
    }

    return result;
  }

  _getModelsForProvider(providerId) {
    const models = DEFAULT_MODELS_PER_PROVIDER[providerId];
    if (!models) return [];
    return Object.values(models);
  }

  _activityToCapability(activity) {
    switch (activity) {
      case AI_ACTIVITIES.CHAT:
        return AI_CAPABILITIES.CHAT;
      case AI_ACTIVITIES.VISION:
        return AI_CAPABILITIES.VISION;
      case AI_ACTIVITIES.EMBEDDINGS:
        return AI_CAPABILITIES.EMBEDDINGS;
      case AI_ACTIVITIES.AVATAR:
        return AI_CAPABILITIES.CHAT; // Avatar activity resolves underlying chat capability
      case AI_ACTIVITIES.STT:
        return AI_CAPABILITIES.STT;
      case AI_ACTIVITIES.TTS:
        return AI_CAPABILITIES.TTS;
      case AI_ACTIVITIES.VOICE_REALTIME:
        return AI_CAPABILITIES.VOICE_REALTIME;
      case AI_ACTIVITIES.CODING_AGENT:
        return AI_CAPABILITIES.CODING_AGENT;
      case AI_ACTIVITIES.TOOL_AGENT:
        return AI_CAPABILITIES.TOOL_AGENT;
      default:
        return activity;
    }
  }

  _getAuthenticatedUser() {
    const identity = this.appServer?.getService?.("OSIdentityService") || this.appServer?._services?.get?.("OSIdentityService");
    return identity?.getCurrentUser?.({ allowFallback: true }) || null;
  }

  /**
   * Resolves a backend for a specific capability or activity with strict Fixed vs. Auto policy.
   * Conceptually: resolveBackend({ capability, activity, preferredBackend, model, threadId })
   */
  async resolveBackend(params = {}) {
    const capability = params.capability || this._activityToCapability(params.activity) || AI_CAPABILITIES.CHAT;
    const activity = params.activity || capability;

    const activeUser = this._getAuthenticatedUser();
    const availableBackends = await this.listBackends({});
    const settings = this.settingsStore ? await this.settingsStore.read(activeUser) : null;
    // ignoreRouting: what Auto would pick (Settings' "Auto" label), not the fixed route.
    const routing = (!params.ignoreRouting && settings?.routing?.[activity]) || { mode: "auto", backendId: null, model: null };

    let targetBackendId = params.preferredBackend || params.backendId || routing.backendId || null;
    let targetModel = params.model || routing.model || null;
    let mode = params.mode || routing.mode || "auto";

    // 1. Thread-bound immutability check
    let failedOver = null;
    if (params.threadBackendId) {
      targetBackendId = params.threadBackendId;
      if (params.threadModel) targetModel = params.threadModel;
      mode = "fixed"; // Thread-bound execution is always strictly fixed
      // ...except when that account is out of credit: a conversation is bound to the account
      // that started it (history is provider-neutral), so it moves to the next working account
      // with a note instead of failing every turn until someone tops it up.
      const bound = availableBackends.find((b) => b.id === targetBackendId || b.accountId === targetBackendId);
      // A conversation once bound to the on-device engine when the person never chose
      // it (the old silent fallback) is answered by auto routing again, not by a model that is off.
      if (bound?.type === "local" && bound.health === "off") {
        mode = "auto";
        targetBackendId = null;
        targetModel = null;
      }
      // A person who fixed this activity to one account in Settings keeps that choice (fail fast).
      else if (bound?.health === "unavailable" && bound.unavailableReason && routing.mode !== "fixed") {
        failedOver = { fromBackendId: bound.id, fromName: bound.name, fromProviderId: bound.providerId, reason: bound.unavailableReason };
        mode = "auto";
        targetBackendId = null;
        targetModel = null;
      }
    }

    // 2. Fixed resolution
    if (mode === "fixed" && targetBackendId) {
      const match = availableBackends.find((b) => b.id === targetBackendId || b.accountId === targetBackendId || b.providerId === targetBackendId);
      if (!match) {
        throw coded(`AI backend '${targetBackendId}' is not configured or not found.`, "BACKEND_NOT_FOUND");
      }
      // The service could not be reached (AppMage Cloud while the portal is down or the
      // computer is offline): the turn says so in one sentence; the conversation stays bound to it.
      if (match.health === "unreachable") {
        throw coded(`${match.name || targetBackendId} could not be reached.`, FAILURE.BACKEND_UNREACHABLE, { providerId: match.providerId, provider: match.name || null });
      }
      if (match.type === "local" && (match.health === "not-downloaded" || match.health === "off")) {
        throw coded(`The on-device model is not downloaded.`, FAILURE.LOCAL_MODEL_NOT_DOWNLOADED, { providerId: match.providerId });
      }
      if (match.health !== "healthy") {
        const why = match.unavailableReason ? ` (${match.unavailableReason})` : "";
        throw Object.assign(new Error(`AI backend '${match.name || targetBackendId}' is currently ${match.health}${why}. Auto-switching is disabled in fixed routing mode.`), { code: "BACKEND_UNAVAILABLE", reason: match.unavailableReason || null });
      }
      if (params.requireAgentAccess && match.agentAccess?.enabled === false) {
        throw new Error(`AI backend '${targetBackendId}' has agent access disabled by policy.`);
      }
      if (!match.capabilities.includes(capability)) {
        throw new Error(`AI backend '${targetBackendId}' does not support required capability '${capability}'.`);
      }

      return this._buildResolvedExecution(match, targetModel, activity, capability);
    }

    // 3. Auto resolution: match capability among healthy backends
    const allowed = (b) => b.capabilities.includes(capability) && (!params.requireAgentAccess || b.agentAccess?.enabled !== false);
    const capable = availableBackends.filter((b) => allowed(b) && b.health === "healthy");
    // Every account that could answer is out of credit: try the one marked longest ago (a
    // re-probe, refused fast since providers no longer retry billing refusals) rather than
    // refusing every turn until the marks lapse -- a topped-up account works again at once.
    const outOfCredit = availableBackends.filter((b) => allowed(b) && b.health === "unavailable" && b.unavailableReason)
      .sort((a, b) => (a.unavailableSince ?? 0) - (b.unavailableSince ?? 0));

    if (capable.length === 0 && outOfCredit.length === 0) {
      // A backend that is set up but can't be reached right now is not "none".
      const unreachable = availableBackends.find((b) => allowed(b) && b.health === "unreachable");
      if (unreachable) {
        throw coded(`${unreachable.name} could not be reached.`, FAILURE.BACKEND_UNREACHABLE, { providerId: unreachable.providerId, provider: unreachable.name || null });
      }
      throw coded(`No available or healthy AI backend found for capability '${capability}'.`, FAILURE.NO_AI_BACKEND);
    }

    // Check account service default for 'ai' service
    const accountService = await this._getAccountService();
    const defaultAccId = accountService?._serviceDefaults?.["ai"] || null;
    let selected = null;

    if (capable.length === 0) {
      selected = outOfCredit[0];
      failedOver = null;
    } else {
      // AppMage Cloud, the router: once the machine is signed in to
      // the AppMage Account with the `ai` scope, it is the default for every activity it can do.
      // An explicit choice wins: a fixed route in Settings or a thread's account (handled above),
      // or a model named for this activity. When the router is unavailable the turn falls to
      // the person's own accounts below.
      if (!targetBackendId && !targetModel && !failedOver) {
        selected = capable.find((b) => b.providerId === APPMAGE_CLOUD_PROVIDER) || null;
      }
      if (!selected && defaultAccId) {
        selected = capable.find((b) => b.accountId === defaultAccId);
        const fallenDefault = selected ? null : outOfCredit.find((b) => b.accountId === defaultAccId);
        if (fallenDefault && !failedOver) {
          failedOver = { fromBackendId: fallenDefault.id, fromName: fallenDefault.name, fromProviderId: fallenDefault.providerId, reason: fallenDefault.unavailableReason };
        }
      }
      if (!selected && failedOver) {
        // Moving off an account out of credit: another online account first, then on-device.
        selected = capable.find((b) => b.type === "cloud_api") || capable[0];
      }
      if (!selected) {
        selected = capable[0];
      }
    }
    // The settings' model belongs to the account moved away from; the new one uses its own.
    if (failedOver) targetModel = null;

    // Picked only because the one auto would choose (AppMage Cloud, or the default
    // account) can't answer right now. A new conversation is then not bound to it, so it goes
    // back to that account as soon as it works again.
    const preferred = (!targetBackendId && !targetModel ? availableBackends.find((b) => allowed(b) && b.providerId === APPMAGE_CLOUD_PROVIDER) : null)
      || (defaultAccId ? availableBackends.find((b) => allowed(b) && b.accountId === defaultAccId) : null);
    const fallback = Boolean(failedOver) || Boolean(preferred && preferred.id !== selected.id && preferred.health !== "healthy");

    const resolved = await this._buildResolvedExecution(selected, targetModel, activity, capability);
    const out = fallback ? { ...resolved, fallback: true } : resolved;
    return failedOver ? { ...out, failedOver } : out;
  }

  async _buildResolvedExecution(backend, requestedModel, activity, capability) {
    const model = requestedModel || this._localDownloadedModel(backend, activity, capability) || this._getDefaultModel(backend.providerId, activity, capability, backend.models);

    // Deep credential resolution inside trusted adapter
    let credentials = null;
    if (backend.type === "cloud_api" && backend.accountId) {
      const accountService = await this._getAccountService();
      if (accountService) {
        credentials = await accountService.resolveCredentials(backend.accountId, { service: "ai" });
      }
    }

    return {
      backendId: backend.id,
      name: backend.name,
      type: backend.type,
      providerId: backend.providerId,
      accountId: backend.accountId,
      capability,
      activity,
      model,
      handler: backend.handler || this.localBackends.get(backend.id)?.handler || null,
      // Internal execution handles. local-ai-engine-architecture.md §9 (corrected per review):
      // "everything goes through AIInferenceManager, local is one among all the providers" --
      // the `local.handler.*` escape hatch below is reserved ONLY for local backends that are
      // NOT registered in AIInferenceManager (e.g. a CLI adapter like Claude Code/Codex, which
      // isn't chat-shaped at all and uses its own executeTurn() contract instead). Once a local
      // backend's providerId IS registered via AIInferenceManager.registerLocalProvider(), it's
      // dispatched through `this.inference.*` exactly like a cloud account -- no special-casing
      // anywhere past this point, so callers (AgentToolLoop included) never need to know local
      // exists.
      executeChat: async (messages, options = {}) => {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.chat === "function") {
            return local.handler.chat(messages, { ...options, model });
          }
          throw new Error(`Local backend '${backend.id}' does not implement chat handler.`);
        }
        return this.inference.chat(backend.providerId, model, messages, {
          ...options,
          apiKey: credentials?.apiKey || credentials?.secret,
          credentials,
        });
      },
      executeStreamChat: async function* (messages, options = {}) {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.streamChat === "function") {
            yield* local.handler.streamChat(messages, { ...options, model });
            return;
          }
          throw new Error(`Local backend '${backend.id}' does not implement streamChat handler.`);
        }
        yield* this.inference.streamChat(backend.providerId, model, messages, {
          ...options,
          apiKey: credentials?.apiKey || credentials?.secret,
          credentials,
        });
      }.bind(this),
      executeVision: async (prompt, imageInput, options = {}) => {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.analyzeImage === "function") {
            return local.handler.analyzeImage(prompt, imageInput, { ...options, model });
          }
          throw new Error(`Local backend '${backend.id}' does not implement analyzeImage handler.`);
        }
        if (typeof this.inference.analyzeImage === "function") {
          return this.inference.analyzeImage(backend.providerId, model, prompt, imageInput, {
            ...options,
            apiKey: credentials?.apiKey || credentials?.secret,
            credentials,
          });
        }
        return { text: `Vision analysis simulated for ${backend.providerId}:${model}` };
      },
      executeEmbeddings: async (text, options = {}) => {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.createEmbeddings === "function") {
            return local.handler.createEmbeddings(text, { ...options, model });
          }
          throw new Error(`Local backend '${backend.id}' does not implement createEmbeddings handler.`);
        }
        if (typeof this.inference.createEmbeddings === "function") {
          // NOTE (pre-existing, not introduced by this change): AIInferenceManager.
          // createEmbeddings(providerName, model, options) takes 3 args, but this call site
          // passes 4 (providerId, model, text, optionsObject) -- `text` lands in the `options`
          // parameter slot and the real options object is silently dropped. Affects every
          // provider via this call site, not local-specific; flagged here rather than fixed
          // silently, since fixing it means auditing every other caller of this same signature.
          return this.inference.createEmbeddings(backend.providerId, model, text, {
            ...options,
            apiKey: credentials?.apiKey || credentials?.secret,
            credentials,
          });
        }
        return { embeddings: [0.1, 0.2, 0.3], model };
      },
      executeMusic: async (options = {}) => this._executeGeneratedAudio(backend, model, credentials, "generateMusic", options),
      executeSoundEffect: async (options = {}) => this._executeGeneratedAudio(backend, model, credentials, "generateSoundEffect", options),
      executeTts: async (text, options = {}) => {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.synthesizeSpeech === "function") {
            return local.handler.synthesizeSpeech(text, { ...options, model });
          }
          throw new Error(`Local backend '${backend.id}' does not implement synthesizeSpeech.`);
        }
        return this.inference.synthesizeSpeech(backend.providerId, model, {
          text,
          ...options,
          apiKey: credentials?.apiKey || credentials?.secret,
          credentials,
        });
      },
      executeStt: async (audioBuffer, options = {}) => {
        if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
          const local = this.localBackends.get(backend.id);
          if (typeof local?.handler?.transcribeAudio === "function") {
            return local.handler.transcribeAudio(audioBuffer, { ...options, model });
          }
          throw new Error(`Local backend '${backend.id}' does not implement transcribeAudio.`);
        }
        const audioBase64 = Buffer.isBuffer(audioBuffer) ? audioBuffer.toString("base64") : String(audioBuffer || "");
        // Only pass a real Buffer as audioBuffer: callers hand base64 strings in here too, and
        // providers prefer audioBuffer over audioBase64 (Deepgram uploaded the base64 *text*
        // as audio and got "corrupt or unsupported data", found live 2026-12-02).
        return this.inference.transcribeAudio(backend.providerId, model, {
          ...options,
          audioBase64,
          ...(Buffer.isBuffer(audioBuffer) ? { audioBuffer } : {}),
          apiKey: credentials?.apiKey || credentials?.secret,
          credentials,
        });
      },
    };
  }

  /**
   * Real bug fixed here: `activity`/`capability` for realtime voice are the hyphenated
   * AI_CAPABILITIES strings ("stt-realtime", "tts-streaming"), but DEFAULT_MODELS_PER_PROVIDER's
   * keys are plain ("stt", "tts") for local-ai-engine and BOTH plain and camelCase
   * ("sttRealtime", "ttsStreaming") for deepgram -- neither provider has a literal
   * "stt-realtime"/"tts-streaming" key, so a lookup by the exact activity/capability string
   * always missed and silently fell through to `providerDefaults.chat` (the LLM chat model,
   * wrong for an STT/TTS request). Never caught before because nothing called resolveBackend()
   * for realtime voice until it was wired to fix a different bug (voice always hardcoding
   * "deepgram", ignoring which backend is actually configured/healthy) -- this one only became
   * observable once that path started actually exercising these keys.
   */
  /** Shared path for generated audio (music, sound effects): local handler or registered provider. */
  async _executeGeneratedAudio(backend, model, credentials, method, options) {
    if (backend.type === "local" && !this.inference.isRegisteredProvider(backend.providerId)) {
      const local = this.localBackends.get(backend.id);
      if (typeof local?.handler?.[method] === "function") return local.handler[method]({ ...options, model });
      throw new Error(`Local backend '${backend.id}' does not implement ${method}.`);
    }
    return this.inference[method](backend.providerId, model, {
      ...options,
      model,
      apiKey: credentials?.apiKey || credentials?.secret,
      credentials,
    });
  }

  /**
   * The on-device engine never downloads from a turn, so with no model named it uses a
   * downloaded one of the right kind (the default when that one is on disk). null: not local, or
   * nothing downloaded (the default then fails with LOCAL_MODEL_NOT_DOWNLOADED).
   */
  _localDownloadedModel(backend, activity, capability) {
    if (backend?.type !== "local" || !backend.downloaded) return null;
    const cap = String(capability || activity || "");
    const kind = /^stt/u.test(cap) ? "stt" : /^tts/u.test(cap) ? "tts" : cap === AI_CAPABILITIES.EMBEDDINGS ? "embed" : "llm";
    const onDisk = backend.downloaded[kind] || [];
    if (!onDisk.length) return null;
    const preferred = this._getDefaultModel(backend.providerId, activity, capability, backend.models);
    return onDisk.includes(preferred) ? preferred : onDisk[0];
  }

  _getDefaultModel(providerId, activity, capability, models = []) {
    const providerDefaults = DEFAULT_MODELS_PER_PROVIDER[providerId] || {};
    const strippedCapability = capability?.replace(/-realtime$/, "").replace(/-streaming$/, "");
    for (const key of [activity, capability, strippedCapability]) {
      if (key && providerDefaults[key]) return providerDefaults[key];
    }
    if (providerDefaults.chat) {
      return providerDefaults.chat;
    }
    if (Array.isArray(models) && models.length > 0) {
      return models[0];
    }
    return "default";
  }

  /**
   * System-level helper: returns boolean readiness for each capability and whether
   * ANY Assistant-capable backend is available (for full-screen gating).
   */
  async getSystemCapabilities(user = null) {
    const backends = await this.listBackends({ healthyOnly: true }, user);

    const capabilitiesMap = {
      [AI_CAPABILITIES.CHAT]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.CHAT)),
      [AI_CAPABILITIES.VISION]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.VISION)),
      [AI_CAPABILITIES.EMBEDDINGS]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.EMBEDDINGS)),
      [AI_CAPABILITIES.STT]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.STT) || b.capabilities.includes(AI_CAPABILITIES.STT_REALTIME)),
      [AI_CAPABILITIES.STT_REALTIME]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.STT_REALTIME)),
      [AI_CAPABILITIES.TTS]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.TTS) || b.capabilities.includes(AI_CAPABILITIES.TTS_STREAMING)),
      [AI_CAPABILITIES.TTS_STREAMING]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.TTS_STREAMING)),
      [AI_CAPABILITIES.VOICE_REALTIME]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.VOICE_REALTIME) || (b.capabilities.includes(AI_CAPABILITIES.STT_REALTIME) && b.capabilities.includes(AI_CAPABILITIES.TTS_STREAMING))),
      [AI_CAPABILITIES.CODING_AGENT]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.CODING_AGENT)),
      [AI_CAPABILITIES.TOOL_AGENT]: backends.some((b) => b.capabilities.includes(AI_CAPABILITIES.TOOL_AGENT) || b.capabilities.includes(AI_CAPABILITIES.CHAT)),
    };

    // Strict chat: an LLM Online Account (OpenAI / Anthropic / Gemini / …).
    // A CLI coding agent (Claude Code / Codex) does NOT satisfy this.
    const chatAvailable = capabilitiesMap[AI_CAPABILITIES.CHAT];
    const codingAgentAvailable = capabilitiesMap[AI_CAPABILITIES.CODING_AGENT];

    // The Assistant app / Avatar are usable with chat OR a coding agent (a
    // coding-only setup still gets an explicit coding thread).
    const assistantAvailable = chatAvailable || codingAgentAvailable;

    // Voice mode needs chat and realtime voice/speech capability, and cannot use a coding agent for
    // the LLM leg. Report exactly which pieces are missing.
    const voiceRealtime = capabilitiesMap[AI_CAPABILITIES.VOICE_REALTIME];
    const sttRealtime = capabilitiesMap[AI_CAPABILITIES.STT_REALTIME];
    const ttsStreaming = capabilitiesMap[AI_CAPABILITIES.TTS_STREAMING];
    const voiceModeMissing = [];
    if (!chatAvailable) voiceModeMissing.push("chat");
    if (!voiceRealtime && !sttRealtime) voiceModeMissing.push("stt-realtime");
    if (!voiceRealtime && !ttsStreaming) voiceModeMissing.push("tts-streaming");

    const capabilities = Object.keys(capabilitiesMap).filter((k) => capabilitiesMap[k]);
    const qualityWarnings = await this._computeQualityWarnings(backends, user);
    const readiness = await this.getReadiness();

    return {
      // Why the Assistant can or can't answer now, and what to do (AssistantReadiness).
      ...(readiness ? { readiness } : {}),
      assistantAvailable,
      chatAvailable,
      codingAgentAvailable,
      voiceMode: { available: voiceModeMissing.length === 0, missing: voiceModeMissing },
      capabilities,
      capabilitiesMap,
      activeBackendCount: backends.length,
      qualityWarnings,
    };
  }

  /**
   * §8: for each activity that has a capable backend, resolve which backend would actually serve
   * it (same auto/fixed resolution resolveBackend() itself uses) and flag it when that backend's
   * qualityTier is "minimal" -- applies uniformly to local and cloud backends (§8.1), not a
   * local-only nudge. `upgradePath` (§8.2's "local headroom exists" vs. "connect a cloud
   * account" distinction) needs LocalModelCatalogService's eligibility check, which this manager
   * doesn't hold a reference to -- left as an explicit follow-up rather than guessed here; UI
   * consumers get a correct minimal-tier signal today, just not yet the specific upgrade
   * suggestion text.
   */
  async _computeQualityWarnings(backends, user) {
    const warnings = [];
    for (const activity of Object.values(AI_ACTIVITIES)) {
      const capability = this._activityToCapability(activity);
      if (!backends.some((b) => b.capabilities.includes(capability) && b.health === "healthy")) continue;
      let resolved;
      try {
        resolved = await this.resolveBackend({ activity });
      } catch {
        continue;
      }
      const backend = backends.find((b) => b.id === resolved.backendId);
      if (backend?.qualityTier === "minimal") {
        // Names the actual recommended upgrade (2026-09-14, explicit product direction) rather
        // than a generic "connect a better account" -- Gemini 3.8 Flash for LLM-shaped
        // activities, Deepgram for realtime voice. This one string is the shared source for
        // BOTH surfaces that show it: the Settings quality hint and the Agent app's in-thread
        // system note (AIAgentService._maybeNotifyQualityWarning reads this same field).
        // The way up is the AppMage Account (AppMage Cloud), for chat and voice alike.
        const upgradeHint = (activity === "stt" || activity === "tts" || activity === "voice-realtime")
          ? "Sign in to your AppMage Account in Settings › Online Accounts for much higher quality realtime voice."
          : "Sign in to your AppMage Account in Settings › Online Accounts for much higher quality.";
        warnings.push({ activity, tier: "minimal", reason: `${backend.name} is a lightweight model for this activity. ${upgradeHint}` });
      }
    }
    return warnings;
  }
}
