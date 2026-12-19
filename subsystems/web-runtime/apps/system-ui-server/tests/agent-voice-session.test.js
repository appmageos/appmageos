import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import AgentVoiceSession from "../src/server/voip/AgentVoiceSession.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function sessionFor(call, agentService = {}) {
  return new AgentVoiceSession({ appServer: {}, call, runtimeDir: "/tmp", agentService, control: { invoke: async () => "ok" }, agentId: "default", log: fakeLog() });
}

test("threadId is derived as voip-<callId>, isolating each call into its own thread", () => {
  const session = sessionFor({ callId: "abc-123" });
  assert.equal(session.threadId, "voip-abc-123");
});

test("_wireEngine accumulates only final transcript entries onto call.transcript, dropping interim partials", () => {
  const call = { callId: "c1", transcript: [] };
  const session = sessionFor(call);
  session.engine = new EventEmitter();
  session._wireEngine();

  session.engine.emit("transcript", { speaker: "user", text: "hel", isFinal: false });
  session.engine.emit("transcript", { speaker: "user", text: "hello there", isFinal: true });
  session.engine.emit("transcript", { speaker: "assistant", text: "hi, how can I help", isFinal: false });
  session.engine.emit("transcript", { speaker: "assistant", text: "hi, how can I help", isFinal: true });
  session.engine.emit("transcript", { speaker: "assistant", text: "", isFinal: true }); // empty text, must not add a blank entry

  assert.equal(call.transcript.length, 2);
  assert.deepEqual(call.transcript.map((t) => [t.speaker, t.text]), [
    ["user", "hello there"],
    ["assistant", "hi, how can I help"],
  ]);
  assert.ok(call.transcript[0].timestamp);
});

// Design defect 5: the other party talking (user_speech_start: any word, hold music, an IVR
// prompt) never cuts the Assistant off by itself; the engine's word-count barge-in rules decide,
// and their "speech_stopped" drops the audio not yet heard (defect 6).
test("user_speech_start alone never interrupts the call agent", () => {
  const session = sessionFor({ callId: "c1", transcript: [] });
  session.engine = new EventEmitter();
  session.speaking = true;
  let interrupted = false;
  session.engine.interrupt = () => { interrupted = true; };
  session._wireEngine();

  session.engine.emit("user_speech_start");
  assert.equal(interrupted, false);
  assert.equal(session.speaking, true);
});

test("speech_stopped drops the queued reply here and in the C module's FIFO", () => {
  const commands = [];
  const session = new AgentVoiceSession({ appServer: {}, call: { callId: "c1", baresipCallId: "native-1", transcript: [] }, runtimeDir: "/tmp", agentService: {}, control: { invoke: async (c) => { commands.push(c); return "ok"; } }, agentId: "default", log: fakeLog() });
  session.engine = new EventEmitter();
  session._wireEngine();
  session._txQueue = [Buffer.alloc(96000)];
  session._txQueuedBytes = 96000;
  session.speaking = true;

  session.engine.emit("speech_stopped");
  assert.equal(session._txQueue.length, 0);
  assert.equal(session._txQueuedBytes, 0);
  assert.equal(session.speaking, false);
  assert.ok(commands.includes("appmage_media_flush native-1"));
});

// Design defect 3: a session ends on takeover too, while the call goes on with the person. It
// never reports the call as finished; VoipService does that once, at the real end.
test("close() never delivers a call summary (takeover is not the end of the call)", async () => {
  const deliverCalls = [];
  const agentService = { deliverCallSummary: async (params) => { deliverCalls.push(params); } };
  const call = { callId: "c1", initiatorThreadId: "thread-abc", intent: "confirm appointment", state: "ESTABLISHED", duration: 42, transcript: [] };
  const session = sessionFor(call, agentService);

  await session.close();
  await session.close();
  assert.equal(deliverCalls.length, 0);
});
