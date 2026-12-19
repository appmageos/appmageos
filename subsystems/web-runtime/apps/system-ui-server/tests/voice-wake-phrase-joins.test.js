// 2026-12-10 default, showcase s04b (voice): "Hey, AppMage." then a pause, then "Start a ten minute timer on desk."
// The wake phrase was sent as a turn of its own (its hints were AppMage account sign-in), the request joined it as a
// steer with no hints, and the reply was "I don't have a clock app available to start a timer." A wake phrase on its
// own now waits for what follows and goes with it as one turn; a leading wake phrase is not what the turn is routed by.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = quiet;
  let callbacks = null;
  const sent = [];
  const conn = { sendAudio() {}, close() {}, finalize() { return true; } };
  engine._processTurn = (text) => { sent.push(text); };
  engine.aiInfManager = { async startLiveTranscription(_model, opts) { callbacks = opts.callbacks; return conn; } };
  return { engine, sent, cb: () => callbacks, open: () => engine._openSTT() };
}

test("a wake phrase said on its own waits for the request and goes with it as one turn", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Hey, AppMage.", isFinal: true, speechFinal: true });
  await tick(1200);
  assert.deepEqual(sent, [], "not sent on its own");
  cb().onTranscript({ text: "Start a ten minute timer on desk.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent, ["Hey, AppMage. Start a ten minute timer on desk."]);
  engine.isStopped = true;
});

test("a wake phrase with nothing after it is still answered", async () => {
  const { engine, sent, cb, open } = rig();
  engine.wakeHoldMs = 150;
  await open();
  cb().onTranscript({ text: "Hey AppMage", isFinal: true, speechFinal: true });
  await tick(300);
  assert.deepEqual(sent, ["Hey AppMage"]);
  engine.isStopped = true;
});

test("wake phrases are told from requests", async () => {
  const { isWakeOnly, withoutWakePhrase } = await import("../src/server/core/voice/wakePhrase.js");
  for (const t of ["Hey, AppMage.", "hey app mage", "OK AppMage!", "Hey Assistant.", "Hey Avatar", "AppMage?"]) assert.equal(isWakeOnly(t), true, t);
  for (const t of ["Hey, AppMage. Set a timer.", "Open the assistant settings", "Assistant, open Files", "hey", ""]) assert.equal(isWakeOnly(t), false, t);
  assert.equal(withoutWakePhrase("Hey, AppMage. Start a ten minute timer on desk."), "Start a ten minute timer on desk.");
  assert.equal(withoutWakePhrase("Hey Avatar, what's the time?"), "what's the time?");
  assert.equal(withoutWakePhrase("Open my AppMage account"), "Open my AppMage account");
  assert.equal(withoutWakePhrase("Hey, AppMage."), "Hey, AppMage.", "a wake phrase alone is left as said");
});

test("a wake phrase gets no hints of its own and does not route the request after it", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  assert.equal(await svc._storedTurnContext([], "Hey, AppMage.", { profile: PROFILES.voice }), null);
  const both = await svc._storedTurnContext([], "Hey, AppMage. Start a ten minute timer on desk.", { profile: PROFILES.voice });
  assert.ok(both?.ids?.includes("cmd:agent triggers create"), JSON.stringify(both?.ids));
  assert.ok(!both.ids.some((id) => /AppMageAccount/u.test(id)), JSON.stringify(both.ids));
});

// 2026-12-10 s04b take 3: the STT wrote "Hey, Amage.", which was not seen as the wake phrase and was
// answered on its own ("Hi! What can I do for you?") before the request came.
test("a greeting with a near miss of the name is a wake phrase too", async () => {
  const { isWakeOnly, withoutWakePhrase } = await import("../src/server/core/voice/wakePhrase.js");
  for (const t of ["Hey, Amage.", "Hey Apmage", "Hi, App Made!", "OK, Asistant.", "Hey Avtar"]) assert.equal(isWakeOnly(t), true, t);
  for (const t of ["Hey, Adam.", "Hey, image", "Hey there", "Hello", "Hey, how are you?", "Amage."]) assert.equal(isWakeOnly(t), false, t);
  assert.equal(withoutWakePhrase("Hey, Amage. Start a ten minute timer on my desktop clock."), "Start a ten minute timer on my desktop clock.");
});

test("an utterance of only a near-miss wake phrase waits for the request", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Hey, Amage.", isFinal: true, speechFinal: true });
  await tick(1200);
  assert.deepEqual(sent, []);
  cb().onTranscript({ text: "Start a ten minute timer on my desktop clock.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent, ["Hey, Amage. Start a ten minute timer on my desktop clock."]);
  engine.isStopped = true;
});
