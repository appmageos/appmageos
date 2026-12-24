import crypto from "node:crypto";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const DEFAULT_KEYWORD_PHRASES = Object.freeze({
  hey_appmage: "Hey AppMage",
  hey_app_mage: "Hey App Mage",
  appmage: "AppMage",
  app_mage: "App Make",
  hey_assistant: "Hey Assistant",
  assistant: "Assistant",
  hey_avatar: "Hey Avatar",
  avatar: "Avatar",
  hey_ava_tar: "Hey Ava Tar",
  ava_tar: "Ava Tar",
});

const DEFAULT_KEYWORD_ROUTES = Object.freeze({
  hey_appmage: "assistant",
  hey_app_mage: "assistant",
  appmage: "assistant",
  app_mage: "assistant",
  hey_assistant: "assistant",
  assistant: "assistant",
  hey_avatar: "avatar",
  avatar: "avatar",
  hey_ava_tar: "avatar",
  ava_tar: "avatar",
});

function clampNumber(value, fallback, min, max, integer = false) {
  const parsed = Number(value);
  const bounded = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
  return integer ? Math.round(bounded) : bounded;
}

function validateWakePhrases(value = DEFAULT_KEYWORD_PHRASES) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("keywordPhrases must be an object keyed by wake-word ID.");
  }
  const entries = Object.entries(value);
  if (entries.length < 1 || entries.length > 32) {
    throw new Error("Configure between 1 and 32 wake phrases.");
  }
  return Object.fromEntries(entries.map(([id, rawPhrase]) => {
    if (!/^[a-z0-9_]{1,48}$/.test(id)) {
      throw new Error(`Invalid wake-word ID '${id}': use lowercase letters, numbers, and underscores.`);
    }
    const phrase = String(rawPhrase || "").trim().replace(/\s+/g, " ");
    const words = phrase.split(" ");
    if (words.length < 1 || words.length > 6 || phrase.length > 64 || !/^[A-Za-z0-9' ]+$/.test(phrase)) {
      throw new Error(`Invalid wake phrase for ${id}: use 1-6 English words (maximum 64 characters).`);
    }
    return [id, phrase];
  }));
}

function validateKeywordRoutes(value, phrases) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("keywordRoutes must be an object keyed by wake-word ID.");
  }
  const routes = {};
  for (const id of Object.keys(phrases)) {
    const target = String(value[id] || "");
    if (target !== "assistant" && target !== "avatar") {
      throw new Error(`Invalid route for '${id}': expected 'assistant' or 'avatar'.`);
    }
    routes[id] = target;
  }
  return routes;
}

/**
 * RPC interface for querying and managing OS wake-word subsystem status,
 * settings, audio focus gating, and testing synthetic wake events.
 */
// Persist the `ai` settings namespace's wakeWord block. OSConfigurationService
// has no patchSettings() -- the old `osConfig?.patchSettings?.("ai", …).catch()`
// call evaluated to `undefined.catch(…)` and threw, so the panel toggle never
// actually persisted. Read-merge-write via the real getSettings/saveSettings.
async function persistWakeWord(osConfig, aiService, currentAi, nextWakeWord, log) {
  try {
    if (aiService?.settingsStore) {
      await aiService.settingsStore.write({ ...currentAi, wakeWord: nextWakeWord });
    }
  } catch (e) { log?.warn?.("wakeWord settingsStore write failed", { error: e?.message }); }
  try {
    const existing = (await osConfig?.getSettings?.("ai").catch(() => ({}))) || {};
    await osConfig?.saveSettings?.("ai", { ...existing, wakeWord: nextWakeWord });
  } catch (e) { log?.warn?.("wakeWord osConfig persist failed", { error: e?.message }); }
}

export default class WakeWordRpc extends BaseRpc {
  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get current state of the wake word engine, active audio focus inhibitors, and configuration.",
    schema: z.object({}).optional(),
  })
  async getState() {
    const [audioFocus, aiService, osConfig, wakeActivation] = await Promise.all([
      this.appServer.getService("AudioFocusService").catch(() => null),
      this.appServer.getService("AIAgentService").catch(() => null),
      this.appServer.getService("OSConfigurationService").catch(() => null),
      this.appServer.getService("WakeActivationService").catch(() => null),
    ]);

    const aiSettings = aiService?.settingsStore
      ? await aiService.settingsStore.read()
      : (await osConfig?.getSettings?.("ai").catch(() => ({})) || {});

    const wakeConfig = aiSettings.wakeWord || {
      enabled: false,
      audioWindowMs: 2500,
      confidenceThreshold: 0.20,
      keywordsScore: 2.8,
      cooldownMs: 750,
      inferenceStrideMs: 500,
      vadMode: 2,
      vadMinSpeechFrames: 3,
      vadHangoverFrames: 18,
      vadEnergyThreshold: 0.010,
      inputGain: 1.0,
      audioSource: "default",
      target: "assistant",
      modelId: "sherpa-kws-en-v1",
      customModelDir: null,
      keywordRoutes: DEFAULT_KEYWORD_ROUTES,
      keywordPhrases: DEFAULT_KEYWORD_PHRASES,
      debugLogging: false,
      playActivationChime: true,
      serverUrl: "http://127.0.0.1:7070",
      routes: { assistant: { enabled: true }, avatar: { enabled: true } },
    };

    return {
      success: true,
      config: wakeConfig,
      audioFocus: audioFocus?.getState?.() || null,
      generation: wakeActivation?.currentGeneration || 0,
      isAllowed: Boolean(wakeConfig.enabled && audioFocus?.isWakeWordAllowed?.()),
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get metadata and ranges for all tunable wake word parameters.",
    schema: z.object({}).optional(),
  })
  async getTunables() {
    return {
      success: true,
      tunables: [
        { key: "enabled", type: "boolean", default: false, description: "Master enable/disable switch (0 CPU / 0 MB RAM when disabled)" },
        { key: "audioWindowMs", type: "number", min: 1000, max: 4500, step: 100, default: 2500, description: "Legacy compatibility field; streaming KWS uses a bounded 333ms pre-roll" },
        { key: "confidenceThreshold", type: "number", min: 0.05, max: 1.0, step: 0.05, default: 0.20, description: "Streaming keyword beam detection threshold" },
        { key: "keywordsScore", type: "number", min: 1.0, max: 5.0, step: 0.1, default: 2.8, description: "Beam search keyword boosting score" },
        { key: "cooldownMs", type: "number", min: 100, max: 5000, step: 50, default: 750, description: "Post-activation debounce duration in milliseconds" },
        { key: "inferenceStrideMs", type: "number", min: 50, max: 1000, step: 25, default: 500, description: "Legacy compatibility field; streaming inference advances once per accepted frame" },
        { key: "vadMode", type: "number", min: 0, max: 3, step: 1, default: 2, description: "WebRTC VAD Mode: 0=Quality, 1=LowBitrate, 2=Aggressive, 3=VeryAggressive" },
        { key: "vadMinSpeechFrames", type: "number", min: 1, max: 10, step: 1, default: 3, description: "Minimum consecutive 30ms speech frames before opening gate (3 = 90ms)" },
        { key: "vadHangoverFrames", type: "number", min: 1, max: 50, step: 1, default: 18, description: "VAD speech hangover in 30ms frames to bridge word gaps (18 = 540ms)" },
        { key: "vadEnergyThreshold", type: "number", min: 0.001, max: 0.1, step: 0.001, default: 0.010, description: "RMS energy pre-filter floor to reject digital silence and fan noise (-40 dBFS)" },
        { key: "inputGain", type: "number", min: 0.1, max: 5.0, step: 0.1, default: 1.0, description: "Software digital gain pre-amplification multiplier" },
        { key: "audioSource", type: "string", default: "default", description: "Target PipeWire audio source node or 'default'" },
        { key: "target", type: "string", options: ["assistant", "avatar"], default: "assistant", description: "Fallback target activation surface" },
        { key: "modelId", type: "string", default: "sherpa-kws-en-v1", description: "Streaming English keyword-spotting model ID" },
        { key: "customModelDir", type: "string", default: null, description: "Optional compatible Sherpa KWS model directory" },
        { key: "keywordRoutes", type: "object", default: DEFAULT_KEYWORD_ROUTES, description: "Map from stable spoken trigger to target surface" },
        { key: "keywordPhrases", type: "object", default: DEFAULT_KEYWORD_PHRASES, description: "Validated configurable spoken phrases keyed by stable trigger ID" },
        { key: "debugLogging", type: "boolean", default: false, description: "Log real-time prediction scores for temporary diagnostics" },
        { key: "playActivationChime", type: "boolean", default: true, description: "Play sound effect on wake trigger" },
      ],
    };
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Toggle verbose real-time wakeword diagnostic logging.",
    schema: z.object({
      enabled: z.boolean(),
    }),
  })
  async setDebugLogging({ enabled }) {
    return this.updateConfig({ wakeWord: { debugLogging: Boolean(enabled) } });
  }

  @rpcMethod({ permission: "system-only", check: "WakeWordRpc.getState",
    description: "Toggle the master wake word listener on or off and reconcile audio focus inhibitors.",
    schema: z.object({
      enabled: z.boolean(),
    }),
  })
  async setEnabled({ enabled }) {
    const [aiService, audioFocus, osConfig] = await Promise.all([
      this.appServer.getService("AIAgentService").catch(() => null),
      this.appServer.getService("AudioFocusService").catch(() => null),
      this.appServer.getService("OSConfigurationService").catch(() => null),
    ]);

    const currentAi = aiService?.settingsStore
      ? await aiService.settingsStore.read()
      : (await osConfig?.getSettings?.("ai").catch(() => ({})) || {});

    const updatedWakeWord = {
      ...(currentAi.wakeWord || {}),
      enabled: Boolean(enabled),
      routes: currentAi.wakeWord?.routes || {
        assistant: { enabled: true },
        avatar: { enabled: false },
      },
    };

    await persistWakeWord(osConfig, aiService, currentAi, updatedWakeWord, this.log);

    if (enabled) {
      audioFocus?.removeInhibitor?.("configured-disabled");
    } else {
      audioFocus?.addInhibitor?.("configured-disabled");
    }

    const wakeActivation = await this.appServer.getService("WakeActivationService").catch(() => null);
    await wakeActivation?.notifyShellConfig?.();

    this.appServer?.io?.emit?.("SETTINGS_CHANGED", { name: "ai", settings: { ...currentAi, wakeWord: updatedWakeWord } });
    this.appServer?.io?.emit?.("wake-word:state-changed", { enabled: Boolean(enabled), wakeWord: updatedWakeWord });

    return { success: true, enabled: Boolean(enabled), wakeWord: updatedWakeWord };
  }

  @rpcMethod({ destinations: { wakeWord: "fetch" }, permission: "system-only",
    description: "Update wake word engine configuration parameters.",
    schema: z.object({
      wakeWord: z.record(z.any()),
    }),
  })
  async updateConfig({ wakeWord }) {
    const [aiService, audioFocus, osConfig] = await Promise.all([
      this.appServer.getService("AIAgentService").catch(() => null),
      this.appServer.getService("AudioFocusService").catch(() => null),
      this.appServer.getService("OSConfigurationService").catch(() => null),
    ]);

    const currentAi = aiService?.settingsStore
      ? await aiService.settingsStore.read()
      : (await osConfig?.getSettings?.("ai").catch(() => ({})) || {});

    const currentWakeWord = currentAi.wakeWord || {};
    const keywordPhrases = validateWakePhrases(
      Object.hasOwn(wakeWord, "keywordPhrases") ? wakeWord.keywordPhrases : (currentWakeWord.keywordPhrases || DEFAULT_KEYWORD_PHRASES)
    );
    const keywordRoutes = validateKeywordRoutes(
      Object.hasOwn(wakeWord, "keywordRoutes") ? wakeWord.keywordRoutes : (currentWakeWord.keywordRoutes || DEFAULT_KEYWORD_ROUTES),
      keywordPhrases
    );
    const mergedWakeWord = {
      ...currentWakeWord,
      ...wakeWord,
      routes: {
        ...(currentAi.wakeWord?.routes || {}),
        ...(wakeWord?.routes || {}),
      },
      modelId: "sherpa-kws-en-v1",
      customModelDir: null,
      confidenceThreshold: clampNumber(wakeWord.confidenceThreshold, currentWakeWord.confidenceThreshold ?? 0.20, 0.05, 0.95),
      keywordsScore: clampNumber(wakeWord.keywordsScore, currentWakeWord.keywordsScore ?? 2.8, 1.0, 5.0),
      cooldownMs: clampNumber(wakeWord.cooldownMs, currentWakeWord.cooldownMs ?? 750, 100, 5000, true),
      vadMode: clampNumber(wakeWord.vadMode, currentWakeWord.vadMode ?? 2, 0, 3, true),
      vadMinSpeechFrames: clampNumber(wakeWord.vadMinSpeechFrames, currentWakeWord.vadMinSpeechFrames ?? 3, 1, 10, true),
      vadHangoverFrames: clampNumber(wakeWord.vadHangoverFrames, currentWakeWord.vadHangoverFrames ?? 18, 1, 50, true),
      vadEnergyThreshold: clampNumber(wakeWord.vadEnergyThreshold, currentWakeWord.vadEnergyThreshold ?? 0.010, 0.001, 0.1),
      inputGain: clampNumber(wakeWord.inputGain, currentWakeWord.inputGain ?? 1, 0.1, 5),
      audioSource: String(wakeWord.audioSource ?? currentWakeWord.audioSource ?? "default").slice(0, 256),
      keywordRoutes,
      keywordPhrases,
      debugLogging: Boolean(wakeWord.debugLogging ?? currentWakeWord.debugLogging ?? false),
    };

    await persistWakeWord(osConfig, aiService, currentAi, mergedWakeWord, this.log);

    if (mergedWakeWord.enabled) {
      audioFocus?.removeInhibitor?.("configured-disabled");
    } else {
      audioFocus?.addInhibitor?.("configured-disabled");
    }

    const wakeActivation = await this.appServer.getService("WakeActivationService").catch(() => null);
    wakeActivation?.notifyShellConfig?.();
    return { success: true, wakeWord: mergedWakeWord };
  }

  @rpcMethod({ paths: { target: "none" }, permission: "system-only",
    description: "Inject a synthetic wake word event for developer testing and automated integration verification.",
    schema: z.object({
      target: z.string().optional(),
      modelId: z.string().optional(),
      confidence: z.number().optional(),
    }).optional(),
  })
  async simulateWakeDetection({ target = "assistant", modelId = "hey_appmage", confidence = 0.95 } = {}) {
    const wakeActivation = await this.appServer.getService("WakeActivationService");
    const activationId = `sim-wake-${crypto.randomUUID()}`;

    const result = await wakeActivation?.handleWakeDetected?.({
      target,
      modelId,
      confidence,
      activationId,
      generation: wakeActivation?.currentGeneration ?? 0,
    });

    return {
      success: result?.success ?? false,
      result,
      activationId,
    };
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Increment the wake generation counter to invalidate inflight activations across user switch or audio focus changes.",
    schema: z.object({}).optional(),
  })
  async invalidateGeneration() {
    const wakeActivation = await this.appServer.getService("WakeActivationService");
    const newGen = wakeActivation?.invalidateGeneration?.() ?? 0;
    return { success: true, generation: newGen };
  }
}
