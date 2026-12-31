import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";
import { AgentTriggerRunner } from "../src/server/ai/triggers/AgentTriggerRunner.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function tmpStore() {
  return new AgentTriggerStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-triggerrunner-")));
}

function fakeIo() {
  const handlers = new Map();
  return {
    on(name, handler) { handlers.set(name, handler); },
    off(name) { handlers.delete(name); },
    emit(name, payload) { handlers.get(name)?.(payload); },
  };
}

// Poll instead of sleeping a fixed time: _fire does locked file I/O before
// converse(), which can take well over 20ms when the whole suite runs.
async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
}

function fakeAppServer(io) {
  return { io, getService: async () => null };
}

test("a due schedule trigger fires exactly once and disables itself (no repeatEveryMs)", async () => {
  const store = tmpStore();
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: new Date(Date.now() - 1000).toISOString() }, instruction: "do the thing" });
  const converseCalls = [];
  const agentService = { converse: async (threadId, text, options) => { converseCalls.push({ threadId, text, options }); return { type: "message" }; } };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store, log: fakeLog() });

  await runner._sweep();

  assert.equal(converseCalls.length, 1);
  assert.equal(converseCalls[0].threadId, "t1");
  assert.match(converseCalls[0].text, /do the thing/);
  assert.equal(converseCalls[0].options.wakeInstruction, "do the thing", "the stored instruction travels beside the text");
  assert.equal((await store.get(trigger.id)).enabled, false);
  assert.ok((await store.get(trigger.id)).lastFiredAt);
});

test("a schedule trigger with repeatEveryMs stays enabled and reschedules forward instead of disabling", async () => {
  const store = tmpStore();
  const dueAt = Date.now() - 1000;
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: new Date(dueAt).toISOString(), repeatEveryMs: 60000 }, instruction: "poll" });
  const agentService = { converse: async () => ({ type: "message" }) };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store, log: fakeLog() });

  await runner._sweep();

  const after = await store.get(trigger.id);
  assert.equal(after.enabled, true);
  assert.ok(new Date(after.config.atISO).getTime() > dueAt);
});

test("targetThreadId:null fires into a fresh, deterministically-named thread instead of an existing one", async () => {
  const store = tmpStore();
  await store.create({ createdByThreadId: "t1", targetThreadId: null, type: "schedule", config: { atISO: new Date(Date.now() - 1000).toISOString() }, instruction: "x" });
  const converseCalls = [];
  const agentService = { converse: async (threadId) => { converseCalls.push(threadId); return { type: "message" }; }, inheritPermissions: async () => {} };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store, log: fakeLog() });

  await runner._sweep();

  assert.equal(converseCalls.length, 1);
  assert.notEqual(converseCalls[0], "t1");
  assert.match(converseCalls[0], /^trigger-/);
});

test("an event trigger fires when its named event is emitted on appServer.io, and filters by matchField/matchValue", async () => {
  const store = tmpStore();
  await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "event", config: { eventName: "voip-call-ended", matchField: "callId", matchValue: "call-42" }, instruction: "log the call" });
  const converseCalls = [];
  const agentService = { converse: async (threadId, text) => { converseCalls.push({ threadId, text }); return { type: "message" }; } };
  const io = fakeIo();
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(io), agentService, store, log: fakeLog() });
  await runner._resyncEventListeners();

  io.emit("voip-call-ended", { callId: "call-99" }); // non-matching -- must not fire
  io.emit("voip-call-ended", { callId: "call-42" }); // matching
  assert.ok(await waitFor(() => converseCalls.length >= 1), "matching event never fired");
  await new Promise((r) => setTimeout(r, 100)); // a late non-matching fire would show up here
  assert.equal(converseCalls.length, 1);
  assert.match(converseCalls[0].text, /call-42/);
  assert.match(converseCalls[0].text, /voip-call-ended/);
});

test("a process trigger with a pid fires once the process is no longer alive, and disables itself", async () => {
  const store = tmpStore();
  const store2 = store;
  await store2.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "process", config: { pid: 999999 }, instruction: "cleanup after it" });
  const converseCalls = [];
  const agentService = { converse: async (threadId, text) => { converseCalls.push(text); return { type: "message" }; } };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store: store2, log: fakeLog() });

  await runner._sweep();

  assert.equal(converseCalls.length, 1);
  assert.equal((await store2.list())[0].enabled, false);
});

test("a disabled trigger is never fired by the sweep", async () => {
  const store = tmpStore();
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: new Date(Date.now() - 1000).toISOString() }, instruction: "x" });
  await store.update(trigger.id, { enabled: false });
  const converseCalls = [];
  const agentService = { converse: async () => { converseCalls.push(1); return { type: "message" }; } };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store, log: fakeLog() });

  await runner._sweep();

  assert.equal(converseCalls.length, 0);
});

test("_fire is re-entrancy guarded: concurrent fires for the same trigger id only run converse() once", async () => {
  const store = tmpStore();
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "event", config: { eventName: "x" }, instruction: "x" });
  let resolveConverse;
  const converseStarted = [];
  const agentService = {
    converse: async () => {
      converseStarted.push(1);
      await new Promise((r) => { resolveConverse = r; });
      return { type: "message" };
    },
  };
  const runner = new AgentTriggerRunner({ appServer: fakeAppServer(fakeIo()), agentService, store, log: fakeLog() });

  const firstFire = runner._fire(trigger.id, "first");
  const secondFire = runner._fire(trigger.id, "second"); // fires while the first is still in-flight
  assert.ok(await waitFor(() => converseStarted.length >= 1), "first fire never reached converse()");
  await new Promise((r) => setTimeout(r, 100)); // the second must not start meanwhile
  assert.equal(converseStarted.length, 1);
  resolveConverse();
  await Promise.all([firstFire, secondFire]);
});
