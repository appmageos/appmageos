// A voice barge-in stops the speech only; what the user then says steers the running
// turn; only an explicit "stop" ends it. On the old engine any barge-in aborted the whole turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine, isStopUtterance } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** An engine with fake TTS (one chunk per text pushed) and a fake agent whose turn the test drives. */
function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.threadId = "avatar-live";
  engine.log = { info() {}, warn() {}, error() {} };
  const audio = [];
  engine.on("audio_chunk", (pcm) => audio.push(Buffer.from(pcm).toString()));
  engine.aiInfManager = {
    async *streamSpeech(model, queue) {
      for await (const text of queue) yield Buffer.from(text);
    },
  };
  const agent = { steers: [], turn: null };
  engine.agentService = {
    converse: (threadId, text, options) => new Promise((resolve, reject) => {
      agent.turn = { options, resolve, reject };
      options.controller.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
    steerVoice: (threadId, text) => { agent.steers.push(text); return true; },
    takeVoiceEndRequest: () => null,
  };
  return { engine, audio, agent };
}

test("barge-in stops the speech, the turn keeps working, and the utterance steers it", async () => {
  const { engine, audio, agent } = rig();
  const done = engine._processTurn("check my disks");
  await tick();
  agent.turn.options.onTextDelta("Checking the first disk. ");
  await tick();
  assert.deepEqual(audio, ["Checking the first disk. "]);
  assert.equal(engine.botSpeaking, true);

  engine.stopSpeaking(); // barge-in (VAD)
  assert.equal(engine.botSpeaking, false);
  assert.equal(agent.turn.options.controller.signal.aborted, false, "the work is not aborted");
  agent.turn.options.onTextDelta("Lots of detail nobody hears. ");
  await tick();
  assert.equal(audio.length, 1, "nothing is spoken while the user talks");

  engine.pendingUserText = "also check the USB stick";
  engine._flushUserTurn();
  assert.deepEqual(agent.steers, ["also check the USB stick"]);
  agent.turn.options.onTextDelta("Including the USB stick: all healthy.");
  await tick();
  assert.equal(audio.at(-1), "Including the USB stick: all healthy.", "the answer to the steer is spoken");
  agent.turn.resolve({ type: "message" });
  await done;
});

test("an explicit 'stop' ends the turn", async () => {
  const { engine, agent } = rig();
  const done = engine._processTurn("write me a long story");
  await tick();
  agent.turn.options.onTextDelta("Once upon a time. ");
  await tick();
  engine.stopSpeaking();
  engine.pendingUserText = "okay stop";
  engine._flushUserTurn();
  assert.equal(agent.turn.options.controller.signal.aborted, true);
  assert.deepEqual(agent.steers, []);
  await done;
});

test("isStopUtterance: stop words end the turn, corrections do not", () => {
  for (const t of ["stop", "Stop!", "okay stop", "cancel that", "never mind", "nevermind", "forget it", "please stop now", "that's enough"]) assert.equal(isStopUtterance(t), true, t);
  for (const t of ["stop the music after this song", "don't stop", "also check the logs", "use the other folder", "cancel my 3pm meeting", ""]) assert.equal(isStopUtterance(t), false, t);
});

test("a barge-in with no words (a noise) only pauses the speech: it resumes for the rest of the answer", async () => {
  const { engine, audio, agent } = rig();
  const done = engine._processTurn("read me the forecast");
  await tick();
  agent.turn.options.onTextDelta("Sunny today. ");
  await tick();
  engine.stopSpeaking();
  await tick(2700);
  agent.turn.options.onTextDelta("Rain tomorrow.");
  await tick();
  assert.equal(audio.at(-1), "Rain tomorrow.");
  agent.turn.resolve({ type: "message" });
  await done;
});

test("heardPrefix: what was heard after N ms of playback, on a word boundary", async () => {
  const { heardPrefix } = await import("../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js");
  const text = "DNS resolution starts in your browser cache and then asks the resolver.";
  assert.equal(heardPrefix(text, 0), "");
  assert.equal(heardPrefix(text, 1000), "DNS");
  assert.equal(heardPrefix(text, 60_000), text);
});

test("a reply cut short and followed by a new turn: the model is told what was heard", async () => {
  const { engine, agent } = rig();
  engine.agentService.steerVoice = () => false; // the loop already finished; only speech was left
  const first = engine._processTurn("explain DNS");
  await tick();
  agent.turn.options.onTextDelta("DNS resolution starts in your browser cache and then asks the resolver, which asks the root servers.");
  agent.turn.resolve({ type: "message" });
  await tick(1100);
  engine.stopSpeaking();
  await first;
  engine.pendingUserText = "make it shorter";
  engine._flushUserTurn();
  await tick();
  const cut = agent.turn.options.voiceCut;
  assert.ok(cut, "the next turn carries what was heard");
  assert.ok(cut.heard.length > 0 && cut.heard.length < 40, cut.heard);
  agent.turn.resolve({ type: "message" });
});
