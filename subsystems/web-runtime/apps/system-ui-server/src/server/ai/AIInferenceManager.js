// AppMageOS port of AppBuilder framework/server/core/AIInferenceManager.js
// Full method surface including startLiveTranscription (WebSocket STT) and streamSpeech (WebSocket TTS).

import { OpenAIProvider } from "./providers/OpenAIProvider.js";
import { AnthropicProvider } from "./providers/AnthropicProvider.js";
import { DeepSeekProvider } from "./providers/DeepSeekProvider.js";
import { GeminiProvider } from "./providers/GeminiProvider.js";
import { DeepgramProvider } from "./providers/DeepgramProvider.js";
import { ElevenLabsProvider } from "./providers/ElevenLabsProvider.js";
import { Logger, serverSecret } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CallPacer, estimateTokens } from "./CallPacer.js";
import MODELS_CONFIG from "./models.config.js";

/** The per-minute limits for "provider:model" (model entry first, then the provider's). */
export function rateLimitsFor(key, table = MODELS_CONFIG.rateLimits || {}) {
  const provider = String(key || "").split(":")[0];
  return table[key] || table[provider] || null;
}

const PROVIDER_CLASSES = {
  openai: OpenAIProvider,
  anthropic: AnthropicProvider,
  deepseek: DeepSeekProvider,
  gemini: GeminiProvider,
  deepgram: DeepgramProvider,
  elevenlabs: ElevenLabsProvider,
};

export class AIInferenceManager {
  constructor(appServer) {
    this.appServer = appServer;
    this.log = Logger.getLogger("ai-core", "AIInferenceManager");
    this.providerInstances = new Map(); // "provider:model" -> provider instance
    // Paces chat calls under each account's per-minute limits instead of firing into 429s.
    this.pacer = new CallPacer({ limitsFor: (key) => rateLimitsFor(key) });
    // local-ai-engine-architecture.md §9: "everything goes through AIInferenceManager, the
    // local provider is one among all the providers" -- no special-casing anywhere else
    // (AgentToolLoop, AIBackendManager) that has to know local exists. Providers registered
    // here need no API key (see _getProvider()) and may carry extra construction-time
    // settings (e.g. a LocalAiOrchestrator instance) merged into providerSettings.
    this.localProviders = new Map(); // providerId -> { ProviderClass, extraProviderSettings }
  }

  static supportedProviders() {
    return Object.keys(PROVIDER_CLASSES);
  }

  /** Registers a provider that needs no cloud API key/account (local-ai-engine-architecture.md
   * §9) -- from this point on, `providerId` is usable everywhere a cloud provider name is,
   * with zero special-casing in any caller. `extraProviderSettings` is merged into the
   * `providerSettings` passed to the provider's own `initialize()`, e.g. an orchestrator
   * instance the provider needs but that doesn't belong in the generic AIInferenceManager
   * constructor signature. */
  registerLocalProvider(providerId, ProviderClass, extraProviderSettings = {}) {
    this.localProviders.set(providerId, { ProviderClass, extraProviderSettings });
  }

  isRegisteredProvider(providerId) {
    return Boolean(PROVIDER_CLASSES[providerId]) || this.localProviders.has(providerId);
  }

  async _getApiKey(providerName) {
    const envKeyMap = {
      deepgram: serverSecret("DEEPGRAM_API_KEY"),
      openai: serverSecret("OPENAI_API_KEY"),
      gemini: serverSecret("GEMINI_API_KEY"),
      deepseek: serverSecret("DEEPSEEK_API_KEY"),
      anthropic: serverSecret("ANTHROPIC_API_KEY"),
    };
    if (envKeyMap[providerName]) return envKeyMap[providerName];

    // Post-refactor source of truth: an AI Online Account for this provider.
    // (The pre-refactor "ai-provider-key" keyring items are still read below as
    //  a legacy fallback so old installs keep working until migrated.)
    try {
      const accounts = await this.appServer.getService("UserAccountService");
      const list = accounts?.listAccounts?.() || [];
      const match = list.find(a =>
        (a.providerId === providerName || a.provider === providerName)
        && a.paused !== true
        && (a.services?.ai?.enabled ?? a.services?.ai ?? true) !== false
      );
      if (match) {
        const creds = await accounts.getCredentials(match.id);
        const key = creds?.apiKey || creds?.secret || creds?.key || creds?.token || creds?.accessToken;
        if (key) return key;
      }
    } catch { /* fall through to legacy */ }

    try {
      const keyring = await this.appServer.getService("KeyringService");
      if (!keyring) return null;
      const databases = await keyring.getDatabases();
      const defaultDb = databases?.find(d => d.isDefault);
      if (!defaultDb) return null;
      const { success, items } = await keyring.getSecrets({ path: defaultDb.path });
      if (!success || !items) return null;
      const item = items.find(i => i.attributes?.type === "ai-provider-key" && i.attributes?.provider === providerName);
      return item?.secret || null;
    } catch {
      return null;
    }
  }

  async _getProvider(providerName, model, modelSettings = {}, providerSettings = {}) {
    const local = this.localProviders.get(providerName);
    const ProviderClass = local?.ProviderClass || PROVIDER_CLASSES[providerName];
    if (!ProviderClass) {
      throw new Error(`Unsupported AI provider '${providerName}'. Supported: ${[...Object.keys(PROVIDER_CLASSES), ...this.localProviders.keys()].join(", ")}`);
    }
    // Local providers (local-ai-engine-architecture.md §9) need no cloud API key/account --
    // that's the whole point of registering one.
    let apiKey = null;
    if (!local) {
      apiKey = await this._getApiKey(providerName);
      if (!apiKey) {
        throw new Error(`No account for AI provider '${providerName}'. Add one in Settings → Online Accounts.`);
      }
    }
    const mergedProviderSettings = local ? { ...providerSettings, ...local.extraProviderSettings } : providerSettings;
    const cacheKey = `${providerName}:${model}`;
    let instance = this.providerInstances.get(cacheKey);
    if (!instance) {
      instance = new ProviderClass(this.appServer, this);
      this.providerInstances.set(cacheKey, instance);
    }
    await instance.initialize({ apiKey, model, modelSettings, providerSettings: mergedProviderSettings });
    instance.pacerKey = cacheKey; // a per-minute 429 holds this model's queued calls (CallPacer)
    return instance;
  }

  async verifyProviderKey(providerName, apiKey, model) {
    const ProviderClass = PROVIDER_CLASSES[providerName];
    if (!ProviderClass) throw new Error(`Unsupported AI provider '${providerName}'.`);
    const instance = new ProviderClass(this.appServer, this);
    await instance.initialize({ apiKey, model: model || "test", modelSettings: {}, providerSettings: {} });
    if (typeof instance.verifyKey !== "function") {
      throw new Error(`${providerName} provider does not support key verification.`);
    }
    await instance.verifyKey();
    return true;
  }

  // --- Public AI Surface ---

  async chat(providerName, model, messages, options = {}) {
    const provider = await this._getProvider(providerName, model, options.modelSettings, options.providerSettings);
    const { entry } = await this.pacer.acquire(`${providerName}:${model}`, { tokens: estimateTokens(messages), signal: options.signal });
    const result = await provider.chat(messages, options);
    this.pacer.record(entry, Number(result?.usage?.prompt_tokens));
    return result;
  }

  async* streamChat(providerName, model, messages, options = {}) {
    const provider = await this._getProvider(providerName, model, options.modelSettings, options.providerSettings);
    const { entry } = await this.pacer.acquire(`${providerName}:${model}`, { tokens: estimateTokens(messages), signal: options.signal });
    for await (const event of provider.streamChat(messages, options)) {
      if (event?.usage) this.pacer.record(entry, Number(event.usage.prompt_tokens));
      yield event;
    }
  }

  /**
   * Provider resolution here used to hardcode `options.provider || "deepgram"` regardless of
   * `modelIdentifier` -- meaning no non-Deepgram provider (including a registered local one)
   * could ever be reached through this method, even by passing `options.provider` explicitly,
   * since the fallback branch always won. Fixed per local-ai-engine-architecture.md §9: infer
   * from `modelIdentifier` against every *registered* provider (cloud or local) instead of
   * special-casing Deepgram's own naming convention, so a caller can route to any provider the
   * same way `chat()`/`streamChat()` already do.
   */
  _inferProviderName(modelIdentifier, options) {
    if (options.provider) return options.provider;
    if (modelIdentifier?.startsWith("nova") || modelIdentifier?.startsWith("aura")) return "deepgram";
    const local = [...this.localProviders.keys()].find((id) => {
      const catalogService = this.localProviders.get(id).extraProviderSettings?.catalogService;
      return Boolean(catalogService?.getEntry?.(modelIdentifier));
    });
    return local || "deepgram";
  }

  async startLiveTranscription(modelIdentifier, options = {}) {
    const providerName = this._inferProviderName(modelIdentifier, options);
    const provider = await this._getProvider(providerName, modelIdentifier, options.modelSettings, options.providerSettings);
    if (typeof provider.startLiveTranscription !== "function") {
      throw new Error(`Provider '${providerName}' does not support startLiveTranscription.`);
    }
    return provider.startLiveTranscription(options);
  }

  async* streamSpeech(modelIdentifier, textStreamIterator, options = {}) {
    const providerName = this._inferProviderName(modelIdentifier, options);
    const provider = await this._getProvider(providerName, modelIdentifier, options.modelSettings, options.providerSettings);
    if (typeof provider.streamSpeech !== "function") {
      throw new Error(`Provider '${providerName}' does not support streamSpeech.`);
    }
    yield* provider.streamSpeech(textStreamIterator, options);
  }

  async generateImage(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.generateImage(options);
  }

  async synthesizeSpeech(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.synthesizeSpeech(options);
  }

  async generateMusic(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.generateMusic(options);
  }

  async generateSoundEffect(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.generateSoundEffect(options);
  }

  async transcribeAudio(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.transcribeAudio(options);
  }

  async generateVideo(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.generateVideo(options);
  }

  async createEmbeddings(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.createEmbeddings(options);
  }

  async moderateContent(providerName, model, options = {}) {
    const provider = await this._getProvider(providerName, model);
    return provider.moderateContent(options);
  }
}
