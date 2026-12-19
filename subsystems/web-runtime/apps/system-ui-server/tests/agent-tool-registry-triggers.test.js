import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function registryWithAgentService(agentService) {
  const appServer = { getService: async (name) => (name === "AIAgentService" ? agentService : null) };
  return new AgentToolRegistry(appServer, fakeLog());
}

test("manage_triggers rejects an unknown action", async () => {
  const registry = registryWithAgentService({});
  const result = await registry.execute("manage_triggers", { action: "explode" }, { threadId: "t1" });
  assert.match(result.error, /Unknown manage_triggers action/);
});

test("manage_triggers create requires type and instruction", async () => {
  const registry = registryWithAgentService({});
  assert.match((await registry.execute("manage_triggers", { action: "create", instruction: "x" }, { threadId: "t1" })).error, /type is required/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "schedule" }, { threadId: "t1" })).error, /instruction is required/);
});

test("manage_triggers create validates type-specific required fields", async () => {
  const registry = registryWithAgentService({});
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "x" }, { threadId: "t1" })).error, /atISO/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "x", atISO: "not-a-date" }, { threadId: "t1" })).error, /atISO/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "file", instruction: "x" }, { threadId: "t1" })).error, /path is required/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "process", instruction: "x" }, { threadId: "t1" })).error, /pid or commandMatch/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "event", instruction: "x" }, { threadId: "t1" })).error, /eventName is required/);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "bogus", instruction: "x" }, { threadId: "t1" })).error, /Unknown trigger type/);
});

test("manage_triggers create defaults targetThreadId to the calling thread, and maps 'new' to null", async () => {
  const created = [];
  const agentService = { createTrigger: (params) => { created.push(params); return { id: "trig-1", ...params }; } };
  const registry = registryWithAgentService(agentService);

  await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "x", atISO: "2026-01-01T00:00:00.000Z" }, { threadId: "caller-thread" });
  assert.equal(created[0].targetThreadId, "caller-thread");
  assert.equal(created[0].createdByThreadId, "caller-thread");

  await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "x", atISO: "2026-01-01T00:00:00.000Z", targetThreadId: "new" }, { threadId: "caller-thread" });
  assert.equal(created[1].targetThreadId, null);
});

test("manage_triggers create builds the right config shape per type", async () => {
  const created = [];
  const agentService = { createTrigger: (params) => { created.push(params); return { id: "x", ...params }; } };
  const registry = registryWithAgentService(agentService);

  await registry.execute("manage_triggers", { action: "create", type: "file", instruction: "x", path: "/tmp/foo", fileEvent: "change" }, { threadId: "t1" });
  assert.deepEqual(created[0].config, { path: "/tmp/foo", event: "change" });

  await registry.execute("manage_triggers", { action: "create", type: "process", instruction: "x", pid: 123 }, { threadId: "t1" });
  assert.deepEqual(created[1].config, { pid: 123, commandMatch: null });

  await registry.execute("manage_triggers", { action: "create", type: "event", instruction: "x", eventName: "voip-call-ended", matchField: "callId", matchValue: "42" }, { threadId: "t1" });
  assert.deepEqual(created[2].config, { eventName: "voip-call-ended", matchField: "callId", matchValue: "42" });
});

test("manage_triggers list/cancel delegate to the agent service", async () => {
  const agentService = {
    listTriggers: () => [{ id: "a" }],
    cancelTrigger: (id) => ({ success: id === "a" }),
  };
  const registry = registryWithAgentService(agentService);

  const listResult = await registry.execute("manage_triggers", { action: "list" }, { threadId: "t1" });
  assert.deepEqual(listResult, { ok: true, triggers: [{ id: "a" }] });

  assert.match((await registry.execute("manage_triggers", { action: "cancel" }, { threadId: "t1" })).error, /triggerId is required/);
  assert.deepEqual(await registry.execute("manage_triggers", { action: "cancel", triggerId: "a" }, { threadId: "t1" }), { success: true });
  assert.deepEqual(await registry.execute("manage_triggers", { action: "cancel", triggerId: "missing" }, { threadId: "t1" }), { success: false });
});

// "Remind me in one minute": the model does not know the clock, so it guessed an absolute time,
// checked `date`, cancelled and created again -- three approvals for one reminder (2026-12-04).
test("manage_triggers schedule takes a relative delay and says when it will fire", async () => {
  const created = [];
  const agentService = { createTrigger: (params) => { created.push(params); return { id: "trig-1", ...params }; } };
  const registry = registryWithAgentService(agentService);
  const before = Date.now();
  const result = await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "Remind the user to stretch.", inSeconds: 60 }, { threadId: "t1" });
  assert.equal(result.ok, true, result.error);
  const due = new Date(created[0].config.atISO).getTime();
  assert.ok(due >= before + 59000 && due <= Date.now() + 61000, `due ${created[0].config.atISO}`);
  assert.equal(result.firesAt, created[0].config.atISO);
  assert.match((await registry.execute("manage_triggers", { action: "create", type: "schedule", instruction: "x", inSeconds: -5 }, { threadId: "t1" })).error, /inSeconds|atISO/);
});
