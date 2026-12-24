// Approvals are durable requests routed to every channel; the first answer wins.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalRouter } from "../src/server/ai/approvals/ApprovalRouter.js";
import { ThreadCardChannel, NotificationChannel } from "../src/server/ai/approvals/ApprovalChannels.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-approvals-")), "approval-requests.json");
}

function recordingChannel(id, calls) {
  return { id, deliver: (r) => calls.push([id, "deliver", r.id, r.status]), resolved: (r) => calls.push([id, "resolved", r.id, r.status, r.channel]) };
}

const REQUEST = {
  id: "a1", threadId: "t1", toolName: "run_shell_command", description: "Run: touch notes.txt",
  risk: "local-write", rule: { kind: "command", pattern: "touch *", scope: "sandboxed" }, source: "rule", subAgentPath: ["nightly-report"],
};

test("a request is stored before any channel sees it, and reaches every channel", async () => {
  const file = tmpFile();
  const calls = [];
  const router = new ApprovalRouter({ file, channels: [
    { id: "thread", deliver: (r) => { calls.push(["thread", JSON.parse(fs.readFileSync(file, "utf8")).requests.some((x) => x.id === r.id)]); } },
    recordingChannel("notification", calls),
  ] });
  const request = await router.request({ ...REQUEST, expiresAt: Date.now() + 60_000 });
  assert.deepEqual(calls[0], ["thread", true], "the record was on disk when the first channel was called");
  assert.deepEqual(calls[1], ["notification", "deliver", "a1", "pending"]);
  const stored = (await router.get("a1"));
  for (const key of ["id", "threadId", "subAgentPath", "toolName", "risk", "rule", "required", "expiresAt", "status"]) assert.deepEqual(stored[key], request[key], key);
  assert.equal(stored.required, true);
  assert.deepEqual(stored.subAgentPath, ["nightly-report"]);
  router.stop();
});

test("the first answer wins; a later answer from another channel changes nothing", async () => {
  const calls = [];
  const router = new ApprovalRouter({ file: tmpFile(), channels: [recordingChannel("thread", calls), recordingChannel("notification", calls)] });
  await router.request(REQUEST);
  const [first, second] = await Promise.all([
    router.answer("a1", true, { channel: "notification" }),
    router.answer("a1", false, { channel: "thread" }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.code, "ALREADY_ANSWERED");
  assert.equal(second.request.status, "approved");
  const record = await router.get("a1");
  assert.equal(record.status, "approved");
  assert.equal(record.channel, "notification");
  const resolved = calls.filter((c) => c[1] === "resolved");
  assert.deepEqual(resolved.map((c) => c[0]).sort(), ["notification", "thread"], "every channel shows the outcome once");
  assert.ok(resolved.every((c) => c[3] === "approved" && c[4] === "notification"));
  assert.equal((await router.answer("missing", true)).code, "NOT_FOUND");
});

test("a request pending across a restart is marked interrupted and every channel is told", async () => {
  const file = tmpFile();
  await new ApprovalRouter({ file }).request(REQUEST);
  const calls = [];
  const after = new ApprovalRouter({ file, channels: [recordingChannel("thread", calls)] });
  await after.restore();
  const record = await after.get("a1");
  assert.equal(record.status, "interrupted");
  assert.match(record.reason, /restarted/);
  assert.deepEqual(calls, [["thread", "resolved", "a1", "interrupted", "system"]]);
  assert.equal((await after.answer("a1", true)).code, "ALREADY_ANSWERED", "an interrupted request can't be approved later");
});

test("a timed request expires to a refusal through the router", async () => {
  const calls = [];
  const expired = [];
  const router = new ApprovalRouter({ file: tmpFile(), channels: [recordingChannel("thread", calls)], onExpire: (r) => expired.push(r) });
  await router.request({ ...REQUEST, expiresAt: Date.now() + 30 });
  for (let i = 0; i < 200 && !expired.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await router.get("a1")).status, "expired");
  assert.equal(expired.length, 1);
  assert.equal(expired[0].status, "expired");
  assert.equal((await router.answer("a1", true)).code, "ALREADY_ANSWERED");
});

test("a failing channel never stops the others", async () => {
  const calls = [];
  const router = new ApprovalRouter({ file: tmpFile(), channels: [{ id: "broken", deliver: () => { throw new Error("offline"); } }, recordingChannel("thread", calls)] }, null);
  await router.request(REQUEST);
  assert.deepEqual(calls, [["thread", "deliver", "a1", "pending"]]);
});

test("the thread card channel emits request and outcome events", async () => {
  const events = [];
  const channel = new ThreadCardChannel(() => ({ emit: (name, payload) => events.push([name, payload.id]) }));
  const router = new ApprovalRouter({ file: tmpFile(), channels: [channel] });
  await router.request(REQUEST);
  await router.answer("a1", false);
  assert.deepEqual(events, [["agent:approval-request", "a1"], ["agent:approval-resolved", "a1"]]);
});

test("the notification channel's Approve action answers through the allowlisted RPC; the outcome replaces it", async () => {
  const answers = [];
  const notifications = new OSNotificationService({
    getService: async (name) => (name === "AIAgentService" ? { answerApproval: async (...args) => { answers.push(args); return { ok: true }; } } : null),
    io: { emit() {}, to: () => ({ emit() {} }) },
  }, {});
  notifications.contextManager = { get: () => "public" };
  const channel = new NotificationChannel(async () => notifications);
  await channel.deliver({ ...REQUEST, status: "pending" });
  const card = notifications.notifications.find((n) => n.id === "agent-approval-a1");
  assert.ok(card.persistent);
  assert.deepEqual(card.actions.map((a) => a.id), ["approve", "deny"]);
  await notifications.invokeAction("agent-approval-a1", "approve", { byPerson: true });
  assert.deepEqual(answers, [["a1", true, { channel: "notification" }]]);
  await channel.resolved({ ...REQUEST, status: "approved", channel: "notification" });
  assert.ok(!notifications.notifications.some((n) => n.id === "agent-approval-a1"));
  const outcome = notifications.notifications.find((n) => n.id === "agent-approval-a1-outcome");
  assert.equal(outcome.toast, false);
  assert.match(outcome.title, /approved/);
});

function serviceWith(router, resumed) {
  const service = Object.create(AIAgentService.prototype);
  service.log = log;
  service.approvalRouter = router;
  service._queueApprovalResume = async (threadId, approvalId, approved) => { resumed.push([threadId, approvalId, approved]); return { type: "message", message: { content: "ok" } }; };
  return service;
}

test("AIAgentService: the thread card and the notification race; only the winner resumes the turn", async () => {
  const router = new ApprovalRouter({ file: tmpFile() });
  await router.request(REQUEST);
  const resumed = [];
  const service = serviceWith(router, resumed);
  const fromNotification = await service.answerApproval("a1", false, { channel: "notification" });
  assert.deepEqual(fromNotification, { ok: true, status: "denied" });
  const fromCard = await service.resumeToolApproval("t1", "a1", true, {});
  assert.equal(fromCard.type, "approvalAnswered");
  assert.equal(fromCard.approval.status, "denied");
  assert.deepEqual(resumed, [["t1", "a1", false]], "the turn resumed once, with the first answer");
  assert.equal((await service.answerApproval("a1", true)).code, "ALREADY_ANSWERED");
  await assert.rejects(service.answerApproval("nope", true), { code: "TARGET_NOT_FOUND" });
});

test("the Assistant can't answer its own approval through the notification RPC", async () => {
  const registry = new AgentToolRegistry({ invokeRpc: async () => { throw new Error("must not be called"); } }, log);
  const result = await registry.execute("os_rpc_call", { method: "NotificationRpc.invokeAction", params: { id: "agent-approval-a1", actionId: "approve" } }, {});
  assert.equal(result.code, "SELF_AUTHORIZATION_BLOCKED");
  assert.equal((await registry.execute("os_rpc_call", { method: "AiAgentRpc.answerApproval", params: { approvalId: "a1", approved: true } }, {})).code, "SELF_AUTHORIZATION_BLOCKED");
});

test("regression: stopping a thread paused on an approval closes its request, so no card is left behind", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  svc._activeControllers = new Map();
  const cancelled = [];
  svc.approvalRouter = {
    list: async ({ threadId, status }) => [{ id: "a1", threadId: "subagent-sa-1", status: "pending" }, { id: "a2", threadId: "other", status: "pending" }].filter((r) => r.threadId === threadId && r.status === status),
    cancel: async (id, reason) => { cancelled.push({ id, reason }); return { ok: true }; },
  };
  const result = await svc.stopTurn("subagent-sa-1");
  assert.deepEqual(cancelled.map((c) => c.id), ["a1"]);
  assert.equal(result.stopped, true);
});

test("regression: clearing a conversation closes an approval it was still waiting on", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  svc._activeControllers = new Map();
  const cancelled = [];
  const cleared = [];
  svc.approvalRouter = {
    list: async ({ threadId, status }) => [{ id: "a1", threadId: "avatar-live", status: "pending" }].filter((r) => r.threadId === threadId && r.status === status),
    cancel: async (id) => { cancelled.push(id); return { ok: true }; },
  };
  svc._storeForCurrentUser = () => ({ clear: async (threadId) => { cleared.push(threadId); } });
  await svc.clearHistory("avatar-live");
  assert.deepEqual(cancelled, ["a1"]);
  assert.deepEqual(cleared, ["avatar-live"]);
});

const CUT = { id: "c1", threadId: "t1", toolName: "run_shell_command", description: `Run shell command: ${"echo a; ".repeat(200)}` };

test("a request is approved only where everything it does is shown; anywhere else it can only be denied", async () => {
  const requests = {
    "a long command": CUT,
    "a shortened value": { ...CUT, description: "Send a message (message: \"Dear all, …\")" },
    "several actions at once": { ...CUT, toolName: "request_permissions", description: "Approve 5 actions for this task up front" },
    "a new file, by name and size": { ...CUT, toolName: "write_file", description: "Write file: /home/a/notes.txt (12 chars)" },
    "a change in a file": { ...CUT, toolName: "edit_file", description: "Edit file: /home/a/notes.txt (replace one matching block)" },
    "files that changed": { ...CUT, description: "Run shell command: sh ./a.sh", filesChanged: true },
  };
  for (const [what, request] of Object.entries(requests)) {
    for (const channel of ["notification", "device", "a channel of tomorrow"]) {
      const router = new ApprovalRouter({ file: tmpFile() });
      await router.request(request);
      const resumed = [];
      const service = serviceWith(router, resumed);
      await assert.rejects(service.answerApproval("c1", true, { channel }), { code: "NEEDS_ASSISTANT_WINDOW" }, `${what}: ${channel}`);
      await assert.rejects(service.resumeToolApproval("t1", "c1", true, {}, { channel }), { code: "NEEDS_ASSISTANT_WINDOW" }, `${what}: ${channel}`);
      assert.deepEqual(resumed, [], what);
      assert.equal((await router.get("c1")).status, "pending", "it still waits for the person");
      assert.equal((await service.answerApproval("c1", false, { channel })).status, "denied", what);
    }
    for (const channel of ["thread", "panel"]) {
      const router = new ApprovalRouter({ file: tmpFile() });
      await router.request(request);
      assert.equal((await router.answer("c1", true, { channel })).ok, true, `${what}: ${channel}`);
    }
    let shown;
    const router = new ApprovalRouter({ file: tmpFile(), channels: [new NotificationChannel(async () => ({ addNotification: async (n) => { shown = n; } }))] });
    await router.request(request);
    assert.deepEqual(shown.actions.map((a) => a.id), ["deny"], what);
    assert.match(shown.text, /Open the Assistant/u, what);
  }
  const router = new ApprovalRouter({ file: tmpFile() });
  await router.request({ ...CUT, description: "Run shell command: ls ~/Downloads" });
  assert.equal((await router.answer("c1", true, { channel: "notification" })).ok, true, "a short one is still approved from a notification");
});
