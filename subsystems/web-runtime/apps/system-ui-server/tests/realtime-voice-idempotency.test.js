import { describe, expect, test, mock } from "bun:test";
import AudioFocusService, { FocusType } from "../src/server/services/AudioFocusService.js";
import RealtimeVoiceService from "../src/server/services/RealtimeVoiceService.js";
import EventEmitter from "events";
import { screenLock } from "./helpers/screen-lock.js";

class MockVoiceSession extends EventEmitter {
  constructor(appServer, socket, agentConfig, context) {
    super();
    this.appServer = appServer;
    this.socket = socket;
    this.agentConfig = agentConfig;
    this.context = context;
    this.started = false;
    this.stopped = false;
  }

  async start() {
    this.started = true;
  }

  async stop() {
    this.stopped = true;
    this.emit("finished");
  }

  setMuted(muted) {
    return { muted: Boolean(muted) };
  }

  interrupt() {
    return { success: true };
  }
}

function createMockAppServer(audioFocusService) {
  const services = new Map();
  services.set("AudioFocusService", audioFocusService);

  return {
    getService: async (name) => services.get(name) || (name === "DesktopWindowService" ? screenLock() : null),
    io: { emit: () => {} },
    getEventManager: () => ({ local: { emit: () => {} } }),
  };
}

describe("RealtimeVoiceService Idempotency and Focus Integration", () => {
  test("subsequent start calls with matching activationId return existing session without restarting", async () => {
    const audioFocus = new AudioFocusService({});
    const appServer = createMockAppServer(audioFocus);
    let sessionCount = 0;
    const service = new RealtimeVoiceService(appServer, {
      sessionFactory: (as, sock, cfg, ctx) => {
        sessionCount++;
        return new MockVoiceSession(as, sock, cfg, ctx);
      }
    });

    // 1. First start with activationId
    const res1 = await service.start({}, {}, { owner: "assistant", threadId: "thread-1", activationId: "act-123" });
    expect(res1.success).toBe(true);
    expect(sessionCount).toBe(1);

    // 2. Second start with same activationId
    const res2 = await service.start({}, {}, { owner: "assistant", threadId: "thread-1", activationId: "act-123" });
    expect(res2.success).toBe(true);
    expect(res2.isExisting).toBe(true);
    expect(sessionCount).toBe(1); // No new session spawned!

    await service.stop();
    expect(audioFocus.getCurrentFocus()).toBeNull();
  });

  test("subsequent start calls by the same owner/thread are idempotent", async () => {
    const audioFocus = new AudioFocusService({});
    const appServer = createMockAppServer(audioFocus);
    let sessionCount = 0;
    const service = new RealtimeVoiceService(appServer, {
      sessionFactory: (as, sock, cfg, ctx) => {
        sessionCount++;
        return new MockVoiceSession(as, sock, cfg, ctx);
      }
    });

    const res1 = await service.start({}, {}, { owner: "assistant", threadId: "thread-1" });
    expect(res1.success).toBe(true);
    expect(sessionCount).toBe(1);

    const res2 = await service.start({}, {}, { owner: "assistant", threadId: "thread-1" });
    expect(res2.success).toBe(true);
    expect(res2.isExisting).toBe(true);
    expect(sessionCount).toBe(1);

    await service.stop();
  });

  test("conflicting voice session request by another owner is rejected with AUDIO_FOCUS_BUSY without stopping active session", async () => {
    const audioFocus = new AudioFocusService({});
    const appServer = createMockAppServer(audioFocus);
    let activeMockSession = null;
    const service = new RealtimeVoiceService(appServer, {
      sessionFactory: (as, sock, cfg, ctx) => {
        activeMockSession = new MockVoiceSession(as, sock, cfg, ctx);
        return activeMockSession;
      }
    });

    const res1 = await service.start({}, {}, { owner: "assistant", threadId: "thread-1" });
    expect(res1.success).toBe(true);

    // Avatar attempts to start while Assistant is active
    const resAvatar = await service.start({}, {}, { owner: "avatar", threadId: "avatar-live" });
    expect(resAvatar.success).toBe(false);
    expect(resAvatar.reason).toBe("AUDIO_FOCUS_BUSY");

    // Assistant session remains active
    expect(activeMockSession.stopped).toBe(false);
    expect(service.session).toBe(activeMockSession);

    await service.stop();
  });

  test("preemption by phone call terminates active voice session cleanly", async () => {
    const audioFocus = new AudioFocusService({});
    const appServer = createMockAppServer(audioFocus);
    let activeMockSession = null;
    const service = new RealtimeVoiceService(appServer, {
      sessionFactory: (as, sock, cfg, ctx) => {
        activeMockSession = new MockVoiceSession(as, sock, cfg, ctx);
        return activeMockSession;
      }
    });

    const res = await service.start({}, {}, { owner: "assistant", threadId: "thread-1" });
    expect(res.success).toBe(true);
    expect(activeMockSession.started).toBe(true);

    // Incoming phone call answered
    const phoneAcq = audioFocus.acquire("call-999", FocusType.PHONE, { mediaOwner: "human" });
    expect(phoneAcq.success).toBe(true);

    // Voice session must be stopped
    expect(activeMockSession.stopped).toBe(true);
    expect(service.session).toBeNull();
  });
});
