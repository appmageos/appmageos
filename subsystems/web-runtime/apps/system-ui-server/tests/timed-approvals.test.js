// In auto mode an optional request expires after a countdown set by the harness
// from the risk class; expiry only ever denies ("no response") and the run carries on.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES, normalizeProfile, approvalTimeoutSeconds, DEFAULT_APPROVAL_TIMEOUTS } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));

function loopWith(responses, policy) {
  let call = 0;
  const inference = { chat: async () => responses[Math.min(call++, responses.length - 1)] };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  return loop;
}

const writeCall = (approval) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "note.txt", content: "hi", ...(approval ? { approval } : {}) }) } }] } });
const done = { message: { role: "assistant", content: "Finished. Skipped: writing note.txt." } };
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-timed-"));

async function start(loop, events = []) {
  return loop.startTurn({ threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: home(), onToolActivity: (e) => events.push(e) }, "write a note");
}

test("auto mode: an optional request gets the harness's countdown for its risk class", async () => {
  const before = Date.now();
  const loop = loopWith([writeCall("optional"), done], { mode: "auto", profile: DEFAULT, reviewer: null });
  const outcome = await start(loop);
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.required, false);
  assert.equal(outcome.approval.timeoutSeconds, DEFAULT_APPROVAL_TIMEOUTS["local-write"]);
  assert.ok(outcome.approval.expiresAt >= before + 120_000 && outcome.approval.expiresAt <= Date.now() + 120_000);
  assert.equal("approval" in outcome.approval.args, false, "the mark is stripped before the tool sees its arguments");
  const rehydrated = loop.findPendingApprovalByThread("t1");
  assert.equal(rehydrated.expiresAt, outcome.approval.expiresAt, "a window that reopens sees the same countdown");
  assert.equal(rehydrated.required, false);
});

test("In auto mode every request expires, required ones too (no answer = denied)", async () => {
  for (const mark of ["required", null]) {
    const outcome = await start(loopWith([writeCall(mark), done], { mode: "auto", profile: DEFAULT }));
    assert.equal(outcome.approval.required, true);
    assert.ok(outcome.approval.expiresAt > Date.now(), `${mark} expires`);
  }
});

test("assisted mode, a fallen-back auto run and a profile timeout of 0 never get a countdown", async () => {
  for (const [mark, policy] of [
    ["required", { mode: "assisted", profile: DEFAULT }],
    ["optional", { mode: "assisted", profile: DEFAULT }],
    ["optional", { mode: "auto", autoFallback: { at: 1 }, profile: DEFAULT }],
    ["optional", { mode: "auto", profile: normalizeProfile({ ...DEFAULT, id: "x", approvalTimeouts: { "local-write": 0 } }) }],
  ]) {
    const outcome = await start(loopWith([writeCall(mark), done], policy));
    assert.equal(outcome.type, "pendingApproval", JSON.stringify(policy.mode));
    assert.equal(outcome.approval.expiresAt, undefined, `${mark} / ${policy.mode}`);
  }
});

test("expiry resumes the run with a 'no response' skip, distinct from a user deny", async () => {
  const events = [];
  const loop = loopWith([writeCall("optional"), done], { mode: "auto", profile: DEFAULT });
  const paused = await start(loop, events);
  let sentToModel = null;
  loop.inference.chat = async (provider, model, messages) => { sentToModel = messages.at(-1); return done; };
  const outcome = await loop.resumeApproval(paused.approval.id, false, (e) => events.push(e), { expired: true });
  assert.equal(outcome.type, "message");
  const toolResult = JSON.parse(sentToModel.content);
  assert.equal(toolResult.skipped, true);
  assert.equal(toolResult.noResponse, true);
  assert.equal(toolResult.denied, undefined);
  const skipped = outcome.message.toolActivity.filter((a) => a.outcome === "skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].toolName, "write_file");
  assert.equal(skipped[0].reason, "no response");
  assert.ok(events.some((e) => e.phase === "finished" && e.outcome === "skipped"));
});

test("the countdown comes from the risk class and the profile can change it", () => {
  assert.ok(approvalTimeoutSeconds(DEFAULT, "outward") > approvalTimeoutSeconds(DEFAULT, "local-write"));
  assert.ok(approvalTimeoutSeconds(DEFAULT, "privileged") > approvalTimeoutSeconds(DEFAULT, "local-write"));
  const custom = normalizeProfile({ ...DEFAULT, id: "c", approvalTimeouts: { outward: 30 } });
  assert.equal(approvalTimeoutSeconds(custom, "outward"), 30);
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "c", approvalTimeouts: { outward: -1 } }), /whole seconds/);
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "c", approvalTimeouts: { bogus: 5 } }), /not a risk class/);
});

test("tools that can ask take the optional/required mark; tools that never ask don't", () => {
  const defs = new AgentToolRegistry({}, log).getToolDefinitions();
  const params = (name) => defs.find((d) => d.function.name === name).function.parameters.properties;
  assert.deepEqual(params("run_shell_command").approval.enum, ["optional", "required"]);
  assert.equal(params("shell_read_output").approval, undefined);
});

// 2026-12-10 s07b on default: the workflow's approval card expired unanswered; told "treated as
// denied", the reply said "You declined the workflow approval", and the run then set a weekly
// wake-up of its own to run the unapproved workflow. Unanswered is said as unanswered, and the
// action stays undone (no other way round it).
test("regression s07b: a required request nobody answered is unanswered, not declined, and is not done another way", async () => {
  const loop = loopWith([writeCall("required"), done], { mode: "auto", profile: DEFAULT });
  const paused = await start(loop);
  let sentToModel = null;
  loop.inference.chat = async (provider, model, messages) => { sentToModel = messages.at(-1); return done; };
  await loop.resumeApproval(paused.approval.id, false, () => {}, { expired: true });
  const toolResult = JSON.parse(sentToModel.content);
  assert.equal(toolResult.noResponse, true);
  assert.equal(toolResult.denied, undefined);
  assert.doesNotMatch(toolResult.reason, /treated as denied/iu);
  assert.match(toolResult.reason, /not answered/iu);
  assert.match(toolResult.reason, /not that the person declined/iu);
  assert.match(toolResult.reason, /do not do it another way/iu);
});
