// On a voice call the Assistant talks like it is on a call, can put things on the
// user's card instead of reading them out (show), and can end the call itself (end_voice) --
// only after its goodbye has been spoken.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { normalizeShowItem } from "../src/server/ai/tools/AgentToolRegistry.js";
import { VOICE_GUIDE, TEXT_GUIDE } from "../src/server/ai/prompts/AgentPrompts.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
function loop() {
  const emitted = [];
  const l = new AgentToolLoop({ getService: async () => null, io: { emit: (e, d) => emitted.push([e, d]) } }, { chat: async () => ({}) }, log);
  l.toolRegistry.appServer = { getService: async () => null, io: { emit: (e, d) => emitted.push([e, d]) } };
  return { l, emitted };
}

// Every agent has the one os tool; grants decide who can end or show on a card.
test("voice end and voice show are available only during a voice call", async () => {
  const { l } = loop();
  const can = async (threadId, voiceMode, cmd) => {
    const offered = await l._offeredTools(l._scopeFor(threadId, "/tmp", voiceMode));
    assert.deepEqual(offered.tools.map((t) => t.function.name), ["os"]);
    const out = await l.commands.resolve({ cmd, args: cmd === "voice end" ? { goodbye: "bye" } : { title: "x", kind: "text", text: "y" } }, { grants: offered.profile.grants });
    return Boolean(out.ops) && out.ops.every((op) => offered.allowsOperation(op.tool));
  };
  for (const cmd of ["voice end", "voice show"]) {
    assert.ok(await can("t1", true, cmd), `${cmd} on a voice call`);
    assert.ok(!(await can("t1", false, cmd)), `${cmd} not in a typed conversation`);
    assert.ok(!(await can("voip-call-1", true, cmd)), `${cmd}: a phone call's other party has no card`);
  }
});

test("end_voice asks the engine to close the call once; refused in a typed conversation", async () => {
  const { l } = loop();
  const voice = l._scopeFor("t1", "/tmp", true);
  const out = await l.toolRegistry.execute("end_voice", { reason: "user said bye" }, voice);
  assert.equal(out.ok, true);
  assert.deepEqual(l.takeVoiceEndRequest("t1"), { reason: "user said bye" });
  assert.equal(l.takeVoiceEndRequest("t1"), null, "read once");
  const typed = l._scopeFor("t2", "/tmp", false);
  assert.equal((await l.toolRegistry.execute("end_voice", {}, typed)).ok, false);
});

test("end_voice through the tool loop reaches the voice engine", async () => {
  const { l } = loop();
  const scope = l._scopeFor("t1", "/tmp", true);
  const out = await l._executeInterruptible("t1", "end_voice", { reason: "done" }, scope, null);
  assert.equal((out.result ?? out).ok, true);
  assert.deepEqual(l.takeVoiceEndRequest("t1"), { reason: "done" }, "the hang-up request is not lost on the tool's scope copy");
});

test("show puts a bounded item on the card and tells the model not to read it out", async () => {
  const { l, emitted } = loop();
  const scope = l._scopeFor("t1", "/tmp", true);
  scope.turnStartedAt = 1234;
  const out = await l.toolRegistry.execute("show", { title: "Options", kind: "list", items: ["A", "B", "C"] }, scope);
  assert.equal(out.ok, true);
  assert.match(out.note, /do not read it all out/u);
  const [event, data] = emitted.find(([e]) => e === "agent:voice-show");
  assert.equal(event, "agent:voice-show");
  assert.deepEqual([data.threadId, data.item.kind, data.item.items], ["t1", "list", ["A", "B", "C"]]);
  // The pill keeps a card only while nothing new was said after its turn began.
  assert.equal(data.turnStartedAt, 1234);
  assert.match(normalizeShowItem({ title: "x", kind: "link", url: "http://example.org" }).error, /https/u);
  assert.match(normalizeShowItem({ title: "x", kind: "file", path: "rel/path" }).error, /absolute/u);
  assert.equal(normalizeShowItem({ title: "x", kind: "list", items: Array.from({ length: 30 }, (_, i) => `i${i}`) }).items.length, 12);
  assert.equal(normalizeShowItem({ title: "t", kind: "table", rows: [["a", "b"]] }).error, "table needs a header row and at least one row.");
});

test("the voice prompt tells the model it is on a call", () => {
  for (const words of [/voice call/u, /no markdown/u, /voice show/u, /voice end/u, /never by voice/u, /agent spawn/u]) assert.match(VOICE_GUIDE, words);
});

test("a hang-up after the goodbye waits for the queued audio", async () => {
  const session = Object.create(PipeWireVoiceSession.prototype);
  session.engine = new EventEmitter();
  session.log = log;
  session._emitClient = () => {};
  session._emitStatus = () => {};
  session._emitVoiceLevel = () => {};
  let stoppedAt = null;
  session.stop = async (reason) => { stoppedAt = { at: Date.now(), reason }; };
  session._wireEngine();
  session.playbackQueuedUntil = Date.now() + 300;
  const started = Date.now();
  session.engine.emit("hangup", { afterPlayback: true, reason: "assistant-ended" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stoppedAt, null, "still speaking");
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(stoppedAt.reason, "assistant-ended");
  assert.ok(stoppedAt.at - started >= 650);
});

test("working in apps: commands by default, the visible UI when asked or watched", () => {
  for (const words of [/app commands/u, /visible UI/u, /ui arrange/u]) assert.match(TEXT_GUIDE, words);
});

// 2026-12-04: a goodbye took two model calls (end_voice, then the words), about ten seconds more.
test("end_voice speaks its goodbye and ends the turn in one model call", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  let calls = 0;
  const inference = { async *streamChat() { calls++; yield { type: "tool_call_start", index: 0, callId: "c1", toolName: "os" }; yield { type: "tool_call_delta", index: 0, argumentChunk: JSON.stringify({ cmd: "voice end", args: { goodbye: "Talk soon." } }) }; yield { type: "done" }; }, chat: async () => { calls++; return { message: { role: "assistant", content: "extra" } }; } };
  const l = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  const spoken = [];
  const outcome = await l.startTurn({ threadId: "t-bye", voiceMode: true, config: { provider: "x", model: "m" }, history: [], homeDir: fs.mkdtempSync(`${os.tmpdir()}/bye-`), onTextDelta: (t) => spoken.push(t) }, "you can close the window");
  assert.equal(calls, 1, "no second model call");
  assert.equal(outcome.message.content, "Talk soon.");
  assert.deepEqual(spoken, ["Talk soon."]);
  assert.deepEqual(l.takeVoiceEndRequest("t-bye"), { reason: "" });
});

// 2026-12-04: the voice probe's web fetch put an approval in front of the user.
test("a voice probe and the agents it starts never route an approval to the user", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = Object.create(AIAgentService.prototype);
  let routed = 0;
  svc._approvalRouter = () => ({ request: async () => { routed += 1; } });
  assert.equal(await svc._routeApproval("voice-probe-1-day", { id: "a1", toolName: "web_fetch" }), false);
  assert.equal(await svc._routeApproval("subagent-sa-1", { id: "a2", toolName: "web_fetch" }, { rootThreadId: "voice-probe-1-day" }), false);
  assert.equal(await svc._routeApproval("text-probe-1-files", { id: "a3", toolName: "web_fetch" }), false, "text probes never reach the user either");
  assert.equal(routed, 0);
  assert.equal(await svc._routeApproval("thread-1", { id: "a3", toolName: "web_fetch" }), true, "real conversations still ask");
  assert.equal(routed, 1);
});
