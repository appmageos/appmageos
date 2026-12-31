import { describe, expect, test } from "bun:test";
import AudioFocusService, { FocusType } from "../src/server/services/AudioFocusService.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import { screenLock } from "./helpers/screen-lock.js";

function createMockAppServer({ audioFocus, osConfig, appRegistry }) {
  const services = new Map();
  services.set("AudioFocusService", audioFocus);
  services.set("OSConfigurationService", osConfig);
  services.set("DesktopAppRegistryService", appRegistry);

  const socketEmits = [];
  return {
    getService: async (name) => services.get(name) || (name === "DesktopWindowService" ? screenLock() : null),
    io: {
      emit: (event, payload) => socketEmits.push({ event, payload }),
    },
    socketEmits,
  };
}

describe("WakeActivationService and Direct Voice Activation", () => {
  test("drops wake events when master wake word setting is disabled", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: false, routes: { assistant: { enabled: true } } },
      }),
    };
    let launched = false;
    const appRegistry = {
      launchApp: async () => {
        launched = true;
        return { success: true };
      },
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    const res = await service.handleWakeDetected({
      target: "assistant",
      activationId: "act-wake-1",
      confidence: 0.95,
    });

    expect(res.success).toBe(false);
    expect(res.reason).toBe("WAKE_WORD_DISABLED");
    expect(launched).toBe(false);
  });

  test("activates Assistant when wake word and route are enabled", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { assistant: { enabled: true, modelId: "hey-appmage-v1" } } },
      }),
    };
    let launchParams = null;
    const appRegistry = {
      launchApp: async (id, opts) => {
        launchParams = { id, opts };
        return { success: true };
      },
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    const res = await service.handleWakeDetected({
      target: "assistant",
      modelId: "hey-appmage-v1",
      activationId: "act-wake-2",
      confidence: 0.98,
    });

    expect(res.success).toBe(true);
    expect(res.target).toBe("assistant");
    expect(launchParams?.id).toBe("org.appmage.Agent");
    expect(launchParams?.opts?.intent?.type).toBe("voice");
    expect(launchParams?.opts?.intent?.activationId).toBe("act-wake-2");
  });

  test("rejects wake activation when AudioFocus has an active phone call", async () => {
    const audioFocus = new AudioFocusService({});
    // Active phone call
    audioFocus.acquire("sip-100", FocusType.PHONE);

    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { assistant: { enabled: true } } },
      }),
    };
    let launched = false;
    const appRegistry = {
      launchApp: async () => {
        launched = true;
        return { success: true };
      },
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    const res = await service.handleWakeDetected({
      target: "assistant",
      activationId: "act-wake-phone-collision",
    });

    expect(res.success).toBe(false);
    expect(res.reason).toBe("PHONE_CALL_ACTIVE");
    expect(launched).toBe(false);
  });

  test("rejects avatar wake route if Avatar is globally disabled", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { avatar: { enabled: true } } },
        avatar: { enabled: false }, // Globally disabled!
      }),
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry: {} });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    const res = await service.handleWakeDetected({
      target: "avatar",
      activationId: "act-wake-avatar-disabled",
    });

    expect(res.success).toBe(false);
    expect(res.reason).toBe("AVATAR_DISABLED");
    expect(appServer.socketEmits.length).toBe(0);
  });

  test("emits ai-avatar-wake-activate when avatar is enabled and permitted", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { avatar: { enabled: true } } },
        avatar: { enabled: true },
      }),
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry: {} });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    const res = await service.handleWakeDetected({
      target: "avatar",
      activationId: "act-wake-avatar-ok",
    });

    expect(res.success).toBe(true);
    expect(res.target).toBe("avatar");
    expect(appServer.socketEmits.some((e) => e.event === "ai-avatar-wake-activate" && e.payload.activationId === "act-wake-avatar-ok")).toBe(true);
  });

  test("rapid duplicate wake detections with identical activationId are dropped idempotently", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { assistant: { enabled: true } } },
      }),
    };
    let launchCount = 0;
    const appRegistry = {
      launchApp: async () => {
        launchCount++;
        return { success: true };
      },
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    // Fire 5 rapid events with same activationId
    const p1 = service.handleWakeDetected({ target: "assistant", activationId: "act-duplicate-1" });
    const p2 = service.handleWakeDetected({ target: "assistant", activationId: "act-duplicate-1" });
    const p3 = service.handleWakeDetected({ target: "assistant", activationId: "act-duplicate-1" });
    const p4 = service.handleWakeDetected({ target: "assistant", activationId: "act-duplicate-1" });
    const p5 = service.handleWakeDetected({ target: "assistant", activationId: "act-duplicate-1" });

    const results = await Promise.all([p1, p2, p3, p4, p5]);
    expect(launchCount).toBe(1); // Launched exactly ONCE
    expect(results.filter((r) => r.isDuplicate).length).toBe(4);
  });

  test("invalidating generation drops late/stale in-flight wake detection callbacks", async () => {
    const audioFocus = new AudioFocusService({});
    const osConfig = {
      getSettings: async () => ({
        wakeWord: { enabled: true, routes: { assistant: { enabled: true } } },
      }),
    };
    let launched = false;
    const appRegistry = {
      launchApp: async () => {
        launched = true;
        return { success: true };
      },
    };

    const appServer = createMockAppServer({ audioFocus, osConfig, appRegistry });
    const service = new WakeActivationService(appServer);
    await service.initialize();

    // Current generation is 0. Invalidate advances to 1.
    service.invalidateGeneration();

    // Incoming detection from generation 0
    const res = await service.handleWakeDetected({
      target: "assistant",
      activationId: "act-stale",
      generation: 0,
    });

    expect(res.success).toBe(false);
    expect(res.reason).toBe("STALE_GENERATION");
    expect(launched).toBe(false);
  });
});
