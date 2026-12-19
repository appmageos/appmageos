import test from "node:test";
import assert from "node:assert/strict";
import { AutoModeReviewer } from "../src/server/ai/permissions/AutoModeReviewer.js";

// showcase s07a (2026-12-10): seven taskCreate calls in one step; reviewing the fifth, the transcript already listed it
// (and the two after it) as made, so the reviewer blocked "Fix blocking beta issues" as a repeat of itself.
test("the reviewer sees only calls that ran, never the proposed call or its not-yet-run siblings", () => {
  const call = (id, title) => ({ id, type: "function", function: { name: "os_rpc_call", arguments: JSON.stringify({ method: "ProjectsRpc.taskCreate", params: { input: { title } } }) } });
  const messages = [
    { role: "user", content: "Plan the product launch: milestones for beta and launch day, and tasks for each." },
    { role: "assistant", content: "", tool_calls: [call("a", "Recruit beta testers"), call("b", "Fix blocking beta issues"), call("c", "Write the launch announcement")] },
    { role: "tool", tool_call_id: "a", content: "{\"ok\":true}" },
  ];
  const text = AutoModeReviewer.transcript(messages, { toolName: "os_rpc_call", args: { method: "ProjectsRpc.taskCreate", params: { input: { title: "Fix blocking beta issues" } } } });
  const [history, proposed] = text.split("PROPOSED ACTION:");
  assert.match(history, /Recruit beta testers/);
  assert.doesNotMatch(history, /Fix blocking beta issues/, "the proposed call is not shown as already made");
  assert.doesNotMatch(history, /Write the launch announcement/, "a sibling that has not run is not shown as made");
  assert.match(proposed, /Fix blocking beta issues/);
});
