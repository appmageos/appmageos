// A request withdrawn because the person wrote first is not a failed step (ClaimCheck).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const toolCall = (id, name) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: "{}" } }] } });
const answer = (text) => ({ message: { role: "assistant", content: text } });

function harness(script) {
  const seen = [];
  const inference = { chat: async (provider, model, messages) => { seen.push(messages.map((m) => `${m.role}:${m.content ?? "(tool call)"}`)); return script.shift() || answer("(none)"); } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, inference, quiet);
  loop._platformBootstrap = async () => "";
  loop._decide = () => ({ decision: "allow", source: "test" });
  loop.toolRegistry = {
    settle: (_tool, args) => args,
    getToolDefinitions: () => [], describeAction: () => "a step", formatInput: () => "", formatOutput: () => "", auditArgs: () => ({}),
    checkExclusion: () => ({ excluded: false }), execute: async () => ({ ok: true, verified: true }),
  };
  return { loop, seen };
}

// Test VM, 2026-12-10, reproduced live: "delete the note", then "actually, rename it" while
// the delete card waited. The rename ran and worked, but the withdrawn delete was recorded as a
// failed change: the reply "I've renamed your file" was sent back, the rename asked for again (a
// second card: s09's publish withdrawn, then asked again) and the reply replaced with "I only got
// part of that done".
test("regression: a request withdrawn by the person's message is not a failed step", async () => {
  const { loop, seen } = harness([toolCall("c2", "rename_tool"), answer("I've renamed your file to kept.txt.")]);
  loop.toolRegistry.execute = async () => ({ ok: true, verified: true });
  loop.pendingApprovals.set("ap2", { threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, messages: [{ role: "user", content: "delete the note" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "delete_file", arguments: "{}" } }] }], toolCallId: "c1", toolName: "delete_file", args: { path: "/tmp/note.txt" }, scope: { userText: "delete the note", turnRecord: [] }, iteration: 1, maxIterations: 10, toolActivity: [] });
  const out = await loop.resumeApproval("ap2", false, null, { steerText: "actually, rename it to kept.txt" }, null, () => {});
  assert.equal(out.message.content, "I've renamed your file to kept.txt.");
  assert.equal(seen.length, 2, "no check round after the rename worked");
  assert.ok(!(out.message.toolActivity || []).some((a) => a.kind === "check"), "nothing flagged");
});
