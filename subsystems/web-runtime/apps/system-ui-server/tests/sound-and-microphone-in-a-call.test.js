// Sound and microphone are two separate switches of the computer. A running call follows the microphone's, says both,
// and one more press of the microphone key brings the voice back.
import { test, expect } from "bun:test";
import EventEmitter from "node:events";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import { VoiceEngineFactory } from "../src/server/core/voice/engines/VoiceEngineFactory.js";
import { LevelKeys } from "../src/server/desktop/LevelKeys.js";
import VoipService from "../src/server/services/VoipService.js";
import { AssistantVoiceSession } from "../../agent/src/client/components/voiceSession.js";
import { voiceCardView } from "../../agent/src/client/components/voiceCard.js";
import { ServerVoiceClient } from "../src/client/core/ServerVoiceClient.js";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** A computer whose switches the test sets; `ran` lists the commands. */
function computer({ sound = false, mic = false } = {}) {
  const local = new EventEmitter(), is = { mute: sound, micMute: mic }, ran = [], sent = [];
  const services = {
    OSProcessService: { runUserCommand: async (argv) => {
      ran.push(argv.join(" "));
      const which = argv.includes("@DEFAULT_AUDIO_SOURCE@") ? "micMute" : "mute";
      if (argv[1] === "set-mute") is[which] = argv.at(-1) === "toggle" ? !is[which] : argv.at(-1) === "1";
      return { success: true, stdout: `Volume: 0.50${is[which] ? " [MUTED]" : ""}\n` };
    } },
  };
  const appServer = {
    io: { emit: (...event) => sent.push(event), on() {}, off() {} },
    getEventManager: () => ({ local, fireLocal: (topic, data) => local.emit(topic, data) }),
    getService: async (name) => { if (!(name in services)) throw new Error(`Service is unavailable: ${name}`); return services[name]; },
  };
  const turn = (type, value) => { is[type] = value; local.emit("system-controls-changed", { type, value }); };
  return { appServer, is, ran, sent, local, turn, services };
}

/** A conversation with the Assistant whose microphone the test speaks into; what is heard goes to speech recognition. */
async function conversation(pc) {
  const heard = [], started = [], create = VoiceEngineFactory.create;
  const engine = Object.assign(new EventEmitter(), { writeAudioFrame: (frame) => heard.push(frame), start: async () => {}, stop: async () => {} });
  const session = new PipeWireVoiceSession(pc.appServer, {}, { name: "Assistant" }, {});
  session.spawn = () => {
    const program = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
      stdin: Object.assign(new EventEmitter(), { write: () => true, end() {}, destroy() {} }) });
    setTimeout(() => program.emit("spawn"), 1);
    started.push(program);
    return program;
  };
  VoiceEngineFactory.create = async () => engine;
  try { await session.start(); } finally { VoiceEngineFactory.create = create; }
  const speak = () => { const before = heard.length; started[0].stdout.emit("data", Buffer.alloc(640, 40)); return heard.length > before; };
  const said = () => pc.sent.filter(([, data]) => data?.type === "switches").at(-1)?.[1];
  return { session, speak, said };
}

test("sound off is not microphone off: the Assistant still hears", async () => {
  const pc = computer(), call = await conversation(pc);
  pc.turn("mute", true);
  expect(call.speak()).toBe(true);
  expect(call.said()).toMatchObject({ microphoneOff: false, soundOff: true });
  pc.turn("micMute", true);
  expect(call.speak()).toBe(false);
  pc.turn("mute", false);
  expect(call.speak()).toBe(false);
  expect(call.said()).toMatchObject({ microphoneOff: true, soundOff: false });
  pc.turn("micMute", false);
  expect(call.speak()).toBe(true);
  await call.session.stop();
  expect(pc.local.listenerCount("system-controls-changed")).toBe(0);
});

test("a microphone that was off before the conversation is known from its start", async () => {
  const call = await conversation(computer({ mic: true }));
  expect(call.said()).toMatchObject({ microphoneOff: true, soundOff: false });
  expect(call.speak()).toBe(false);
  await call.session.stop();
});

test("a switch turned anywhere else is followed too, and a reading that failed changes nothing", async () => {
  const pc = computer(), call = await conversation(pc);
  pc.local.emit("audio-state-changed", { muted: false, inputMuted: true, sinks: [{}], sources: [{}] });
  expect(call.speak()).toBe(false);
  pc.local.emit("audio-state-changed", { muted: false, inputMuted: false, sinks: [], sources: [] });
  expect(call.speak()).toBe(false);
  await call.session.stop();
});

/** The Assistant's pill: its session on a client whose server events the test sends. */
function pill() {
  const calls = [], socket = new EventEmitter();
  const rpc = async (method, params) => { calls.push([method, params]); return method.endsWith("startVoiceSession") ? { success: true, voiceSessionId: "s1" } : {}; };
  const session = new AssistantVoiceSession({ rpc, socket, client: new ServerVoiceClient({ rpc, socket, log: { warn() {} } }) });
  const tell = (data) => socket.emit("agentResponse", { type: "switches", voiceSessionId: "s1", ...data });
  const state = () => voiceCardView({ voiceModeEnabled: session.enabled, voiceStatus: session.status, voiceMuted: session.microphoneSilent, soundOff: session.soundOff });
  return { session, calls, tell, state, asked: (name) => calls.filter(([method]) => method.endsWith(name)).map(([, params]) => params) };
}

test("the pill says the microphone is off, that the sound is off, and its button turns the microphone on again", async () => {
  const it = pill();
  await it.session.start({ threadId: "t" });
  it.tell({ microphoneOff: true, soundOff: false });
  expect(it.state()).toMatchObject({ state: "muted", soundOff: false });
  await it.session.setMuted(false);
  expect(it.asked("setSystemControl")).toEqual([{ type: "micMute", value: false }]);
  it.tell({ microphoneOff: false, soundOff: true });
  expect(it.state()).toMatchObject({ state: "listening", soundOff: true });
});

test("typing in the pill never turns on a microphone the person switched off, and the key never opens it while typing", async () => {
  const it = pill();
  await it.session.start({ threadId: "t" });
  it.tell({ microphoneOff: true, soundOff: false });
  await it.session.pauseForTyping(true);
  it.tell({ microphoneOff: false, soundOff: false });
  await tick();
  expect(it.session.muted).toBe(true);
  it.tell({ microphoneOff: true, soundOff: false });
  await it.session.pauseForTyping(false);
  expect(it.asked("setSystemControl")).toEqual([]);
  expect(it.session.microphoneSilent).toBe(true);
});

test("muted in the pill, then the key twice: the voice is back", async () => {
  const it = pill();
  await it.session.start({ threadId: "t" });
  await it.session.setMuted(true);
  it.tell({ microphoneOff: true, soundOff: false });
  it.tell({ microphoneOff: false, soundOff: false });
  await tick();
  expect(it.session.microphoneSilent).toBe(false);
  expect(it.asked("setVoiceMuted").at(-1)).toMatchObject({ muted: false });
});

/** Phone calls on an engine like ours: a microphone for each call, set by its id; a bare "mute" flips the selected one. */
async function phone(pc) {
  const engine = { off: {}, commands: [], answers: true };
  const control = { connect: async () => {}, disconnect() {}, invoke: async (command) => {
    engine.commands.push(command);
    const [name, id, value] = command.split(" ");
    if (name !== "appmage_mute") return "ok";
    if (!engine.answers) return "";
    engine.off[id] = value === "on";
    return `microphone ${engine.off[id] ? "off" : "on"}\n`;
  } };
  const service = new VoipService(pc.appServer, { control, database: { init: async () => {}, close() {}, saveCall() {} } });
  service.followSwitches();
  const add = (n, extra = {}) => { service.calls.set(`call-${n}`, { callId: `call-${n}`, baresipCallId: `native-${n}`, state: "ESTABLISHED", direction: "outgoing", mediaOwner: "human", held: false, ...extra }); };
  const set = (n, extra) => Object.assign(service.calls.get(`call-${n}`), extra);
  const shown = (n = 1) => service.getUiState().calls.find((call) => call.callId === `call-${n}`);
  return { service, engine, add, set, shown, settled: async () => { await tick(); await service._microphoneTurn; } };
}

test("the microphone key silences a phone call and brings it back", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1);
  pc.turn("micMute", true);
  await it.settled();
  expect(it.engine.off["native-1"]).toBe(true);
  expect(it.shown()).toMatchObject({ muted: true, soundOff: false });
  pc.turn("micMute", false);
  await it.settled();
  expect(it.engine.off["native-1"]).toBe(false);
  expect(it.shown().muted).toBe(false);
});

test("the microphone key itself: the small display, the Assistant's conversation and the phone call say the same, each time", async () => {
  const pc = computer();
  Object.assign(pc.services, { DesktopWindowService: { isSessionLocked: async () => false }, AppMageCompositorService: null });
  const talk = await conversation(pc), it = await phone(pc), keys = new LevelKeys(pc.appServer, { log: { warn() {} } });
  it.add(1);
  for (const off of [true, false, true, false]) {
    await keys.press("mic_mute");
    await it.settled();
    const display = pc.sent.filter(([, data]) => data?.level).at(-1)[1].level;
    expect([display.muted, talk.said().microphoneOff, it.shown().muted, it.engine.off["native-1"], !talk.speak()]).toEqual([off, off, off, off, off]);
  }
  await keys.press("volume_mute");
  expect([talk.said().soundOff, it.shown().soundOff, talk.speak()]).toEqual([true, true, true]);
  await talk.session.stop();
});

test("locked: two presses of the microphone key leave a muted call muted, and the Assistant's conversation too", async () => {
  const pc = computer();
  let locked = true;
  Object.assign(pc.services, { DesktopWindowService: { isSessionLocked: async () => locked }, AppMageCompositorService: null });
  const talk = await conversation(pc), it = await phone(pc), keys = new LevelKeys(pc.appServer, { log: { warn() {} } });
  // The pill hears what the server says about the switches, and has the person's own Mute.
  const mine = pill();
  await mine.session.start({ threadId: "t" });
  await mine.session.setMuted(true);
  it.add(1);
  await it.service.setMuted("call-1", true);
  for (let i = 0; i < 2; i++) {
    await keys.press("mic_mute");
    await it.settled();
    mine.tell({ microphoneOff: talk.said().microphoneOff, soundOff: false });
    await tick();
    expect([pc.is.micMute, it.shown().muted, it.engine.off["native-1"], talk.speak(), mine.session.muted]).toEqual([true, true, true, false, true]);
  }
  expect(mine.asked("setVoiceMuted").every(({ muted }) => muted)).toBe(true);
  // At the unlocked screen the key switches everything on again.
  locked = false;
  await keys.press("mic_mute");
  await it.settled();
  mine.tell({ microphoneOff: talk.said().microphoneOff, soundOff: false });
  await tick();
  expect([pc.is.micMute, it.shown().muted, talk.speak(), mine.session.muted]).toEqual([false, false, true, false]);
  await talk.session.stop();
});

test("sound off leaves the voice in a phone call, and the call says it", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1);
  pc.turn("mute", true);
  await it.settled();
  expect(it.engine.commands).toEqual([]);
  expect(it.shown()).toMatchObject({ muted: false, soundOff: true });
});

test("Unmute in the call window turns the computer's microphone on again; Mute there leaves the computer's switch alone", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1);
  pc.turn("micMute", true);
  await it.settled();
  expect(await it.service.setMuted("call-1", false)).toMatchObject({ muted: false });
  expect([pc.is.micMute, it.engine.off["native-1"]]).toEqual([false, false]);
  expect(await it.service.setMuted("call-1", true)).toMatchObject({ muted: true });
  expect([pc.is.micMute, it.engine.off["native-1"]]).toEqual([false, true]);
  // Muted there, then the key twice: on again, as the display says.
  pc.turn("micMute", true);
  pc.turn("micMute", false);
  await it.settled();
  expect([it.shown().muted, it.engine.off["native-1"]]).toEqual([false, false]);
});

test("two calls: the key silences both, and each keeps its own Mute", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1);
  await it.service.setMuted("call-1", true);
  it.set(1, { state: "HELD", held: true });
  it.add(2);
  expect([it.shown(2).muted, it.engine.off["native-2"]]).toEqual([false, undefined]);
  pc.turn("micMute", true);
  await it.settled();
  expect([it.shown(2).muted, it.engine.off["native-2"], it.engine.off["native-1"]]).toEqual([true, true, true]);
  // On again: the call being held then stays muted as it was left.
  pc.turn("micMute", false);
  await it.settled();
  expect([it.shown(2).muted, it.engine.off["native-2"], it.engine.off["native-1"]]).toEqual([false, false, true]);
  it.set(2, { state: "HELD", held: true });
  await it.service.resume("call-1");
  await it.settled();
  expect(it.shown(1).muted).toBe(true);
  await it.service.setMuted("call-1", false);
  expect([it.engine.off["native-1"], it.engine.off["native-2"]]).toEqual([false, false]);
});

test("a microphone switched off while a call is held is off from the moment it is resumed", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1, { state: "HELD", held: true });
  pc.turn("micMute", true);
  await it.settled();
  expect(it.engine.off["native-1"]).toBe(true);
});

test("without an answer from the phone engine the call says that it isn't known, not that it is muted", async () => {
  const pc = computer(), it = await phone(pc);
  it.add(1);
  it.engine.answers = false;
  await expect(it.service.setMuted("call-1", true)).rejects.toThrow();
  expect(it.shown()).toMatchObject({ muted: false, microphoneUnknown: true });
  pc.turn("micMute", true);
  await it.settled();
  expect(it.shown()).toMatchObject({ muted: false, microphoneUnknown: true });
  it.engine.answers = true;
  expect(await it.service.setMuted("call-1", true)).toMatchObject({ muted: true });
  expect(it.shown()).toMatchObject({ muted: true, microphoneUnknown: false });
});
