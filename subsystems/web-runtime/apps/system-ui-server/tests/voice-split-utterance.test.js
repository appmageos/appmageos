// 2026-12-10 test VM, showcase s04b: "Hey AppMage", then "Open my Downloads folder." as one line with no
// pause in it, became two turns: "Open" (the Assistant: "Open what?") and "my downloads folder."; "Start
// a ten minute timer..." split the same way. The UtteranceEnd for the wake phrase arrived as the first
// word of the request was heard, so that word was finalised and sent alone. Now an UtteranceEnd about
// earlier words does not end the words being said, a one-word request waits for the rest, and words
// that go on soon after a fragment was sent take it back (its reply stopped) and go with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine, isFragment } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = quiet;
  let callbacks = null;
  const sent = [];
  const finalized = [];
  const conn = { sendAudio() {}, close() {}, finalize() { finalized.push(Date.now()); return true; } };
  engine._processTurn = (text) => {
    engine.interrupt();
    engine._turnToken = (engine._turnToken || 0) + 1;
    engine._turnActive = true;
    engine.currentTurnController = new AbortController();
    sent.push({ text, signal: engine.currentTurnController.signal });
  };
  engine.aiInfManager = { async startLiveTranscription(_model, opts) { callbacks = opts.callbacks; return conn; } };
  return { engine, sent, finalized, cb: () => callbacks, open: () => engine._openSTT() };
}

test("the UtteranceEnd for the wake phrase does not cut off the request being said", async () => {
  const { engine, sent, finalized, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Hey, AppMage.", isFinal: true, speechFinal: true, start: 0.2, duration: 1.0 });
  cb().onTranscript({ text: "Open", isFinal: false, start: 2.35, duration: 0.3 });
  cb().onUtteranceEnd({ lastWordEnd: 1.15 });
  await tick(500);
  assert.deepEqual(finalized, [], "the words being said now are not finalised");
  cb().onTranscript({ text: "Open my Downloads", isFinal: false, start: 2.35, duration: 0.9 });
  cb().onTranscript({ text: "Open my Downloads folder.", isFinal: true, speechFinal: true, start: 2.35, duration: 1.4 });
  assert.deepEqual(sent.map((s) => s.text), ["Hey, AppMage. Open my Downloads folder."]);
  engine.isStopped = true;
});

test("an UtteranceEnd about the words being said still ends them", async () => {
  const { engine, sent, finalized, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "What time is it", isFinal: false, start: 0.5, duration: 1.0 });
  cb().onUtteranceEnd({ lastWordEnd: 1.5 });
  assert.equal(finalized.length, 1, "asked for the final result");
  cb().onTranscript({ text: "What time is it?", isFinal: true, fromFinalize: true, start: 0.5, duration: 1.0 });
  assert.deepEqual(sent.map((s) => s.text), ["What time is it?"]);
  engine.isStopped = true;
});

test("a one-word request waits for the rest", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Open.", isFinal: true, speechFinal: true, start: 0.2, duration: 0.3 });
  await tick(400);
  assert.deepEqual(sent, [], "not sent on its own");
  cb().onTranscript({ text: "My Downloads folder.", isFinal: true, speechFinal: true, start: 1.1, duration: 0.9 });
  assert.deepEqual(sent.map((s) => s.text), ["Open. My Downloads folder."]);
  engine.isStopped = true;
});

test("words soon after a fragment was sent take it back and go with it; its reply is stopped", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Open.", isFinal: true, speechFinal: true, start: 0.2, duration: 0.3 });
  await tick(1700); // the hold ran out: "Open." went as a turn
  assert.deepEqual(sent.map((s) => s.text), ["Open."]);
  cb().onTranscript({ text: "my Downloads", isFinal: false, start: 2.3, duration: 0.6 });
  assert.equal(sent[0].signal.aborted, true, "the fragment's turn (\"Open what?\") is stopped");
  cb().onTranscript({ text: "my Downloads folder.", isFinal: true, speechFinal: true, start: 2.3, duration: 0.9 });
  assert.deepEqual(sent.map((s) => s.text), ["Open.", "Open. my Downloads folder."]);
  engine.isStopped = true;
});

test("whole one-word answers go at once, and a long pause starts a new turn", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Yes.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map((s) => s.text), ["Yes."]);
  cb().onTranscript({ text: "Next.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map((s) => s.text), ["Yes.", "Next."]);
  assert.equal(sent[0].signal.aborted, true, "a new turn replaces the last one as before");
  for (const t of ["Open.", "Start", "Hey, AppMage. Open."]) assert.equal(isFragment(t), true, t);
  for (const t of ["Yes.", "Stop", "Thanks!", "Answer.", "Next.", "Hey AppMage", "Open my Downloads folder.", ""]) assert.equal(isFragment(t), false, t);
  engine.isStopped = true;
});

// 2026-12-10 default s05 (journal): "...Remind me tomorrow at nine to send the deck." came final
// without an end of speech at 16:27:59.416, was sent 1.0 s later as a turn, and the interim "And
// tell me the weather for the weekend." arrived 1.1 s after that and only steered it.
test("a final piece without an end of speech waits longer than the STT's interim cadence", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Add lunch with Priya on Friday at one to my calendar. Remind me tomorrow at nine to send the deck.", isFinal: true, speechFinal: false, start: 0, duration: 7.5 });
  await tick(2100);
  assert.deepEqual(sent, [], "not sent while the person may still be talking");
  cb().onTranscript({ text: "And tell me the weather for the weekend.", isFinal: false, start: 8.2, duration: 2 });
  cb().onTranscript({ text: "And tell me the weather for the weekend.", isFinal: true, speechFinal: true, start: 8.2, duration: 2 });
  assert.deepEqual(sent.map((s) => s.text), ["Add lunch with Priya on Friday at one to my calendar. Remind me tomorrow at nine to send the deck. And tell me the weather for the weekend."]);
  engine.isStopped = true;
});

test("\"and ...\" soon after a turn was sent, before its reply is heard, joins it and stops it", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Remind me tomorrow at nine to send the deck.", isFinal: true, speechFinal: true });
  assert.equal(sent.length, 1);
  cb().onTranscript({ text: "And tell me the weather", isFinal: false });
  assert.equal(sent[0].signal.aborted, true, "the first turn's reply is not said");
  cb().onTranscript({ text: "And tell me the weather for the weekend.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map((s) => s.text), ["Remind me tomorrow at nine to send the deck.", "Remind me tomorrow at nine to send the deck. And tell me the weather for the weekend."]);
  engine.isStopped = true;
});

test("\"and ...\" after the reply was heard is a follow-up of its own", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "What's the weather today?", isFinal: true, speechFinal: true });
  engine._turn = { spokenChars: 30, signal: sent[0].signal }; // its answer was said
  engine.agentService = { steerVoice: () => false };
  cb().onTranscript({ text: "And tomorrow?", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map((s) => s.text), ["What's the weather today?", "And tomorrow?"]);
  assert.equal(sent[0].signal.aborted, true, "a new turn replaces the last one as before");
  engine.isStopped = true;
});

test("local punctuation at an unfinished request keeps the next phrase in the same turn", async () => {
  const { engine, sent, cb, open } = rig();
  assert.equal(engine._needsContinuation("Set a timer for."), false);
  engine.localSpeech = {};
  await open();
  for (const text of ["Turn Bluetooth on.", "Set a timer for five minutes.", "Stop.", "Show me."]) {
    assert.equal(engine._needsContinuation(text), false, text);
  }
  for (const text of ["Start a call with.", "Set the volume to."]) {
    assert.equal(engine._needsContinuation(text), true, text);
  }
  cb().onTranscript({ text: "Set a timer for.", isFinal: true, speechFinal: true });
  cb().onUtteranceEnd({});
  await tick(800);
  assert.equal(sent.length, 0);
  cb().onTranscript({ text: "Five minutes.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map(s => s.text), ["Set a timer for. Five minutes."]);
  engine.isStopped = true;
});

test("local follow-up can take back only an unheard turn before tool dispatch", async () => {
  for (const mode of ["join", "tool", "heard", "stop", "late", "completed"]) {
    const engine = new CustomRealtimeVoiceEngine({}, {});
    engine.log = quiet;
    engine.localSpeech = {};
    engine._openSpeech = () => {};
    let activity;
    engine.agentService = { converse: (_id, _input, options) => new Promise(resolve => {
      activity = options.onToolActivity;
      options.controller.signal.addEventListener("abort", () => resolve({ type: "aborted" }), { once: true });
    }) };
    engine.pendingUserText = "Start a video call.";
    engine._flushUserTurn();
    if (mode === "tool") activity({ phase: "started", toolName: "os", args: {} });
    if (mode === "heard") engine._turn.audioStartedAt = Date.now();
    if (mode === "late") engine._lastSent.at -= 1500;
    if (mode === "completed") engine._turnActive = false;
    engine._resumeFragment(mode === "stop" ? "Please stop." : "With Alex.");
    assert.equal(engine.pendingUserText, mode === "join" ? "Start a video call" : "", mode);
    engine.interrupt();
    await engine.turnDone;
  }
});

test("a local stop does not become part of an unfinished request", async () => {
  const { engine, sent, cb, open } = rig();
  engine.localSpeech = {};
  await open();
  cb().onTranscript({ text: "Set a timer for.", isFinal: true, speechFinal: true });
  cb().onTranscript({ text: "Please", isFinal: false });
  cb().onTranscript({ text: "Please stop.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map(s => s.text), ["Please stop."]);
  engine.isStopped = true;
});
