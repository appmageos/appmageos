// 2026-12-09 (default VM, claude-studiofix): "change the title card ... then render a draft" had its
// StudioRpc.projectPatch declined ten times, and between the asks the model listed and read files
// until the 100-call limit. A no ends the asking: the same change is refused without asking again,
// a second declined change ends all asking, and a few calls after a no the turn says it was declined.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop, afterDenial, changeKey, DENIAL_FOLLOWUP_STEPS } from "../src/server/ai/tools/AgentToolLoop.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const appServer = () => ({ getService: async () => null, io: { emit: () => {} } });
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "declined-"));
const patch = (n) => ({ id: `p${n}`, function: { name: "os", arguments: JSON.stringify({ cmd: "calendar create", args: { title: `Dentist ${n}`, start: "2026-12-11T10:00:00+05:30" } }) } });
const look = (n) => ({ id: `l${n}`, function: { name: "os", arguments: JSON.stringify({ cmd: "no such command" }) } });

test("after a no: the same change is refused, two noes end the asking, and looking stops", () => {
  const denied = [{ key: changeKey("os_rpc_call", { method: "StudioRpc.projectPatch" }), what: "Edit the reel" }];
  assert.match(afterDenial({ denied, key: changeKey("os_rpc_call", { method: "StudioRpc.projectPatch" }), change: true }) || "", /declined this/u);
  assert.equal(afterDenial({ denied, key: changeKey("os_rpc_call", { method: "StudioRpc.renderDraft" }), change: true }), null, "one different approach may still ask");
  assert.equal(afterDenial({ denied, steps: DENIAL_FOLLOWUP_STEPS }), null);
  assert.match(afterDenial({ denied, steps: DENIAL_FOLLOWUP_STEPS + 1 }) || "", /Stop looking/u);
  const two = [...denied, { key: "os_rpc_call:X.y", what: "x" }];
  assert.match(afterDenial({ denied: two, key: "os_rpc_call:Z.z", change: true }) || "", /declined 2 changes/u);
  assert.equal(afterDenial({ denied: two, key: "read_file:/a", change: false }), null, "a read is not asking");
});

test("a declined change is not asked again, and a turn that keeps looking ends with the no said", async () => {
  // The model asks for the change, is told no, asks for it again, then looks around forever.
  let n = 0;
  const inference = { chat: async () => {
    n += 1;
    return { message: { role: "assistant", content: null, tool_calls: [n <= 2 ? patch(n) : look(n)] } };
  } };
  const loop = new AgentToolLoop(appServer(), inference, quiet);
  loop._decide = () => ({ decision: "ask", source: "profile" });
  const events = [];
  const first = await loop.startTurn({ threadId: "t-no", config: { provider: "p", model: "m", systemPrompt: "x" }, history: [], homeDir: home(), onToolActivity: (e) => events.push(e) }, "add a dentist appointment");
  assert.equal(first.type, "pendingApproval");
  const after = await loop.resumeApproval(first.approval.id, false, (e) => events.push(e));
  assert.equal(after.type, "message", "the same change was not put to the person again");
  assert.ok(events.some((e) => e.outcome === "refused" && /declined this/u.test(e.reason || "")), "the second ask was refused as already declined");
  assert.equal(after.message.endedAfterDenial, true);
  assert.match(after.message.content, /declined/u);
  assert.ok(n <= DENIAL_FOLLOWUP_STEPS + 5, `stopped after ${n} model calls, not at the limit`);
});

test("a no holds for its own turn only: the next turn in the thread starts clean", async () => {
  // 2026-12-10 (default, CLAUDE-provider): a declined timer made every later turn reply "You declined
  // that (Trigger: create (schedule))" with no tool run, because the thread's scope kept the denial.
  let n = 0;
  let phase = "first";
  const inference = { chat: async () => {
    n += 1;
    if (phase === "first") return { message: { role: "assistant", content: null, tool_calls: [n <= 2 ? patch(n) : look(n)] } };
    // Second turn: one read, then the answer.
    return n % 2 ? { message: { role: "assistant", content: null, tool_calls: [look(n)] } } : { message: { role: "assistant", content: "Dark mode is on." } };
  } };
  const loop = new AgentToolLoop(appServer(), inference, quiet);
  loop._decide = () => ({ decision: "ask", source: "profile" });
  const h = home();
  const first = await loop.startTurn({ threadId: "t-next", config: { provider: "p", model: "m", systemPrompt: "x" }, history: [], homeDir: h }, "add a dentist appointment");
  const after = await loop.resumeApproval(first.approval.id, false, () => {});
  assert.equal(after.message.endedAfterDenial, true);
  phase = "second";
  n = 0;
  loop._decide = () => ({ decision: "allow", source: "profile" });
  const events = [];
  const second = await loop.startTurn({ threadId: "t-next", config: { provider: "p", model: "m", systemPrompt: "x" }, history: [], homeDir: h, onToolActivity: (e) => events.push(e) }, "switch to dark mode");
  assert.equal(second.type, "message");
  assert.notEqual(second.message.endedAfterDenial, true, "the earlier turn's no does not end this one");
  assert.doesNotMatch(second.message.content || "", /declined/u);
  assert.equal(events.some((e) => e.outcome === "refused" && /declined/u.test(e.reason || "")), false);
});
