// phone_call tool coverage. VoipService.listAccounts() returns only its internal
// registration-status cache (no `config`) -- the dial branch must go through
// listAgentEligibleAccounts() instead, which is the exact bug fixed this session
// ("it says i have not enabled agent access from sip account but i did"). These
// tests pin that down so it can't silently regress back to the wrong source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry, TOOL_PERMISSION_CATEGORY } from "../src/server/ai/tools/AgentToolRegistry.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function registryWithVoip(voip) {
  const appServer = { getService: async (name) => (name === "VoipService" ? voip : null) };
  return new AgentToolRegistry(appServer, fakeLog());
}

test("phone_call is gated by the phoneCall permission category", () => {
  assert.equal(TOOL_PERMISSION_CATEGORY.phone_call, "phoneCall");
});

test("phone_call rejects an unknown action", async () => {
  const registry = registryWithVoip({});
  const result = await registry.execute("phone_call", { action: "levitate" }, { threadId: "t1" });
  assert.match(result.error, /Unknown phone_call action/);
});

test("phone_call dial requires target and intent", async () => {
  const registry = registryWithVoip({});
  assert.match((await registry.execute("phone_call", { action: "dial", intent: "x" }, { threadId: "t1" })).error, /target is required/);
  assert.match((await registry.execute("phone_call", { action: "dial", target: "+15551234567" }, { threadId: "t1" })).error, /intent is required/);
});

test("phone_call transfer/dtmf/hangup/hold/resume/status require their own fields", async () => {
  const registry = registryWithVoip({});
  assert.match((await registry.execute("phone_call", { action: "transfer" }, { threadId: "t1" })).error, /target is required/);
  assert.match((await registry.execute("phone_call", { action: "dtmf", callId: "c1" }, { threadId: "t1" })).error, /digits is required/);
  for (const action of ["hangup", "hold", "resume", "status", "transfer", "dtmf"]) {
    const args = action === "transfer" ? { action, target: "x" } : action === "dtmf" ? { action, digits: "1" } : { action };
    const result = await registry.execute("phone_call", args, { threadId: "t1" });
    assert.match(result.error, /callId is required/);
  }
});

// Since the Assistant phone calls plan a dial is a call plan of one brief: the plan
// runner dials it (VoipService.assistantDial), one call at a time, and reports its outcome here.
function plansFake(eligible) {
  const starts = [];
  return { starts, voip: {
    listAgentEligibleAccounts: () => eligible,
    callPlans: { start: (o) => { starts.push(o); return { planId: "plan-1", status: "queued", calls: o.briefs.map((b, i) => ({ index: i, id: b.id, target: b.target.label, status: "pending" })) }; } },
  } };
}

test("phone_call dial with no accountId and zero agent-eligible accounts refuses clearly", async () => {
  const { voip, starts } = plansFake([]);
  const result = await registryWithVoip(voip).execute("phone_call", { action: "dial", target: "+15550101", intent: "confirm appointment" }, { threadId: "t1" });
  assert.match(result.error, /No SIP account has agent access enabled/);
  assert.equal(starts.length, 0);
});

test("phone_call dial with no accountId and multiple agent-eligible accounts asks for accountId", async () => {
  const { voip } = plansFake([{ id: "acct-1" }, { id: "acct-2" }]);
  const result = await registryWithVoip(voip).execute("phone_call", { action: "dial", target: "+15550101", intent: "x" }, { threadId: "t1" });
  assert.match(result.error, /Multiple SIP accounts/);
});

test("phone_call dial with exactly one agent-eligible account starts a one-call plan for this thread", async () => {
  const { voip, starts } = plansFake([{ id: "acct-1" }]);
  const result = await registryWithVoip(voip).execute("phone_call", { action: "dial", target: "+15550101", intent: "confirm appointment" }, { threadId: "thread-abc" });
  assert.equal(result.ok, true);
  assert.equal(result.planId, "plan-1");
  assert.equal(starts[0].threadId, "thread-abc");
  assert.equal(starts[0].accountId, null);
  assert.equal(starts[0].briefs.length, 1);
  assert.equal(starts[0].briefs[0].target.number, "+15550101");
  assert.equal(starts[0].briefs[0].objective, "confirm appointment");
});

test("phone_call dial with an explicit accountId skips the eligibility lookup entirely", async () => {
  let lookupCalled = false;
  const { voip, starts } = plansFake([]);
  voip.listAgentEligibleAccounts = () => { lookupCalled = true; return []; };
  const result = await registryWithVoip(voip).execute("phone_call", { action: "dial", target: "+15550101", intent: "y", accountId: "acct-explicit" }, { threadId: "t1" });
  assert.equal(lookupCalled, false);
  assert.equal(result.ok, true);
  assert.equal(starts[0].accountId, "acct-explicit");
  assert.equal(starts[0].briefs[0].accountId, "acct-explicit");
});

test("phone_call status/hangup/hold/resume/dtmf/transfer dispatch to the matching VoipService method", async () => {
  const calls = [];
  const voip = {
    getCall: (id) => ({ callId: id, state: "ESTABLISHED" }),
    hangup: async (id) => { calls.push(["hangup", id]); return { success: true }; },
    hold: async (id) => { calls.push(["hold", id]); return { success: true }; },
    resume: async (id) => { calls.push(["resume", id]); return { success: true }; },
    sendDtmf: async (id, digits) => { calls.push(["dtmf", id, digits]); return { success: true }; },
    transfer: async (id, target) => { calls.push(["transfer", id, target]); return { success: true }; },
  };
  const registry = registryWithVoip(voip);

  const status = await registry.execute("phone_call", { action: "status", callId: "c1" }, { threadId: "t1" });
  assert.deepEqual(status.call, { callId: "c1", state: "ESTABLISHED" });

  await registry.execute("phone_call", { action: "hangup", callId: "c1" }, { threadId: "t1" });
  await registry.execute("phone_call", { action: "hold", callId: "c1" }, { threadId: "t1" });
  await registry.execute("phone_call", { action: "resume", callId: "c1" }, { threadId: "t1" });
  await registry.execute("phone_call", { action: "dtmf", callId: "c1", digits: "123" }, { threadId: "t1" });
  await registry.execute("phone_call", { action: "transfer", callId: "c1", target: "+1555" }, { threadId: "t1" });

  assert.deepEqual(calls, [
    ["hangup", "c1"], ["hold", "c1"], ["resume", "c1"], ["dtmf", "c1", "123"], ["transfer", "c1", "+1555"],
  ]);
});

test("phone_call dial with an incomplete brief dials nothing and says what is missing", async () => {
  const { voip, starts } = plansFake([{ id: "acct-1" }]);
  const result = await registryWithVoip(voip).execute("phone_call", { action: "dial", target: "the clinic", intent: "y" }, { threadId: "t1" });
  assert.match(result.error, /incomplete; nothing was dialled.*phone number or SIP address/);
  assert.equal(starts.length, 0);
});
