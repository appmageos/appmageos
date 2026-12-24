// Finding (test laptop, 2026-12-06, cr.theme-unreadable run 1): a sub-agent's result DID
// reach its parent, but the parent's wake turn -- started by the sub-agent's report, not by
// the person -- tried to redo the refused work itself (a shell write around the theme
// validator), paused on a human approval and ended with no text. The person never heard
// the result. A turn driven by sub-agent events may not start an action that needs the
// person's approval: it must report and ask; the person approves when they answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { SubAgentManager } from "../src/server/ai/subagents/SubAgentManager.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function loopWith(replies) {
  const seen = [];
  let n = 0;
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {
    chat: async (_provider, _model, messages) => { seen.push(messages.map((m) => ({ ...m }))); return replies[n++] || { message: { role: "assistant", content: "ok" } }; },
  }, log);
  loop.policyByThread.set("parent", { fileWrite: "approval", shell: "approval", profile: { id: "p", name: "P", sourceId: "p", rules: [] } });
  return { loop, seen };
}

const writeCall = { message: { role: "assistant", content: null, tool_calls: [{ id: "w1", function: { name: "write_file", arguments: JSON.stringify({ path: "/tmp/themes/ghost.json", content: "{}" }) } }] } };
const report = { message: { role: "assistant", content: "The Ghost Test theme failed validation (contrast 1.25:1) and was not installed. Want me to darken the text?" } };
const events = SubAgentManager.frame([{ agent: { id: "sa-1", name: "Ghost", status: "idle" }, events: [{ seq: 2, type: "result", text: "Ghost Test failed validation and was not installed." }] }]);

test("regression: a sub-agent wake turn never pauses on a person's approval; it reports instead", async () => {
  const { loop, seen } = loopWith([writeCall, report]);
  const outcome = await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-"), userSource: "subagent" }, events);
  assert.equal(outcome.type, "message", "the wake turn must end with words for the person, not a pending approval");
  assert.match(outcome.message.content, /failed validation/);
  const toolReply = seen[1].find((m) => m.role === "tool" && m.tool_call_id === "w1");
  assert.ok(toolReply, "the model is told why the action did not run");
  assert.match(toolReply.content, /sub-agent/i);
  assert.equal(loop.findPendingApprovalByThread("parent"), null);
});

test("the same action in a turn the person started still asks them", async () => {
  const { loop } = loopWith([writeCall, report]);
  const outcome = await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-") }, "write the theme file");
  assert.equal(outcome.type, "pendingApproval");
});

test("a later turn by the person is not limited by an earlier wake turn", async () => {
  const { loop } = loopWith([report, writeCall, report]);
  await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-"), userSource: "subagent" }, events);
  const outcome = await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-") }, "yes, write it");
  assert.equal(outcome.type, "pendingApproval");
});

test("sub-agent events tell the parent to report a result, not redo or work around it", () => {
  assert.match(events, /report|tell the user/i);
  assert.match(events, /(do not|don't) redo/i);
  assert.match(events, /work around/i);
});

// 2026-12-09 test VM, s08: after a background build finished, the wake turn relayed
// "Your Subscriptions app is built and installed". Nothing in that turn made the change (the
// sub-agent did), so the claim check sent it back, the model said it again, and the reply was
// replaced with "Sorry, I couldn't get that done. Want me to try a different way?"
const built = SubAgentManager.frame([{ agent: { id: "sa-2", name: "Subscriptions", status: "idle" }, events: [{ seq: 4, type: "result", text: "Built, checked and installed the Subscriptions app (local.me.Subscriptions)." }] }]);
const relay = { message: { role: "assistant", content: "Your Subscriptions app is built and installed. I've opened it for you to try." } };

test("regression: a wake turn relaying a helper's finished build keeps its reply", async () => {
  const { loop, seen } = loopWith([relay, relay, relay]);
  const outcome = await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-"), userSource: "subagent" }, built);
  assert.equal(outcome.type, "message");
  assert.doesNotMatch(outcome.message.content, /couldn't get that done|only got part/);
  assert.match(outcome.message.content, /built and installed/);
  assert.equal(seen.length, 1, "no correction round: the report backs the claim");
});

test("a wake turn's own failed change is still checked", async () => {
  // Inside the person's own folder, so the write is allowed and fails by itself: "taken" is a file.
  const homeDir = tmp("wake-");
  fs.writeFileSync(path.join(homeDir, "taken"), "");
  const launch = { message: { role: "assistant", content: null, tool_calls: [{ id: "l1", function: { name: "write_file", arguments: JSON.stringify({ path: path.join(homeDir, "taken", "y.txt"), content: "x" }) } }] } };
  const { loop, seen } = loopWith([launch, relay, relay]);
  loop.policyByThread.set("parent", { fileWrite: "allow", shell: "approval", profile: { id: "p", name: "P", sourceId: "p", rules: [] } });
  await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir, userSource: "subagent" }, built);
  assert.ok(seen.some((call) => call.some((m) => m.role === "user" && /^\[Check\]/.test(String(m.content || "")))), "the failed write in this turn is checked");
});

test("the same claim in a turn the person started, with nothing behind it, is still checked", async () => {
  const { loop } = loopWith([relay, relay]);
  const outcome = await loop.startTurn({ threadId: "parent", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("wake-") }, "build me a subscriptions app");
  assert.match(outcome.message.content, /couldn't get that done/);
});
