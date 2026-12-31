// The Assistant doesn't listen while the screen is locked (wakeword-activation-and-voice-focus.md section 18).
import { describe, expect, test } from "bun:test";
import EventEmitter from "node:events";
import AudioFocusService, { FocusType } from "../src/server/services/AudioFocusService.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import RealtimeVoiceService from "../src/server/services/RealtimeVoiceService.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import RealtimeAiRpc from "../src/server/rpc/RealtimeAiRpc.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { RemoteVoice } from "../src/server/ai/remote/RemoteVoice.js";
import { openAssistantVoice } from "../src/server/desktop/AssistantVoiceSurface.js";
import { SessionPresenceSource } from "../src/server/ai/notify/SessionPresenceSource.js";
import { SessionLock } from "../src/server/desktop/SessionLock.js";
import { screenLock } from "./helpers/screen-lock.js";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

class Talk extends EventEmitter {
  constructor(context) { super(); this.context = context; this.voiceSessionId = "vs-1"; }
  async start() { this.started = true; }
  async stop(reason, how) { this.ended ||= { reason, ...how }; this.emit("finished"); }
}

async function computer(state = false, { factory = null, extra = {} } = {}) {
  const lock = screenLock(state), local = new EventEmitter(), notices = [], talks = [];
  const services = { DesktopWindowService: lock, OSNotificationService: { addNotification: async (n) => notices.push(n) }, ...extra };
  const appServer = { io: { emit() {} }, getEventManager: () => ({ local }), getService: async (name) => services[name] ?? null };
  const focus = services.AudioFocusService = new AudioFocusService(appServer);
  focus.log = quiet;
  await focus.initialize();
  const voice = services.RealtimeVoiceService = new RealtimeVoiceService(appServer, {
    sessionFactory: factory || ((_app, _socket, _config, context) => { const talk = new Talk(context); talks.push(talk); return talk; }),
  });
  voice.log = quiet;
  return { lock, focus, voice, notices, talks, services, appServer, local };
}
const talkNow = { threadId: "avatar-live", owner: "avatar" };

describe("a conversation at the computer", () => {
  test("doesn't start while the screen is locked, nor while nobody can say", async () => {
    for (const state of [true, null]) {
      const { voice, talks } = await computer(state);
      expect(await voice.start({}, {}, talkNow)).toEqual({ success: false, reason: "SESSION_LOCKED" });
      expect(talks.length).toBe(0);
    }
  });

  test("ends at once when the screen locks; one line says so after unlocking, and a new one can start", async () => {
    const { voice, lock, notices, talks, focus } = await computer();
    expect((await voice.start({}, {}, talkNow)).success).toBe(true);
    lock.set(true);
    expect(talks[0].ended).toEqual({ reason: "session-locked", finishTurn: true });
    await tick(5);
    expect(notices.length).toBe(0);
    expect(focus.getCurrentFocus()).toBeNull();
    lock.set(false);
    await tick(20);
    expect(notices.map((n) => [n.title, n.urgency])).toEqual([["The voice conversation ended when the screen was locked.", "low"]]);
    expect((await voice.start({}, {}, talkNow)).success).toBe(true);
    await voice.stop();
  });

  test("a lock while it is starting opens no microphone", async () => {
    let suspended;
    const wake = { suspendAndWait: () => new Promise((resolve) => { suspended = resolve; }), resumeAfterVoice: async () => {} };
    const { voice, lock, talks, focus, notices } = await computer(false, { extra: { WakeActivationService: wake } });
    const starting = voice.start({}, {}, talkNow);
    while (!suspended) await tick(1);
    lock.set(true);
    lock.set(false); // even when it is unlocked again before the start goes on
    suspended();
    expect(await starting).toEqual({ success: false, reason: "SESSION_LOCKED" });
    expect(talks.length).toBe(0);
    expect(focus.getCurrentFocus()).toBeNull();
    expect(notices.length).toBe(0);
  });

  test("a call with people keeps its focus when the screen locks; only the voice beside it ends", async () => {
    const { voice, lock, focus, talks } = await computer();
    focus.acquire("call-1", FocusType.PHONE, { mediaOwner: "agent" });
    expect((await voice.start({}, {}, talkNow)).success).toBe(true);
    lock.set(true);
    await tick(5);
    expect(talks[0].ended.reason).toBe("session-locked");
    expect(focus.getCurrentFocus().ownerId).toBe("call-1");
  });

  test("a conversation that calls itself a call or a recording ends at the lock too", async () => {
    for (const focusType of [FocusType.PHONE, FocusType.EXTERNAL_CAPTURE]) {
      const { voice, lock, talks, focus } = await computer();
      expect((await voice.start({}, {}, { ...talkNow, focusType })).success).toBe(true);
      lock.set(true);
      await tick(5);
      expect(talks[0].ended?.reason).toBe("session-locked");
      expect(focus.getCurrentFocus()).toBeNull();
    }
  });

  test("no field of a request gets past the lock", async () => {
    const { appServer } = await computer(true, { extra: { AIAgentService: {} } });
    for (const transport of ["pipewire", "webaudio"]) for (const source of ["magelink", "device", "remote", null]) {
      const rpc = Object.create(RealtimeAiRpc.prototype);
      Object.defineProperties(rpc, { appServer: { value: appServer }, socket: { value: { on() {}, emit() {} } } });
      expect(await rpc.startVoiceSession({ transport, source }, { remote: true, channel: "device" })).toEqual({ success: false, reason: "SESSION_LOCKED" });
    }
  });

  test("the key, the launcher, the avatar and os-cfg don't open it behind the lock; closing works", async () => {
    const { appServer, services, lock } = await computer(true);
    const sent = [];
    services.DesktopWindowService = Object.assign(lock, { transientTarget: () => ({ emit: (...args) => sent.push(args) }) });
    for (const action of ["open", "toggle"]) for (const source of ["shortcut", "launcher", "avatar", "wake-word", "agent"]) {
      await expect(openAssistantVoice(appServer, { action, source })).rejects.toMatchObject({ code: "SESSION_LOCKED" });
    }
    expect(sent.length).toBe(0);
    expect((await openAssistantVoice(appServer, { action: "close" })).success).toBe(true);
  });
});

describe("the wake word", () => {
  async function listening(state) {
    const machine = await computer(state);
    const written = [], launched = [];
    Object.assign(machine.services, {
      AIAgentService: { settingsStore: { read: async () => ({ wakeWord: { enabled: true, playActivationChime: false } }) } },
      DesktopAppRegistryService: { launchApp: async (...args) => { launched.push(args); } },
    });
    const wake = new WakeActivationService(machine.appServer);
    Object.assign(wake, { log: quiet, audioFocus: machine.focus, appRegistry: machine.services.DesktopAppRegistryService,
      _ensureDaemonRunning: async () => {}, startWakeWatcher() {}, _socket: { write: (line) => written.push(JSON.parse(line)), destroy() {} } });
    return { ...machine, wake, written, launched };
  }

  test("the server that listens is told to stop at the lock and to go on after it", async () => {
    const { wake, written, lock, local } = await listening(false);
    local.on("audio-focus:changed", () => wake._tellLock());
    await wake.notifyShellConfig();
    expect(written.at(-1)).toMatchObject({ type: "config", enabled: true });
    expect(written.at(-2)).toEqual({ type: "uninhibit", reason: "locked" });
    lock.set(true);
    expect(written.at(-1)).toEqual({ type: "inhibit", reason: "locked" });
    await wake.resumeAfterVoice(); // a conversation that ends with the lock doesn't open the microphone again
    expect(written.at(-1)).toMatchObject({ type: "config", enabled: false });
    expect(written.at(-2)).toEqual({ type: "inhibit", reason: "locked" });
    lock.set(false);
    await wake.notifyShellConfig();
    expect(written.at(-1)).toMatchObject({ type: "config", enabled: true });
  });

  test("it stays off while nobody can say whether the screen is locked", async () => {
    const { wake, written } = await listening(null);
    await wake.notifyShellConfig();
    expect(written).toMatchObject([{ type: "inhibit", reason: "locked" }, { type: "config", enabled: false }]);
  });

  test("one that was heard anyway opens, plays and says nothing", async () => {
    const { wake, launched } = await listening(true);
    let said = 0;
    wake.sentencePlayer = { play: async () => { said += 1; } };
    wake.playActivationSound = async () => { said += 1; };
    expect(await wake.handleWakeDetected({ activationId: "a1" })).toEqual({ success: false, reason: "SESSION_LOCKED" });
    expect([launched.length, said]).toEqual([0, 0]);
  });
});

describe("where the lock is read", () => {
  test("nobody to tell about the lock: an error in the log, and no voice", async () => {
    const errors = [];
    const focus = new AudioFocusService({ getService: async () => null });
    focus.log = { ...quiet, error: (...args) => errors.push(args) };
    await focus.initialize();
    expect(errors.length).toBe(1);
    expect(focus.isWakeWordAllowed()).toBe(false);
    expect(focus.acquire("avatar", FocusType.AVATAR_VOICE)).toEqual({ success: false, reason: "SESSION_LOCKED" });
    expect(focus.acquire("call-1", FocusType.PHONE).success).toBe(true);
  });

  test("the desktop tells its real lock: unread, then unlocked, then every change", async () => {
    let presence;
    const source = { lockKnown: false, start: async () => {} };
    const windows = Object.create(DesktopWindowService.prototype);
    Object.assign(windows, { appServer: null, activeTransientByLane: new Map(), activateNextModal() {}, log: quiet });
    windows.sessionLock = new SessionLock({ createSource: (options) => { presence = options.presence; source.read = options.onLockUnit; return source; }, onRead: () => windows._tellSessionLock(), onChange: (locked) => windows._onSessionLock(locked) });
    const heard = [];
    const stop = windows.onSessionLock((locked) => heard.push(locked));
    source.lockKnown = true;
    source.read({ state: "inactive", mark: "none" }); // the first reading
    presence.setLocked(true);
    presence.setLocked(false);
    stop();
    presence.setLocked(true);
    expect(heard).toEqual([null, false, true, false]);
  });
});

describe("when the lock can't be seen any more", () => {
  function session(readMark = async () => "none") {
    const buses = [];
    const make = () => {
      const bus = Object.assign(new EventEmitter(), { disconnect() {}, call: async ({ member }) => ({ body: member === "LoadUnit" ? ["/unit"] : member === "Get" ? [{ value: "inactive" }] : [] }) });
      buses.push(bus);
      return bus;
    };
    const dbus = { Message: class { constructor(fields) { Object.assign(this, fields); } }, Variant: class {}, sessionBus: make, systemBus: () => { throw new Error("no logind here"); } };
    const windows = Object.create(DesktopWindowService.prototype);
    Object.assign(windows, { appServer: null, activeTransientByLane: new Map(), activateNextModal() {}, log: quiet });
    windows.sessionLock = new SessionLock({ onRead: () => windows._tellSessionLock(), onChange: (locked) => windows._onSessionLock(locked),
      createSource: (options) => new SessionPresenceSource({ ...options, loadDbus: async () => dbus, userBusAddress: "unix:path=/nowhere", readMark, retryMs: 30, heldMs: 5 }) });
    const heard = [];
    windows.onSessionLock((locked) => heard.push(locked));
    return { windows, buses, heard };
  }

  test("the listeners hear null, and the state again once it is read", async () => {
    const { windows, buses, heard } = session();
    await windows.sessionLock.start();
    expect(heard).toEqual([null, false]);
    buses[0].emit("error", new Error("gone"));
    expect(heard).toEqual([null, false, null]);
    expect(windows.sessionLockKnown()).toBe(false);
    while (heard.length < 4) await tick(5);
    expect(heard.at(-1)).toBe(false);
    windows.sessionLock.stop();
  });

  test("a reading that was under way at the loss doesn't count", async () => {
    let answer, asked = 0;
    const { windows, buses, heard } = session(() => (++asked === 2 ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve("none")));
    await windows.sessionLock.start();
    buses[0].emit("message", { member: "PropertiesChanged", path: "/unit", body: ["org.freedesktop.systemd1.Unit", { ActiveState: "inactive" }] });
    buses[0].emit("error", new Error("gone"));
    answer("none");
    await tick(1);
    expect(heard).toEqual([null, false, null]);
    windows.sessionLock.stop();
  });
});

describe("the conversation itself", () => {
  test("a finished sentence of the person counts as activity, and nothing else does", async () => {
    const asked = [];
    const appServer = { io: { emit() {} }, getService: async (name) => (name === "AppMageCompositorService" ? { call: async (method) => asked.push(method) } : null) };
    const session = new PipeWireVoiceSession(appServer, {}, { name: "Assistant" }, { threadId: "t" });
    session.log = quiet;
    session.engine = Object.assign(new EventEmitter(), { stop: async () => {} });
    session._wireEngine();
    const say = async (line) => { session.engine.emit("transcript", line); await tick(); };
    await say({ speaker: "assistant", text: "Hello", isFinal: true });
    await say({ speaker: "user", text: "what is", isFinal: false });
    expect(asked).toEqual([]);
    await say({ speaker: "user", text: "what is new", isFinal: true });
    expect(asked).toEqual(["appmage/wake-screens"]);
    session._personSpoke();
    await session.stop("session-locked"); // one still on its way must not light a locked screen
    await tick();
    expect(asked.length).toBe(1);
  });

  function engine(converse, context = {}) {
    const made = new CustomRealtimeVoiceEngine({ getService: async () => ({}) }, { agentConfig: {}, systemContext: context });
    const spoken = [];
    Object.assign(made, { log: quiet, agentService: { converse }, sentencePlayer: { play: async (key) => { spoken.push(key); return { played: true, durationMs: 1 }; } } });
    made.aiInfManager = { streamSpeech: async (_model, queue) => { for await (const text of queue) spoken.push(text); return null; } };
    return { made, spoken };
  }

  test("work already given goes on silently after the lock; an ordinary end still stops it", async () => {
    for (const finishTurn of [true, false]) {
      let finish, controller;
      const { made, spoken } = engine((_thread, _text, options) => { controller = options.controller; return new Promise((resolve) => { finish = () => { options.onTextDelta("Done with it."); resolve({ type: "pendingApproval" }); }; }); });
      const turn = made._processTurn("sort my photos");
      while (!finish) await tick(1);
      await made.stop({ finishTurn });
      expect(controller.signal.aborted).toBe(!finishTurn);
      finish();
      await turn;
      expect(spoken).toEqual([]);
    }
  });

  test("a start that was ended while connecting closes the connection it made", async () => {
    const session = new PipeWireVoiceSession({ io: { emit() {} }, getService: async () => null }, {}, { name: "Assistant" }, { threadId: "t" });
    session.log = quiet;
    let stops = 0, captures = 0;
    session._spawnCapture = () => { captures += 1; };
    session.engine = null;
    const { VoiceEngineFactory } = await import("../src/server/core/voice/engines/VoiceEngineFactory.js");
    const create = VoiceEngineFactory.create;
    VoiceEngineFactory.create = async () => Object.assign(new EventEmitter(), { start: async () => { await session.stop("session-locked"); }, stop: async () => { stops += 1; } });
    try { await expect(session.start()).rejects.toThrow(); } finally { VoiceEngineFactory.create = create; }
    expect(captures).toBe(0);
    expect(stops).toBe(2); // once by the stop, once for what was connected after it
  });

  test("a conversation held from a phone says nothing aloud at the computer", async () => {
    const { made, spoken } = engine(async () => {}, { remote: true });
    expect((await made._playSentence("offline")).played).toBe(false);
    expect(spoken).toEqual([]);
    const local = engine(async () => {});
    expect((await local.made._playSentence("offline")).played).toBe(true);
  });
});

describe("a conversation held from a paired phone", () => {
  async function phone(options) {
    const machine = await computer(false, { extra: { AIAgentService: {} }, ...options });
    const asked = [], talks = [];
    const appServer = { ...machine.appServer, getService: async (name) => { asked.push(name); return machine.services[name] ?? null; } };
    const remote = new RemoteVoice({ appServer, send() {}, sessionFactory: (_a, _s, _c, context) => { const talk = new Talk(context); talks.push(talk); return talk; } });
    return { ...machine, remote, asked, talks };
  }

  test("starts and goes on while the computer is locked, without its microphone, focus or window", async () => {
    const { remote, lock, talks, asked, focus, voice } = await phone();
    await remote.start({});
    lock.set(true);
    await tick(5);
    expect(remote.active).toBe(true);
    expect(talks[0].ended).toBeUndefined();
    await remote.stop();
    expect((await remote.start({})).success).toBe(true);
    expect(talks[1].context.remote).toBe(true);
    expect(focus.getCurrentFocus()).toBeNull();
    expect(voice.status()).toEqual({ active: false });
    for (const name of ["RealtimeVoiceService", "AudioFocusService", "DesktopWindowService", "WakeActivationService"]) expect(asked).not.toContain(name);
  });

  test("ends with its connection, also when that happens while it starts, and never moves to the computer", async () => {
    const { remote, talks, voice, services } = await phone();
    let ready;
    services.AIAgentService = { settingsStore: { read: () => new Promise((resolve) => { ready = () => resolve({}); }) } };
    const starting = remote.start({});
    while (!ready) await tick(1);
    await remote.stop(); // RemoteAssistantBridge._closeChannel
    ready();
    await expect(starting).rejects.toMatchObject({ code: "CHANNEL_CLOSED" });
    expect(talks.length).toBe(0);
    expect(remote.active).toBe(false);
    expect(voice.status()).toEqual({ active: false });
  });
});
