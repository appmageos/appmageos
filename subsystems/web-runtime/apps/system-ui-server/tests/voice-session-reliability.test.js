import { describe, expect, test } from "bun:test";
import EventEmitter from "events";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import { VoiceEngineFactory } from "../src/server/core/voice/engines/VoiceEngineFactory.js";
import { SocketVoiceSession } from "../src/server/core/voice/SocketVoiceSession.js";
import RealtimeVoiceService from "../src/server/services/RealtimeVoiceService.js";
import AudioFocusService from "../src/server/services/AudioFocusService.js";
import { ServerVoiceClient } from "../src/client/core/ServerVoiceClient.js";
import { screenLock } from "./helpers/screen-lock.js";

// Voice mode and avatar audio "work sometimes, stop sometimes". Each test here
// pins one way a session went silently dead on the old code.

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** A speech-to-text backend whose connections the test can drop. */
function fakeStt({ failOpens = 0 } = {}) {
  const connections = [];
  let opens = 0;
  return {
    connections,
    manager: {
      async startLiveTranscription(model, { callbacks }) {
        opens += 1;
        if (opens > 1 && failOpens-- > 0) throw new Error("connect refused");
        const conn = {
          sent: [], closed: false, callbacks,
          sendAudio(frame) { this.sent.push(frame); },
          close() { this.closed = true; },
          drop() { callbacks.onConnectionStateChange?.("closed"); },
        };
        connections.push(conn);
        callbacks.onConnectionStateChange?.("open");
        return conn;
      },
    },
  };
}

function engineWith(stt) {
  const engine = new CustomRealtimeVoiceEngine(
    { getService: async (name) => (name === "AIInferenceService" ? { manager: stt.manager } : {}) },
    { agentConfig: { sttModel: "nova-3" }, systemContext: {} },
  );
  engine.log = { info() {}, warn() {}, error() {}, debug() {} };
  return engine;
}

describe("speech-to-text connection lost mid-session", () => {
  test("reconnects and replays the audio spoken while it was down", async () => {
    const stt = fakeStt();
    const engine = engineWith(stt);
    await engine.start();
    stt.connections[0].drop();
    engine.writeAudioFrame(Buffer.from("while-down"));
    await tick(700);
    expect(stt.connections.length).toBe(2);
    expect(stt.connections[1].sent.map(String)).toContain("while-down");
    engine.writeAudioFrame(Buffer.from("after"));
    expect(stt.connections[1].sent.map(String)).toContain("after");
    await engine.stop();
  });

  test("gives up after repeated failures with a fatal error instead of staying deaf", async () => {
    const stt = fakeStt({ failOpens: 10 });
    const engine = engineWith(stt);
    const errors = [];
    engine.on("error", e => errors.push(e.message));
    await engine.start();
    stt.connections[0].drop();
    await tick(500 + 1000 + 2000 + 300);
    expect(errors.length).toBe(1);
    expect(errors[0]).toBe("The voice service isn't available right now. Please try again in a moment."); // a plain sentence, never the raw error
  }, 10000);

  test("a deliberate stop does not reconnect", async () => {
    const stt = fakeStt();
    const engine = engineWith(stt);
    await engine.start();
    await engine.stop();
    stt.connections[0].drop();
    await tick(700);
    expect(stt.connections.length).toBe(1);
  });
});

function sessionWithFakes() {
  const emitted = [];
  const appServer = { io: { emit: (event, payload) => emitted.push([event, payload]) }, getService: async () => null };
  const session = new PipeWireVoiceSession(appServer, {}, { name: "Assistant" }, { threadId: "avatar-live" });
  session.log = { info() {}, warn() {}, error() {}, debug() {} };
  return { session, emitted };
}

describe("PipeWire voice session ends itself when its inputs are gone", () => {
  test("every event carries the session id, including the end event", async () => {
    const { session, emitted } = sessionWithFakes();
    session._emitStatus("listening");
    await session.stop("test");
    for (const [, payload] of emitted) expect(payload?.voiceSessionId).toBe(session.voiceSessionId);
    expect(emitted.find(([e]) => e === "voice_session_ended")[1].reason).toBe("test");
  });

  test("microphone capture that never comes back ends the session (it used to stay 'listening')", async () => {
    const { session, emitted } = sessionWithFakes();
    let spawns = 0;
    session._audioServerReady = async () => false; // PipeWire never returns
    session._spawnCapture = () => { spawns += 1; session.capture = fakeChild(); session._wireProcess(session.capture, "capture"); };
    session._spawnCapture();
    session.capture.emit("exit", null, "SIGKILL");
    await tick(13500);
    expect(spawns).toBe(1);
    expect(session.isStopped).toBe(true);
    expect(session.endReason).toBe("capture-failed");
    expect(emitted.some(([e]) => e === "voice_session_ended")).toBe(true);
  }, 20000);

  // 2026-12-06: the kernel killed PipeWire's realtime thread mid-reply on a starved
  // VM; the second capture failure, while PipeWire was still restarting, ended the call.
  test("a PipeWire restart mid-call reconnects capture and playback; the call goes on", async () => {
    const { session } = sessionWithFakes();
    let ready = false, captures = 0, playbacks = 0;
    session._audioServerReady = async () => ready;
    session._spawnCapture = () => { captures += 1; session.capture = fakeChild(); session._wireProcess(session.capture, "capture"); };
    session._spawnPlayback = () => { playbacks += 1; session.playback = fakeChild(); session._wireProcess(session.playback, "playback"); };
    session._spawnCapture();
    session._spawnPlayback();
    // PipeWire dies: both pw-cat processes exit, and a quick retry fails too.
    session.playback.emit("exit", null, "SIGKILL");
    session.capture.emit("exit", null, "SIGKILL");
    await tick(1000);
    expect(session.isStopped).toBe(false);
    ready = true; // PipeWire is back
    await tick(2500);
    expect(session.isStopped).toBe(false);
    expect(captures).toBe(2);
    expect(playbacks).toBe(2);
    await session.stop("test");
  }, 10000);

  test("a fatal engine error ends the session", async () => {
    const { session } = sessionWithFakes();
    session.engine = Object.assign(new EventEmitter(), { stop: async () => {} });
    session._wireEngine();
    session.engine.emit("error", new Error("Speech recognition disconnected and could not reconnect"));
    await tick(10);
    expect(session.isStopped).toBe(true);
    expect(session.endReason).toBe("engine-error");
  });
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

class FakeSession extends EventEmitter {
  constructor(id) { super(); this.voiceSessionId = id; }
  async start() {}
  async stop() { this.emit("finished"); }
}

describe("one owner cannot stop another owner's voice session", () => {
  test("stop with a stale session id is refused; status reports the running one", async () => {
    let n = 0;
    const focus = new AudioFocusService({});
    const service = new RealtimeVoiceService({ getService: async (name) => (name === "AudioFocusService" ? focus : name === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } }, {
      sessionFactory: () => new FakeSession(`vs-${++n}`),
    });
    const started = await service.start(null, {}, { owner: "avatar", threadId: "avatar-live" });
    expect(started.voiceSessionId).toBe("vs-1");
    expect(service.isOtherSession("vs-old")).toBe(true);
    expect(service.isOtherSession("vs-1")).toBe(false);
    expect(service.isOtherSession(undefined)).toBe(false);
    expect(service.status()).toMatchObject({ active: true, voiceSessionId: "vs-1", ownerId: "avatar" });
    await service.stop();
    expect(service.status()).toEqual({ active: false });
  });
});

/** A socket + rpc pair standing in for the session server. */
function fakeServer({ voiceSessionId = "vs-1" } = {}) {
  const socket = new EventEmitter();
  socket.off = socket.removeListener.bind(socket);
  const calls = [];
  let running = voiceSessionId;
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "RealtimeAiRpc.startVoiceSession") return { success: true, voiceSessionId };
    if (method === "RealtimeAiRpc.getVoiceSessionStatus") return running ? { active: true, voiceSessionId: running } : { active: false };
    return { success: true };
  };
  return { socket, rpc, calls, endServerSide: () => { running = null; } };
}

describe("ServerVoiceClient follows only its own session", () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };

  test("its own session ending server-side emits stop and allows a fresh start", async () => {
    const server = fakeServer();
    const client = new ServerVoiceClient({ rpc: server.rpc, socket: server.socket, log: quiet });
    const stops = [];
    client.on("stop", reason => stops.push(reason));
    await client.start({ threadId: "avatar-live" });
    server.socket.emit("voice_session_ended", { voiceSessionId: "vs-1", reason: "capture-failed" });
    expect(stops).toEqual(["capture-failed"]);
    expect(client.active).toBe(false);
    await client.start({ threadId: "avatar-live" });
    expect(server.calls.filter(([m]) => m === "RealtimeAiRpc.startVoiceSession").length).toBe(2);
  });

  test("another session's events are ignored", async () => {
    const server = fakeServer();
    const client = new ServerVoiceClient({ rpc: server.rpc, socket: server.socket, log: quiet });
    const seen = [];
    client.on("stop", () => seen.push("stop"));
    client.on("transcript", d => seen.push(d.text));
    await client.start({ threadId: "avatar-live" });
    server.socket.emit("voice_session_ended", { voiceSessionId: "vs-other" });
    server.socket.emit("agentResponse", { type: "voice_transcript", text: "not mine", voiceSessionId: "vs-other" });
    server.socket.emit("agentResponse", { type: "voice_transcript", text: "mine", voiceSessionId: "vs-1" });
    expect(seen).toEqual(["mine"]);
    expect(client.active).toBe(true);
  });

  test("stop, mute and interrupt name the session so they cannot hit someone else's", async () => {
    const server = fakeServer();
    const client = new ServerVoiceClient({ rpc: server.rpc, socket: server.socket, log: quiet });
    await client.start({ threadId: "assistant" });
    await client.setMuted(true);
    await client.interrupt();
    await client.stop();
    for (const method of ["RealtimeAiRpc.setVoiceMuted", "RealtimeAiRpc.interruptVoiceSession", "RealtimeAiRpc.stopVoiceSession"]) {
      expect(server.calls.find(([m]) => m === method)[1].voiceSessionId).toBe("vs-1");
    }
  });

  test("after a reconnect, a session that ended meanwhile is reported as stopped", async () => {
    const server = fakeServer();
    const client = new ServerVoiceClient({ rpc: server.rpc, socket: server.socket, log: quiet });
    const stops = [];
    client.on("stop", reason => stops.push(reason));
    await client.start({ threadId: "avatar-live" });
    server.endServerSide();
    server.socket.emit("connect");
    await tick(5);
    expect(stops).toEqual(["lost-on-reconnect"]);
  });
});

describe("conversation media level", () => {
  test("native local and online sessions release on disconnect, web audio releases on failure, phones leave playback alone", async () => {
    const focus = new AudioFocusService({});
    let count = 0;
    const services = {
      AudioFocusService: focus, DesktopWindowService: screenLock(),
      AudioEngineService: { beginVoiceDucking() { count++; return () => { count--; }; } },
    };
    const server = { getService: async name => services[name] ?? null, io: { emit() {} } };
    const original = VoiceEngineFactory.create;
    VoiceEngineFactory.create = async (_, { agentConfig }) => Object.assign(new EventEmitter(), {
      localSpeech: agentConfig.localSpeechEnabled, async start() {}, async stop() {},
    });
    try {
      const voice = new RealtimeVoiceService(server, {
        sessionFactory(...args) {
          const session = new PipeWireVoiceSession(...args);
          session.switches = { follow() { return this; }, async read() {}, stop() {}, now: {} };
          session._spawnCapture = session._spawnPlayback = session._awaitSpawn = () => {};
          return session;
        },
      });
      for (const localSpeechEnabled of [true, false]) {
        const socket = new EventEmitter();
        const { session } = await voice.start(socket, { localSpeechEnabled });
        expect(count).toBe(1);
        socket.emit("disconnect");
        await tick();
        expect(count).toBe(0);
        await session.stop();
        expect(count).toBe(0);
      }
      for (const remote of [false, true]) {
        const session = new SocketVoiceSession(server, new EventEmitter(), {}, { remote });
        await session.start();
        expect(count).toBe(remote ? 0 : 1);
        session.engine.emit("error", new Error("failed"));
        await tick();
        expect(count).toBe(0);
      }
    } finally {
      VoiceEngineFactory.create = original;
    }
  });
});
