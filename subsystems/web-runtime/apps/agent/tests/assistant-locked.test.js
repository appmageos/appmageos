// The Assistant's surfaces when the screen locks: the pill goes at once, a dictation stops and waits.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentComposer } from "../src/client/components/AgentComposer.js";
import { AssistantVoiceSession } from "../src/client/components/voiceSession.js";
import { AssistantVoiceOverlay } from "../src/client/components/AssistantVoiceOverlay.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a dictation stops at the lock; what was said is sent for writing only after unlocking", async () => {
  const sent = [], added = [];
  const composer = Object.assign(Object.create(AgentComposer.prototype), {
    _recording: true, _chunks: [new Blob(["said"])], place: "p", host: { t: (text) => text }, micBtn: {},
    callbacks: { onTranscribe: async (blob) => { sent.push(blob); return "said"; } }, _addTo: (place, what) => added.push([place, what.text]),
  });
  composer._mediaRecorder = { stop: () => { composer._recording = false; void composer._finishRecording(); } };
  composer.onSessionLock(true);
  await tick();
  assert.equal(composer._recording, false);
  assert.equal(sent.length, 0);
  composer.onSessionLock(false);
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(added, [["p", "said"]]);
});

test("the end of the conversation carries its reason, and the pill goes at once for a lock", async () => {
  const listeners = new Map(), ended = [];
  const session = new AssistantVoiceSession({ client: { on: (name, run) => listeners.set(name, run) }, onEnded: (reason) => ended.push(reason) });
  assert.ok(session.client);
  listeners.get("stop")("session-locked");
  assert.deepEqual(ended, ["session-locked"]);
  const gone = [];
  const pill = Object.assign(Object.create(AssistantVoiceOverlay.prototype), { view: "pill", island: null, _retract: async (how) => { gone.push(how); }, _scheduleRetract: () => gone.push("later") });
  pill._afterVoiceEnded("session-locked");
  pill._afterVoiceEnded("stopped");
  assert.deepEqual(gone, [{ instant: true }, "later"]);
});

test("a microphone that opens after the lock is closed again, also when the screen is unlocked by then", async (t) => {
  const before = { media: Object.getOwnPropertyDescriptor(navigator, "mediaDevices"), recorder: globalThis.MediaRecorder };
  t.after(() => { if (before.media) Object.defineProperty(navigator, "mediaDevices", before.media); else delete navigator.mediaDevices; globalThis.MediaRecorder = before.recorder; });
  let open, asked = 0, recorders = 0;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { asked += 1; return new Promise((resolve) => { open = resolve; }); } } });
  globalThis.MediaRecorder = class { static isTypeSupported() { return true; } constructor() { recorders += 1; } addEventListener() {} start() {} stop() {} };
  const composer = Object.assign(Object.create(AgentComposer.prototype), { place: "p", host: { t: (text) => text }, micBtn: { classList: { add() {}, remove() {} } }, callbacks: {} });
  const press = async (...locks) => {
    let closed = 0;
    const pressed = composer._toggleRecording();
    for (const locked of locks) composer.onSessionLock(locked);
    open({ getTracks: () => [{ stop: () => { closed += 1; } }] });
    await pressed;
    return closed;
  };
  assert.equal(await press(true), 1);
  await composer._toggleRecording(); // behind the lock nothing is even asked for
  assert.equal(asked, 1);
  composer.onSessionLock(false);
  assert.equal(await press(true, false), 1);
  assert.equal(recorders, 0);
  assert.equal(await press(), 0);
  assert.equal(recorders, 1);
  assert.equal(composer._recording, true);
});
