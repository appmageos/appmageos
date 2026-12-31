// A turn resumed after a restart never repeats, unchecked, an outward action (mail,
// message, call) that was running when the process died: it may already have happened. On the
// old code the resumed turn had no such guard and could send the same message twice.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const call = (id) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name: "os_rpc_call", arguments: JSON.stringify({ method: "ChatRpc.send", params: { to: "ann", text: "hi" } }) } }] } });
const done = { message: { role: "assistant", content: "ok" } };

function loopFor(responses = [call("a"), done]) {
  const seen = [];
  let n = 0;
  const inference = { chat: async (_p, _m, messages) => { seen.push([...messages]); return responses[Math.min(n++, responses.length - 1)]; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  loop._operationRisk = async () => ({ risk: "outward" });
  loop._decide = () => ({ decision: "allow", source: "test" });
  const sent = [];
  loop.toolRegistry.executeTool = async (name, args) => { sent.push(args); return { ok: true }; };
  loop.toolRegistry._osRpcCall = async (args) => { sent.push(args); return { ok: true, verified: true }; };
  return { loop, seen, sent };
}
const turn = (loop, activity) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "resume-guard-")), onToolActivity: (e) => activity.push(e) }, "send ann hi");

test("a resumed turn refuses to repeat an outward step that was running at the restart", async () => {
  const { stepFingerprint } = await import("../src/server/ai/runs/TurnProgress.js");
  // First life: the message goes out; its started step is what the journal fingerprints.
  const first = loopFor();
  const activity = [];
  await turn(first.loop, activity);
  assert.equal(first.sent.length, 1);
  const started = activity.find((e) => e.phase === "started");
  const fp = stepFingerprint(started.toolName, started.args);

  // Resumed: the same call is refused with a read-back instruction, nothing is sent.
  const resumed = loopFor();
  resumed.loop.guardResumed("t1", [fp]);
  await turn(resumed.loop, []);
  assert.equal(resumed.sent.length, 0);
  const reply = JSON.parse(resumed.seen[1].at(-1).content);
  assert.equal(reply.code, "MAY_ALREADY_HAVE_RUN");

  // Once that turn ends the guard is gone: a later, new request sends normally.
  resumed.loop.clearResumeGuard("t1");
  const later = loopFor();
  later.loop._resumeGuards = resumed.loop._resumeGuards;
  await turn(later.loop, []);
  assert.equal(later.sent.length, 1);
});

test("asked again: a changing step of the earlier attempt waits for a yes, whatever the profile allows; a read does not", async () => {
  const { stepFingerprint } = await import("../src/server/ai/runs/TurnProgress.js");
  const first = loopFor(), activity = [];
  await turn(first.loop, activity);
  const started = activity.find((e) => e.phase === "started");
  const steps = [stepFingerprint(started.toolName, started.args)];

  const again = loopFor();
  again.loop.guardRepeats("t1", steps);
  const paused = await turn(again.loop, []);
  assert.equal(paused.type, "pendingApproval");
  assert.equal(paused.approval.permission.source, "earlier-attempt");
  assert.equal(again.sent.length, 0);

  // Only a yes lets it run: no answer in time, or a message instead of one, and the same call is asked about again.
  for (const unanswered of [{ expired: true }, { steerText: "Is it for Ann?" }]) {
    const open = loopFor([call("a"), call("b"), done]);
    open.loop.guardRepeats("t1", steps);
    const asked = await turn(open.loop, []);
    const next = await open.loop.resumeApproval(asked.approval.id, false, null, unanswered);
    assert.equal(next.type, "pendingApproval", JSON.stringify(unanswered));
    assert.equal(next.approval.permission.source, "earlier-attempt");
    assert.equal(open.sent.length, 0);
    await open.loop.resumeApproval(next.approval.id, true, null);
    assert.equal(open.sent.length, 1, "a yes runs it, once");
  }

  const read = loopFor();
  read.loop._operationRisk = async () => ({ risk: "read" });
  read.loop.guardRepeats("t1", steps);
  await turn(read.loop, []);
  assert.equal(read.sent.length, 1);

  const later = loopFor();
  later.loop.guardRepeats("t1", steps);
  later.loop.clearRepeatGuard("t1");
  await turn(later.loop, []);
  assert.equal(later.sent.length, 1, "a new question is not held to it");
});
