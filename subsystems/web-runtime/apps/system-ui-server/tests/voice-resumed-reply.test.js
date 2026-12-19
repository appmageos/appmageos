// s05 (2026-12-09 default VM): on a voice call, "move my 3pm, tell Priya, and play some focus music"
// paused on its calendar approval; the card was answered on screen and the rest of the turn ran,
// but its reply was never said and the voice card stayed on "Let me check your calendar...".
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.threadId = "avatar-live";
  engine.log = { info() {}, warn() {}, error() {}, debug() {} };
  const audio = [], captions = [];
  engine.on("audio_chunk", (pcm) => audio.push(Buffer.from(pcm).toString()));
  engine.on("transcript", (t) => { if (t.speaker === "assistant" && t.isFinal) captions.push(t.text); });
  engine.aiInfManager = { async *streamSpeech(model, queue) { for await (const text of queue) yield Buffer.from(text); } };
  const agent = { turn: null };
  engine.agentService = {
    converse: (threadId, text, options) => new Promise((resolve) => { agent.turn = { options, resolve }; }),
    takeVoiceEndRequest: () => null,
  };
  return { engine, audio, captions, agent };
}

test("regression s05: a reply finished after its approval is said on the call and captioned", async () => {
  const { engine, audio, captions } = rig();
  engine.deliverReply("Your 3 PM is now tomorrow, Priya has a message, and focus music is playing.");
  await tick(20);
  assert.deepEqual(audio, ["Your 3 PM is now tomorrow, Priya has a message, and focus music is playing."]);
  assert.deepEqual(captions, ["Your 3 PM is now tomorrow, Priya has a message, and focus music is playing."]);
  assert.equal(engine._turnActive, false);
});

test("while the person's next turn runs, the finished reply waits and is said after it", async () => {
  const { engine, audio, agent } = rig();
  const running = engine._processTurn("what's next today");
  await tick();
  engine.deliverReply("Your meeting moved to tomorrow.");
  await tick();
  assert.deepEqual(audio, [], "never over a turn in progress");
  agent.turn.options.onTextDelta("Nothing else today.");
  agent.turn.resolve({ type: "message" });
  await running;
  await tick(20);
  assert.deepEqual(audio, ["Nothing else today.", "Your meeting moved to tomorrow."]);
});

test("regression s05 service: an approval answered on screen hands the resumed reply to the live call", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  const said = [];
  svc.toolLoop = { pendingApprovals: new Map(), resumeApproval: async () => ({ type: "message", message: { role: "assistant", content: "Moved, told Priya, music on." } }) };
  svc._handleLoopOutcome = async (threadId, store, outcome) => ({ type: "message", message: outcome.message });
  svc._voiceEngineFor = async () => ({ deliverReply: (text) => said.push(text) });
  svc.getAgentConfig = async () => ({});
  svc._storeForCurrentUser = () => ({});
  svc._traceTurn = () => {};
  svc._activeControllers = new Map();
  svc.permissionService = null;
  await svc._resumeToolApprovalNow("avatar-live", "ap-1", true, {});
  assert.deepEqual(said, ["Moved, told Priya, music on."]);
});
