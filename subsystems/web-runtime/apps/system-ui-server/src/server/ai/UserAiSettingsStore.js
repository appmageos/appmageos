// subsystems/web-runtime/apps/system-ui-server/src/server/ai/UserAiSettingsStore.js
// Per-user and device-scoped AI settings persistence for AppMageOS.

import { normalizeNotifySettings } from "./notify/NotificationRouter.js";
import path from "node:path";
import { BaseClass, Scope } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AI_ACTIVITIES } from "./AICapabilities.js";
import { AI_DEVICE_POLICY_DIR, writeAiDevicePolicy } from "./AiDevicePolicy.js";

const DEVICE_SETTINGS_DIR = AI_DEVICE_POLICY_DIR;
const DEVICE_SETTINGS_FILE = path.join(DEVICE_SETTINGS_DIR, "settings.json");

export const DEFAULT_AI_SETTINGS = {
  // The per-turn trace (AgentTurnTrace): "auto" records only on development images.
  turnTrace: "auto",
  // On by default (local-ai-engine-architecture.md §9/§10): the whole point of registering a
  // local backend via AIBackendManager.registerLocalBackend() is that the Assistant no longer
  // depends on a user manually connecting a cloud AI account first. AIAgentService.converse()'s
  // ensureRunner() path (§10.2) already handles "model not downloaded yet" transparently
  // (download-then-serve, not an error), so there's no failure mode this default trades into --
  // a machine with zero backends at all simply surfaces "no available AI backend" same as before,
  // it just isn't gated on the extra manual step first. Previously false, with the rationale "the
  // user turns the Assistant on in Settings -> AI once they've connected an AI account" -- that
  // rationale no longer holds now that local is a first-class, no-setup-needed backend.
  enabled: true,
  name: "Assistant",
  localSpeechEnabled: false,
  localSpeechVoice: "zoey",
  systemPrompt: "You are the AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine.",
  avatar: {
    // On by default -- the mascot is a cosmetic/idle-presence feature, not
    // gated on having an AI account configured (see AgentAvatarLayer.init(),
    // which only ever checks this flag, never the top-level assistant
    // `enabled` above), so there's no reason it should start hidden.
    enabled: true,
    modelId: "appmage-spark-v2",
    sizeId: "medium",
    themeId: "cyan-neon",
    patternId: "pulse-circuit",
    wanderEnabled: false,
    soundEnabled: true,
    bubbleEnabled: false, // off by default; the voice card shows the spoken reply
    // The Assistant acts out its turn through the avatar (on by default: demos look alive).
    assistantAnimates: true,
  },
  routing: {
    [AI_ACTIVITIES.CHAT]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.VISION]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.EMBEDDINGS]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.AVATAR]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.STT]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.TTS]: { mode: "auto", backendId: null, model: null, voice: null },
    [AI_ACTIVITIES.VOICE_REALTIME]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.CODING_AGENT]: { mode: "auto", backendId: null, model: null },
    [AI_ACTIVITIES.TOOL_AGENT]: { mode: "auto", backendId: null, model: null },
  },
  // Put the OS operations (commands, RPCs, app controls, guide sections) that fit
  // each message in front of the model, found on-device (keyword + local embeddings).
  contextRetrieval: true,
  // The Assistant recalls earlier conversations (on-device index; a profile or
  // a single conversation can turn it off).
  crossConversationMemory: true,
  // The Assistant may arrange its own window and the apps it works in.
  arrangeWindows: true,
  // The fast model auto mode's reviewer uses ({ provider, model }); null = the
  // thread's own model.
  autoReviewer: null,
  // The model background agents (agent spawn) run on ({ provider, model,
  // thinkingLevel }); null = the conversation's own model.
  backgroundModel: { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" },
  // The AI review of what the Assistant builds, before it is deployed (on the
  // background model). false = deploy runs the run check and the person's approval only.
  creationReview: true,
  // Where the Assistant's approvals, questions, results and messages reach you
  // (NotificationRouter.js): channels per kind in order, escalation delays, urgent break-through,
  // and "not while I'm looking at that conversation".
  notify: normalizeNotifySettings(),
  // Web_search / web_fetch. searxngUrl "" = the AppMage-hosted instance, through
  // OSPortal (OSSupernet.getPortalUrl()); a URL = the user's own SearXNG.
  webTools: { enabled: true, searxngUrl: "" },
  // Run_privileged. false = your password covers commands for 5 minutes (like
  // sudo's timestamp); true = it asks for the password for every command.
  privileged: { askEveryTime: false },
  // Design §20.11: a conversation is compacted at
  // min(maxTokens, contextWindow - reservePercent% of it).
  compaction: { maxTokens: 200000, reservePercent: 25 },
  // How the Assistant addresses the person (2026-12-09: it said the person's real first name aloud
  // on camera). name: the account name, as before; nickname: only the nickname; none: no name.
  addressAs: { mode: "name", nickname: "" },
  // §8.3's explicit "Don't show again" per activity -- persisted here (not derived, safe from
  // DERIVED_READ_ONLY_KEYS below) so a user who's made an informed choice to stay on a
  // lightweight model doesn't keep seeing the quality-tier nudge in every new thread.
  qualityWarningsDismissed: {},
  wakeWord: {
    enabled: false,
    audioWindowMs: 2500,
    confidenceThreshold: 0.30,
    inferenceStrideMs: 500,
    cooldownMs: 750,
    vadMode: 1,
    vadMinSpeechFrames: 4,
    vadHangoverFrames: 6,
    vadEnergyThreshold: 0.010,
    inputGain: 1.0,
    audioSource: "default",
    target: "assistant",
    modelId: "sherpa-kws-en-v1",
    customModelDir: null,
    keywordRoutes: {
      "hey_appmage": "assistant",
      "hey_assistant": "assistant",
      "hey_avatar": "avatar",
    },
    keywordPhrases: {
      "hey_appmage": "Hey AppMage",
      "hey_assistant": "Hey Assistant",
      "hey_avatar": "Hey Avatar",
    },
    debugLogging: false,
    playActivationChime: true,
    serverUrl: "http://127.0.0.1:7070",
    routes: {
      assistant: { enabled: true },
      avatar: { enabled: false },
    },
  },
};

/**
 * The settings that decide what the Assistant may do without asking, and when a new value of one makes that more.
 * Such a change is the person's own: it comes from a window, never from a program (pageOnly). Every setting is here or
 * in SETTINGS_BESIDE_THE_RULES; one that is in neither counts as loosening, and a test fails for it.
 */
export const SETTINGS_THAT_LOOSEN = Object.freeze({
  autoReviewer: () => true, // who answers for the person in auto mode
  creationReview: (value) => value !== true,
  privileged: (value) => value?.askEveryTime !== true, // the password for every command
});
/** What the Assistant is, knows and shows; none of it answers a question for the person. `provider` and `model` are the
 * model of every conversation, and auto mode's reviewer when none is chosen: `os-cfg accounts provision` sets them. */
export const SETTINGS_BESIDE_THE_RULES = Object.freeze(["enabled", "localSpeechEnabled", "localSpeechVoice", "name", "provider", "model", "systemPrompt", "avatar", "routing", "contextRetrieval",
  "crossConversationMemory", "arrangeWindows", "backgroundModel", "notify", "webTools", "compaction", "addressAs", "qualityWarningsDismissed", "wakeWord", "turnTrace",
  // Kept without a default: which model speaks, listens, draws and looks things up, as Settings saves them beside `routing`.
  "avatarProvider", "avatarModel", "voiceModeEnabled", "sttRealtimeProvider", "sttRealtimeModel", "ttsStreamingProvider", "ttsStreamingModel", "ttsStreamingVoice",
  "standardVoiceEnabled", "sttProvider", "sttModel", "ttsProvider", "ttsModel", "ttsVoice", "embeddingsEnabled", "embeddingsProvider", "embeddingsModel",
  "imageGenEnabled", "imageGenProvider", "imageGenModel", "videoGenEnabled", "videoGenProvider", "videoGenModel"]);

export const loosensTheRules = (settings) => Object.entries(settings || {}).some(([name, value]) => (Object.hasOwn(SETTINGS_THAT_LOOSEN, name)
  ? SETTINGS_THAT_LOOSEN[name](value) : !SETTINGS_BESIDE_THE_RULES.includes(name) && !DERIVED_READ_ONLY_KEYS.includes(name))); // a derived one is never stored

// Real bug this fixes, caught live on a test laptop (2026-09-13): AIAgentService.
// getAgentConfig() returns `{...raw, systemCapabilities, capabilitiesMap, assistantAvailable,
// chatAvailable, codingAgentAvailable, voiceMode, sttAvailable, sttRealtimeAvailable,
// ttsAvailable, ttsStreamingAvailable, activeBackendCount}` -- a computed READ-time snapshot,
// never meant to be persisted. But nothing stopped a caller from round-tripping that whole
// object back through saveAgentSettings()/write(), and write() merged it in verbatim. Once that
// happened once, the stale snapshot got baked into settings.json permanently: every future
// write's `{...current, ...settings}` merge carried the old computed fields forward untouched
// (since a normal settings update like `{enabled: true}` never mentions them to override), so a
// machine's capabilitiesMap/voiceMode/etc. could stay frozen at whatever they were the one time
// this happened, invisible until something (like `enabled`) got stuck on a stale `false` and a
// user's Assistant silently refused to turn on. Stripped here so `write()` can never persist them
// again, regardless of what a caller passes in.
const DERIVED_READ_ONLY_KEYS = [
  "systemCapabilities", "capabilitiesMap", "assistantAvailable", "chatAvailable",
  "codingAgentAvailable", "voiceMode", "sttAvailable", "sttRealtimeAvailable",
  "ttsAvailable", "ttsStreamingAvailable", "activeBackendCount",
  // Added alongside §8.3's quality-tier warning feature (2026-09-14) -- same read-time-computed
  // shape as everything else in this list, so it gets the same protection from day one instead
  // of needing its own live-caught incident first.
  "qualityWarnings",
  // AssistantReadiness, computed per read.
  "readiness",
];

function stripDerivedFields(settings) {
  const clean = { ...settings };
  for (const key of DERIVED_READ_ONLY_KEYS) delete clean[key];
  return clean;
}

export const ADDRESS_MODES = Object.freeze(["name", "nickname", "none"]);
/** { mode, nickname } from anything stored or sent: a nickname mode with no nickname is "none". */
export function normalizeAddressAs(input = {}) {
  const nickname = String(input?.nickname || "").replace(/\s+/gu, " ").trim().slice(0, 40);
  const mode = ADDRESS_MODES.includes(input?.mode) ? input.mode : "name";
  return { mode: mode === "nickname" && !nickname ? "none" : mode, nickname };
}

export const COMPACTION_LIMITS = Object.freeze({ minTokens: 8000, maxTokens: 2000000, minReservePercent: 5, maxReservePercent: 60 });

/** Compaction settings within sane bounds (design §20.11). */
export function normalizeCompaction(input = {}) {
  const clamp = (value, low, high, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback;
  };
  return {
    maxTokens: clamp(input.maxTokens, COMPACTION_LIMITS.minTokens, COMPACTION_LIMITS.maxTokens, 200000),
    reservePercent: clamp(input.reservePercent, COMPACTION_LIMITS.minReservePercent, COMPACTION_LIMITS.maxReservePercent, 25),
  };
}

/** Where a conversation is compacted: min(maxTokens, window - reserve); 24k when the model's
 * window is unknown. */
export function compactionBudget(contextWindow, compaction = {}) {
  const { maxTokens, reservePercent } = normalizeCompaction(compaction);
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 24000;
  return Math.max(1000, Math.min(maxTokens, Math.floor(contextWindow * (1 - reservePercent / 100))));
}

export class UserAiSettingsStore extends BaseClass {
  constructor(appServer, osConfig, identityService, elevationService) {
    super(appServer);
    this.osConfig = osConfig;
    this.identity = identityService;
    this.elevation = elevationService;
    this.deviceSettingsFile = DEVICE_SETTINGS_FILE;
  }

  _getUserSettingsFile(user) {
    const configDir = this.osConfig?.getCurrentUserConfigDir?.(user) || path.join(process.env.HOME || "/root", ".config/appmage");
    return path.join(configDir, "ai", "settings.json");
  }

  async readDeviceDefaults() {
    // stripDerivedFields here self-heals any file already contaminated by the bug fixed in
    // write() (see DERIVED_READ_ONLY_KEYS's comment) -- old bad writes stop leaking into fresh
    // reads immediately, without needing every affected machine's settings.json hand-edited.
    const raw = stripDerivedFields(await this.readJson(this.deviceSettingsFile, {}, { quarantineCorrupt: true }));
    return { ...DEFAULT_AI_SETTINGS, ...raw };
  }

  async read(user = null) {
    const activeUser = user || this.identity?.getCurrentUser?.({ allowFallback: true }) || null;
    const deviceDefaults = await this.readDeviceDefaults();

    if (!activeUser) {
      return deviceDefaults;
    }

    const userFile = this._getUserSettingsFile(activeUser);
    const userRaw = stripDerivedFields(await this.readJson(userFile, {}, { quarantineCorrupt: true }));

    return {
      ...deviceDefaults,
      ...userRaw,
      avatar: {
        ...deviceDefaults.avatar,
        ...(userRaw.avatar || {}),
      },
      routing: {
        ...deviceDefaults.routing,
        ...(userRaw.routing || {}),
      },
      wakeWord: normalizeWakeWord({
        ...deviceDefaults.wakeWord,
        ...(userRaw.wakeWord || {}),
        routes: {
          ...(deviceDefaults.wakeWord?.routes || {}),
          ...(userRaw.wakeWord?.routes || {}),
        },
      }),
    };
  }

  async write(rawSettings, options = {}) {
    const settings = stripDerivedFields(rawSettings);
    const scope = options.scope === Scope.DEVICE ? Scope.DEVICE : Scope.USER;
    const callerUser = options.user || this.identity?.requireCurrentUser?.() || null;

    if (scope === Scope.DEVICE) {
      if (this.elevation && !this.elevation.canAttemptElevation(callerUser)) {
        throw new Error("Authorization failed: Modifying device-level AI defaults requires administrator privileges.");
      }

      const current = await this.readDeviceDefaults();
      const merged = {
        ...current,
        ...settings,
        avatar: { ...current.avatar, ...(settings.avatar || {}) },
        routing: { ...current.routing, ...(settings.routing || {}) },
        wakeWord: {
          ...current.wakeWord,
          ...(settings.wakeWord || {}),
          routes: {
            ...(current.wakeWord?.routes || {}),
            ...(settings.wakeWord?.routes || {}),
          },
        },
      };

      // Root-owned device policy (AiDevicePolicy.js); a test's own file is written directly.
      if (this.deviceSettingsFile === DEVICE_SETTINGS_FILE) await writeAiDevicePolicy(this.appServer, "settings", merged);
      else await this.writeJson(this.deviceSettingsFile, merged, { mode: 0o644 });
      return merged;
    }

    // User-scoped write
    const current = await this.read(callerUser);
    const merged = {
      ...current,
      ...settings,
      avatar: { ...current.avatar, ...(settings.avatar || {}) },
      routing: { ...current.routing, ...(settings.routing || {}) },
      qualityWarningsDismissed: { ...current.qualityWarningsDismissed, ...(settings.qualityWarningsDismissed || {}) },
      webTools: { ...(current.webTools || {}), ...(settings.webTools || {}) },
      privileged: { ...(current.privileged || {}), ...(settings.privileged || {}) },
      compaction: normalizeCompaction({ ...(current.compaction || {}), ...(settings.compaction || {}) }),
      notify: normalizeNotifySettings({
        ...(current.notify || {}), ...(settings.notify || {}),
        channels: { ...(current.notify?.channels || {}), ...(settings.notify?.channels || {}) },
        escalateAfterSec: { ...(current.notify?.escalateAfterSec || {}), ...(settings.notify?.escalateAfterSec || {}) },
      }),
      wakeWord: {
        ...current.wakeWord,
        ...(settings.wakeWord || {}),
        routes: {
          ...(current.wakeWord?.routes || {}),
          ...(settings.wakeWord?.routes || {}),
        },
      },
    };

    const userFile = this._getUserSettingsFile(callerUser);
    await this.writeJson(userFile, merged, { mode: 0o600 });
    return merged;
  }

  /** §8.3's explicit "Don't show again" per activity. */
  async dismissQualityWarning(activity, user = null) {
    const current = await this.read(user);
    return this.write({ qualityWarningsDismissed: { ...current.qualityWarningsDismissed, [activity]: true } }, { user });
  }
}

function normalizeWakeWord(wakeWord) {
  const phrases = wakeWord.keywordPhrases && typeof wakeWord.keywordPhrases === "object"
    ? Object.fromEntries(Object.entries(wakeWord.keywordPhrases).slice(0, 8))
    : DEFAULT_AI_SETTINGS.wakeWord.keywordPhrases;
  const routes = Object.fromEntries(Object.keys(phrases).map(id => [
    id,
    wakeWord.keywordRoutes?.[id] === "avatar" ? "avatar" : "assistant",
  ]));
  const clamp = (value, fallback, min, max, integer = false) => {
    const parsed = Number(value);
    const bounded = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
    return integer ? Math.round(bounded) : bounded;
  };
  return {
    ...wakeWord,
    modelId: "sherpa-kws-en-v1",
    customModelDir: null,
    confidenceThreshold: clamp(wakeWord.confidenceThreshold, 0.30, 0.05, 0.95),
    cooldownMs: clamp(wakeWord.cooldownMs, 750, 100, 5000, true),
    vadMode: (wakeWord.vadMode === 3 && (wakeWord.vadEnergyThreshold === 0.03 || wakeWord.vadEnergyThreshold === undefined))
      ? 1
      : clamp(wakeWord.vadMode, 1, 0, 3, true),
    vadMinSpeechFrames: clamp(wakeWord.vadMinSpeechFrames, 4, 1, 10, true),
    vadHangoverFrames: clamp(wakeWord.vadHangoverFrames, 6, 1, 50, true),
    vadEnergyThreshold: (wakeWord.vadEnergyThreshold === 0.03)
      ? 0.010
      : clamp(wakeWord.vadEnergyThreshold, 0.010, 0.001, 0.1),
    inputGain: clamp(wakeWord.inputGain, 1, 0.1, 5),
    debugLogging: Boolean(wakeWord.debugLogging),
    keywordRoutes: routes,
    keywordPhrases: phrases,
  };
}
