import { describe, expect, test } from "bun:test";
import { DEFAULT_AI_SETTINGS } from "../src/server/ai/UserAiSettingsStore.js";
import AudioFocusService, { FocusType } from "../src/server/services/AudioFocusService.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import WakeWordRpc from "../src/server/rpc/WakeWordRpc.js";
import { screenLock } from "./helpers/screen-lock.js";

function createMockRpcEnvironment(initialSettings = {}) {
  let storedSettings = {
    ...DEFAULT_AI_SETTINGS,
    ...initialSettings,
  };

  const audioFocus = new AudioFocusService({});
  if (!storedSettings.wakeWord?.enabled) {
    audioFocus.addInhibitor("configured-disabled");
  }

  const osConfig = {
    getSettings: async (name) => {
      if (name === "ai") return storedSettings;
      return {};
    },
    patchSettings: async (name, patch) => {
      if (name === "ai") {
        storedSettings = {
          ...storedSettings,
          ...patch,
          wakeWord: {
            ...(storedSettings.wakeWord || {}),
            ...(patch.wakeWord || {}),
          },
        };
      }
      return storedSettings;
    },
  };

  let launchedApp = null;
  const appRegistry = {
    launchApp: async (id, opts) => {
      launchedApp = { id, opts };
      return { success: true };
    },
  };

  const aiAgentService = {
    settingsStore: {
      read: async () => storedSettings,
      write: async (patch) => {
        storedSettings = {
          ...storedSettings,
          ...patch,
          wakeWord: {
            ...(storedSettings.wakeWord || {}),
            ...(patch.wakeWord || {}),
            routes: {
              ...(storedSettings.wakeWord?.routes || {}),
              ...(patch.wakeWord?.routes || {}),
            },
          },
        };
        return storedSettings;
      },
    },
  };

  const services = new Map();
  services.set("AudioFocusService", audioFocus);
  services.set("OSConfigurationService", osConfig);
  services.set("DesktopAppRegistryService", appRegistry);
  services.set("AIAgentService", aiAgentService);

  const wakeActivation = new WakeActivationService({
    getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null),
    io: { emit: () => {} },
  });
  services.set("WakeActivationService", wakeActivation);

  const appServer = {
    getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null),
    io: { emit: () => {} },
  };

  const rpc = new WakeWordRpc({}, appServer);

  return { rpc, audioFocus, osConfig, wakeActivation, getLaunchedApp: () => launchedApp };
}

describe("WakeWordRpc and Settings Integration", () => {
  test("DEFAULT_AI_SETTINGS includes all 17 valid wakeWord parameters", () => {
    const ww = DEFAULT_AI_SETTINGS.wakeWord;
    expect(ww).toBeDefined();
    expect(ww.enabled).toBe(false); // opt-in since b24b4e2e: an always-on microphone model costs idle CPU
    expect(ww.audioWindowMs).toBe(2500);
    expect(ww.confidenceThreshold).toBe(0.30);
    expect(ww.cooldownMs).toBe(750);
    expect(ww.inferenceStrideMs).toBe(500);
    expect(ww.vadMode).toBe(1);
    expect(ww.vadMinSpeechFrames).toBe(4);
    expect(ww.vadHangoverFrames).toBe(6);
    expect(ww.vadEnergyThreshold).toBe(0.010);
    expect(ww.inputGain).toBe(1.0);
    expect(ww.audioSource).toBe("default");
    expect(ww.target).toBe("assistant");
    expect(ww.modelId).toBe("sherpa-kws-en-v1");
    expect(ww.customModelDir).toBeNull();
    expect(ww.keywordRoutes).toBeDefined();
    expect(ww.keywordRoutes["hey_appmage"]).toBe("assistant");
    expect(ww.debugLogging).toBe(false);
    expect(ww.playActivationChime).toBe(true);
    expect(ww.routes.assistant.enabled).toBe(true);
    expect(ww.routes.avatar.enabled).toBe(false);
  });

  test("getTunables returns all tunable metadata with descriptions and ranges", async () => {
    const { rpc } = createMockRpcEnvironment();
    const res = await rpc.getTunables();
    expect(res.success).toBe(true);
    expect(Array.isArray(res.tunables)).toBe(true);

    const keys = res.tunables.map((t) => t.key);
    expect(keys).toContain("enabled");
    expect(keys).toContain("audioWindowMs");
    expect(keys).toContain("confidenceThreshold");
    expect(keys).toContain("cooldownMs");
    expect(keys).toContain("inferenceStrideMs");
    expect(keys).toContain("vadMode");
    expect(keys).toContain("vadMinSpeechFrames");
    expect(keys).toContain("vadHangoverFrames");
    expect(keys).toContain("vadEnergyThreshold");
    expect(keys).toContain("inputGain");
    expect(keys).toContain("audioSource");
    expect(keys).toContain("target");
    expect(keys).toContain("modelId");
    expect(keys).toContain("customModelDir");
    expect(keys).toContain("keywordRoutes");
    expect(keys).toContain("debugLogging");
    expect(keys).toContain("playActivationChime");

    const audioWindow = res.tunables.find((t) => t.key === "audioWindowMs");
    expect(audioWindow.min).toBe(1000);
    expect(audioWindow.max).toBe(4500);
    expect(audioWindow.default).toBe(2500);

    const inputGain = res.tunables.find((t) => t.key === "inputGain");
    expect(inputGain.min).toBe(0.1);
    expect(inputGain.max).toBe(5.0);
    expect(inputGain.default).toBe(1.0);
  });

  test("getState returns current configuration and audio focus status", async () => {
    const { rpc, audioFocus } = createMockRpcEnvironment({
      wakeWord: { enabled: false, routes: { assistant: { enabled: true }, avatar: { enabled: false } } },
    });

    const state = await rpc.getState();
    expect(state.success).toBe(true);
    expect(state.config.enabled).toBe(false);
    expect(state.isAllowed).toBe(false);
    expect(state.audioFocus.inhibitors).toContain("configured-disabled");
  });

  test("setEnabled toggles master switch and removes configured-disabled inhibitor", async () => {
    const { rpc, audioFocus } = createMockRpcEnvironment({
      wakeWord: { enabled: false, routes: { assistant: { enabled: true }, avatar: { enabled: false } } },
    });

    // Enable
    const res = await rpc.setEnabled({ enabled: true });
    expect(res.success).toBe(true);
    expect(res.enabled).toBe(true);
    expect(audioFocus.getInhibitors()).not.toContain("configured-disabled");

    const state = await rpc.getState();
    expect(state.isAllowed).toBe(true);

    // Disable again
    const res2 = await rpc.setEnabled({ enabled: false });
    expect(res2.success).toBe(true);
    expect(res2.enabled).toBe(false);
    expect(audioFocus.getInhibitors()).toContain("configured-disabled");
  });

  test("updateConfig adds runtime phrases and routes while pinning the compatible acoustic model", async () => {
    const { rpc } = createMockRpcEnvironment({
      wakeWord: { enabled: true, routes: { assistant: { enabled: true }, avatar: { enabled: false } } },
    });

    const res = await rpc.updateConfig({
      wakeWord: {
        modelId: "hey-spark-v1",
        audioWindowMs: 3500,
        inputGain: 1.5,
        confidenceThreshold: 0.28,
        vadMode: 2,
        keywordRoutes: {
          "hey_appmage": "assistant",
          "hey_assistant": "assistant",
          "hey_avatar": "avatar",
          "custom_bot": "avatar",
        },
        keywordPhrases: {
          hey_appmage: "Hello AppMage",
          hey_assistant: "Computer Assistant",
          hey_avatar: "Hello Avatar",
          custom_bot: "Hello Orbit",
        },
        routes: { avatar: { enabled: true } },
      },
    });

    expect(res.success).toBe(true);
    expect(res.wakeWord.modelId).toBe("sherpa-kws-en-v1");
    expect(res.wakeWord.audioWindowMs).toBe(3500);
    expect(res.wakeWord.inputGain).toBe(1.5);
    expect(res.wakeWord.confidenceThreshold).toBe(0.28);
    expect(res.wakeWord.vadMode).toBe(2);
    expect(res.wakeWord.keywordRoutes).toEqual({
      hey_appmage: "assistant",
      hey_assistant: "assistant",
      hey_avatar: "avatar",
      custom_bot: "avatar",
    });
    expect(res.wakeWord.keywordPhrases.hey_appmage).toBe("Hello AppMage");
    expect(res.wakeWord.routes.assistant.enabled).toBe(true);
    expect(res.wakeWord.routes.avatar.enabled).toBe(true);
  });

  test("updateConfig removes phrases by replacing the runtime grammar", async () => {
    const { rpc } = createMockRpcEnvironment();
    const res = await rpc.updateConfig({
      wakeWord: {
        keywordPhrases: { call_nova: "Hey Nova" },
        keywordRoutes: { call_nova: "avatar" },
      },
    });
    expect(res.wakeWord.keywordPhrases).toEqual({ call_nova: "Hey Nova" });
    expect(res.wakeWord.keywordRoutes).toEqual({ call_nova: "avatar" });
  });

  test("updateConfig rejects invalid configurable wake phrases", async () => {
    const { rpc } = createMockRpcEnvironment();
    await expect(rpc.updateConfig({
      wakeWord: {
        keywordPhrases: {
          hey_appmage: "Hey AppMage One Two Three Four Five Six Seven",
          hey_assistant: "Hey Assistant",
          hey_avatar: "Hey Avatar",
        },
      },
    })).rejects.toThrow("1-6 English words");
  });

  test("simulateWakeDetection triggers synthetic wake activation", async () => {
    const { rpc, wakeActivation, getLaunchedApp } = createMockRpcEnvironment({
      wakeWord: { enabled: true, routes: { assistant: { enabled: true } } },
    });
    await wakeActivation.initialize();

    const sim = await rpc.simulateWakeDetection({
      target: "assistant",
      modelId: "sherpa-kws-en-v1",
      confidence: 0.99,
    });

    expect(sim.success).toBe(true);
    expect(sim.activationId).toMatch(/^sim-wake-/);
    const launched = getLaunchedApp();
    expect(launched?.id).toBe("org.appmage.Agent");
    expect(launched?.opts?.intent?.type).toBe("voice");
    expect(launched?.opts?.intent?.activationId).toBe(sim.activationId);
  });

  test("invalidateGeneration increments generation", async () => {
    const { rpc } = createMockRpcEnvironment();
    const res = await rpc.invalidateGeneration();
    expect(res.success).toBe(true);
    expect(res.generation).toBe(1);

    const res2 = await rpc.invalidateGeneration();
    expect(res2.generation).toBe(2);
  });
});
