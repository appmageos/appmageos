// Steering -- a message sent while a turn is running joins that turn at its next
// step; Interrupt now cancels only the tool in progress. On the old code there was no way
// to reach a running turn at all.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

// The server always has open connections; here the only thing pending can be the loop's own unreferenced
// timer, and Node ends a file with nothing else to wait for before that timer fires.
const awake = setInterval(() => {}, 1000);
after(() => clearInterval(awake));

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const toolCall = (id, name = "slow_tool") => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: "{}" } }] } });
const answer = (text) => ({ message: { role: "assistant", content: text } });

/** A loop whose model replies come from `script` (one per model call) and whose single
 * tool finishes only when the test releases it. */
function harness(script) {
  const seen = [];
  let release = null;
  let toolSignal = null;
  const inference = {
    chat: async (provider, model, messages) => {
      seen.push(messages.map((m) => `${m.role}:${m.content ?? "(tool call)"}`));
      return script.shift();
    },
  };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, inference, quiet);
  loop._platformBootstrap = async () => "";
  loop._decide = () => ({ decision: "allow", source: "test" });
  loop.toolRegistry = {
    settle: (_tool, args) => args,
    getToolDefinitions: () => [],
    describeAction: () => "slow tool",
    formatInput: () => "",
    formatOutput: () => "",
    auditArgs: () => ({}),
    checkExclusion: () => ({ excluded: false }),
    execute: (name, args, scope) => new Promise((resolve) => { toolSignal = scope.signal; release = () => resolve({ ok: true }); }),
  };
  return { loop, seen, release: () => release?.(), toolSignal: () => toolSignal };
}

const ctx = (extra = {}) => ({ threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/tmp", ...extra });

test("a steer sent during a tool step reaches the model on its next call, and is reported for storage", async () => {
  const h = harness([toolCall("c1"), answer("used the other folder")]);
  const delivered = [];
  const turn = h.loop.startTurn(ctx({ onSteer: (s) => delivered.push(s) }), "list the files");
  await tick(); await tick();
  assert.equal(h.loop.runState("t1").phase, "tool");
  assert.equal(h.loop.steer("t1", "actually use ~/Projects"), true);
  h.release();
  const outcome = await turn;
  assert.equal(outcome.message.content, "used the other folder");
  assert.deepEqual(h.seen[1].slice(-1), ["user:actually use ~/Projects"]);
  assert.deepEqual(delivered.map((s) => [s.text, Boolean(s.late)]), [["actually use ~/Projects", false]]);
});

test("a steer that arrives while the final answer is being written keeps the turn going", async () => {
  let steerNow;
  const h = harness([]);
  const replies = [answer("first draft"), answer("revised with the steer")];
  h.loop.inference.chat = async (p, m, messages) => {
    h.seen.push(messages.map((x) => `${x.role}:${x.content}`));
    if (h.seen.length === 1) steerNow();
    return replies.shift();
  };
  steerNow = () => h.loop.steer("t1", "make it shorter");
  const outcome = await h.loop.startTurn(ctx(), "write a summary");
  assert.equal(outcome.message.content, "revised with the steer");
  assert.deepEqual(h.seen[1].slice(-2), ["assistant:first draft", "user:make it shorter"]);
});

test("no running turn: steer refuses, so the caller runs a normal turn", () => {
  const h = harness([]);
  assert.equal(h.loop.steer("t1", "hello"), false);
});

test("Interrupt now cancels only the tool; the turn continues and sees it was interrupted", async () => {
  const h = harness([toolCall("c1", "run_shell_command"), answer("ok, stopped that and moved on")]);
  const turn = h.loop.startTurn(ctx(), "run the slow thing");
  await tick(); await tick();
  assert.equal(h.loop.interruptTool("t1"), true);
  assert.equal(h.toolSignal().aborted, true, "the tool is told to stop (shell kills its process group)");
  const outcome = await turn;
  assert.equal(outcome.message.content, "ok, stopped that and moved on");
  assert.match(h.seen[1].find((m) => m.startsWith("tool:")), /interrupted/u);
});

test("service: steer while running returns 'steered'; a late steer runs as the next turn; stored steers are marked", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc.toolLoop = { steer: (threadId) => threadId === "busy", runState: () => ({ phase: "tool" }) };
  svc._storeForCurrentUser = () => ({});
  svc._inboxRestore = Promise.resolve();
  assert.equal((await svc.converse("busy", "change plan", { steer: true })).type, "steered");

  const appended = [];
  const conversed = [];
  svc.converse = async (threadId, text) => { conversed.push([threadId, text]); return { type: "message" }; };
  const handler = svc._steerHandler("t1", { append: async (threadId, messages) => appended.push(...messages) });
  handler({ text: "in time", at: 1 });
  handler({ text: "too late", at: 2, late: true });
  await tick();
  assert.deepEqual(appended.map((m) => [m.content, m.steered]), [["in time", true]]);
  assert.deepEqual(conversed, [["t1", "too late"]]);
});

test("A steer sent while the turn is still preparing joins it at the first step", async () => {
  const { loop, seen } = harness([answer("Using Downloads.")]);
  loop.beginTurn("t1");
  assert.equal(loop.steer("t1", "Actually, use Downloads."), true, "accepted before the loop starts");
  const late = [];
  const result = await loop.startTurn(ctx(), "List Documents");
  loop.endTurn("t1", (s) => late.push(s));
  assert.equal(result.message.content, "Using Downloads.");
  assert.ok(seen[0].some((line) => line === "user:Actually, use Downloads."), "the first model call already has it");
  assert.equal(late.length, 0);
});

test("Steers a preparing turn never ran are handed back to run next", () => {
  const { loop } = harness([]);
  loop.beginTurn("t1");
  loop.steer("t1", "and then this");
  const late = [];
  loop.endTurn("t1", (s) => late.push(s));
  assert.deepEqual(late.map((s) => [s.text, s.late]), [["and then this", true]]);
  assert.equal(loop.steer("t1", "after"), false, "nothing running any more");
});

test("Stop keeps an undelivered steer (it runs next); Stop all drops it", async () => {
  const { loop } = harness([]);
  loop.beginTurn("t1");
  loop.steer("t1", "make it rhyme");
  const kept = [];
  loop.endTurn("t1", (s) => kept.push(s.text));
  assert.deepEqual(kept, ["make it rhyme"], "plain Stop: handed back to run as the next turn");

  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc.toolLoop = loop;
  svc._subAgents = () => null;
  svc._activeControllers = new Map();
  loop.beginTurn("t1");
  loop.steer("t1", "make it rhyme");
  const result = await svc.stopAll("t1");
  const late = [];
  loop.endTurn("t1", (s) => late.push(s.text));
  assert.equal(late.length, 0, "Stop all: nothing runs after");
  assert.ok(result.cancelled >= 1);
});

test("A steer during an approval wait withdraws the request (not run, not denied) and reaches the model at once", async () => {
  const { loop, seen } = harness([answer("Okay, Music instead; nothing deleted.")]);
  loop.pendingApprovals.set("ap1", { threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, messages: [{ role: "user", content: "clean Downloads" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "slow_tool", arguments: "{}" } }] }], toolCallId: "c1", toolName: "slow_tool", args: {}, scope: {}, iteration: 1, maxIterations: 10, toolActivity: [] });
  const delivered = [];
  const out = await loop.resumeApproval("ap1", false, null, { steerText: "actually do Music" }, null, (s) => delivered.push(s.text));
  assert.equal(out.message.content, "Okay, Music instead; nothing deleted.");
  const call = seen[0];
  assert.ok(call.some((line) => /^tool:.*notRun/u.test(line)), "the call is closed as not run");
  assert.ok(!call.some((line) => /denied/u.test(line)), "not a denial");
  assert.ok(call.some((line) => line === "user:actually do Music"));
  assert.deepEqual(delivered, ["actually do Music"]);
  assert.equal(out.message.toolActivity[0].outcome, "withdrawn", "not shown as 'no response in time'");
});

test("Service: a user message while the thread waits on an approval withdraws it and resumes the turn with the message", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc._storeForCurrentUser = () => ({});
  svc._inboxRestore = Promise.resolve();
  const cancelled = [], resumed = [];
  svc.toolLoop = { findPendingApprovalByThread: (id) => (id === "t1" ? { id: "ap1" } : null), steer: () => false };
  svc._approvalRouter = () => ({ cancel: async (id) => { cancelled.push(id); return { ok: true }; } });
  svc._queueApprovalResume = async (threadId, approvalId, approved, options) => { resumed.push([threadId, approvalId, approved, options.steerText]); return { type: "message" }; };
  await svc.converse("t1", "actually do Music");
  assert.deepEqual(cancelled, ["ap1"]);
  assert.deepEqual(resumed, [["t1", "ap1", false, "actually do Music"]]);
  // A voice utterance or a wake-up does not take over the approval.
  svc._runQueueFor = () => ({ submit: async () => ({ type: "queued" }) });
  await svc.converse("t1", "[trigger]", { wakeKind: "trigger" });
  assert.equal(resumed.length, 1);
});

test("A step that changes something is not cut off halfway: it finishes and says so", async () => {
  const h = harness([toolCall("c1", "write_file"), answer("Saved it, then stopped.")]);
  const turn = h.loop.startTurn(ctx(), "save the report");
  await tick(); await tick();
  assert.equal(h.loop.runState("t1").interruptible, false, "the UI can tell Interrupt now will not cut it off");
  h.loop.interruptTool("t1");
  await tick();
  h.release(); // the write completes
  const outcome = await turn;
  assert.equal(outcome.message.content, "Saved it, then stopped.");
  const result = h.seen[1].find((m) => m.startsWith("tool:"));
  assert.match(result, /finishedDespiteInterrupt/u);
  assert.doesNotMatch(result, /"interrupted":true/u, "never reported as interrupted when it actually ran");
});

test("A non-interruptible step still running after the grace period is reported as outcome unknown", async () => {
  const h = harness([toolCall("c1", "os_rpc_call"), answer("I'll check whether it applied.")]);
  h.loop.nonInterruptibleGraceMs = 20;
  const turn = h.loop.startTurn(ctx(), "apply the setting");
  // The step starts once its class was looked up in the catalogue, a file read.
  for (let i = 0; i < 2000 && !h.loop.interruptTool("t1"); i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  const outcome = await turn;
  assert.equal(outcome.message.content, "I'll check whether it applied.");
  assert.match(h.seen[1].find((m) => m.startsWith("tool:")), /outcomeUnknown/u);
});

test("A step that runs after its approval can be interrupted too", async () => {
  const h = harness([answer("Stopped the sleep.")]);
  h.loop.pendingApprovals.set("ap2", { threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, messages: [{ role: "user", content: "sleep" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "run_shell_command", arguments: "{}" } }] }], toolCallId: "c1", toolName: "run_shell_command", args: {}, scope: {}, iteration: 1, maxIterations: 10, toolActivity: [] });
  const out = h.loop.resumeApproval("ap2", true, null, {}, null, () => {});
  await tick(); await tick();
  assert.equal(h.loop.interruptTool("t1"), true, "the approved step is running under Interrupt now");
  const done = await out;
  assert.equal(done.message.content, "Stopped the sleep.");
  assert.equal(done.message.toolActivity.at(-1).outcome, "interrupted", "shown as interrupted, not executed");
  assert.match(h.seen[0].find((m) => m.startsWith("tool:")), /interrupted/u);
});
