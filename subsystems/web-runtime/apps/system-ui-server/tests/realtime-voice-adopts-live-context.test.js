// A voice session reused by a later start takes the caller's live RPC connection: voice turns
// make their RPC calls through it, and the connection that first started the session may have
// closed (seen on a test laptop after a sync: every RPC in a voice turn failed).
import { test, expect } from "bun:test";
import AudioFocusService from "../src/server/services/AudioFocusService.js";
import RealtimeVoiceService from "../src/server/services/RealtimeVoiceService.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import EventEmitter from "events";
import { screenLock } from "./helpers/screen-lock.js";

test("an idempotent start hands the live request context to the running session", async () => {
  const focus = new AudioFocusService({});
  const appServer = { getService: async (n) => (n === "AudioFocusService" ? focus : n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} }, getEventManager: () => ({ local: { emit() {} } }) };
  let session;
  const service = new RealtimeVoiceService(appServer, {
    sessionFactory: (as, sock, cfg, ctx) => {
      session = Object.assign(new EventEmitter(), { context: ctx, async start() {}, async stop() { this.emit("finished"); } });
      session.engine = { requestContext: ctx.requestContext };
      session.adoptRequestContext = PipeWireVoiceSession.prototype.adoptRequestContext;
      return session;
    },
  });
  const closed = { rpcState: { closed: true } }, live = { rpcState: { closed: false } };
  await service.start({}, {}, { threadId: "avatar-live", requestContext: closed });
  const again = await service.start({}, {}, { threadId: "avatar-live", requestContext: live });
  expect(again.isExisting).toBe(true);
  expect(session.engine.requestContext).toBe(live);
  expect(session.context.requestContext).toBe(live);
});

test("a simulated utterance runs its turn in the session's request context, like real speech", () => {
  const service = new RealtimeVoiceService({ getService: async () => null }, {});
  const seen = [];
  const engine = {
    _flushUserTurn() { seen.push(this.ctx); },
    runInRequestContext(fn) { this.ctx = "session"; try { return fn(); } finally { this.ctx = undefined; } },
  };
  service.session = { engine };
  const result = service.simulateUtterance("start recording", { bargeIn: false });
  expect(result.success).toBe(true);
  expect(seen).toEqual(["session"]);
});
