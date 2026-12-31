// A conversation that is deleted or cleared while the Assistant works in it stays deleted: the turn ends first.
// Before, its last reply was stored afterwards and the conversation came back with only that in it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";
import { ThreadRunQueue } from "../src/server/ai/runs/ThreadRunQueue.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

/** The service with a real store and queue, and a turn that writes its last words after it is stopped. */
async function working(t, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "delete-working-"));
  const store = new SqliteThreadStore(dir);
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  const service = new AIAgentService({ getService: async () => null, io: { emit() {} } }, {});
  service.log = { info() {}, warn() {}, error() {}, debug() {} };
  service._activeControllers = new Map();
  service.toolLoop = { dropSteers: () => 0 };
  service._storeForCurrentUser = () => store;
  service._approvalRouter = () => ({ list: async () => [], forget: async () => {} });
  service._subAgents = () => ({ closeThread: async () => {}, childThreadsBelow: async () => [], list: async () => [] });
  service._threadPermissionStoreForCurrentUser = () => ({ deleteAll: async () => {} });
  service.triggerStore = new AgentTriggerStore(dir);
  service.triggerRunner = { resync: async () => {} };
  service.runQueue = new ThreadRunQueue({});
  await store.append("t1", [{ role: "user", content: "write a long story" }]);
  const controller = new AbortController();
  const turn = service.runQueue.submit("t1", { kind: "user" }, async () => {
    service._activeControllers.set("t1", controller);
    await new Promise((resolve) => controller.signal.addEventListener("abort", resolve, { once: true }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await store.append("t1", [{ role: "assistant", content: "Once upon" }]);
    service._activeControllers.delete("t1");
  });
  let queuedRan = false;
  const queued = service.runQueue.submit("t1", { kind: "trigger" }, async () => { queuedRan = true; await store.append("t1", [{ role: "assistant", content: "again" }]); });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await run({ service, store, controller, ended: () => Promise.all([turn, queued]), queuedRan: () => queuedRan });
}

for (const way of ["deleteThread", "clearHistory"]) test(`${way} of a conversation at work: nothing comes back`, (t) => working(t, async ({ service, store, ended, queuedRan }) => {
  assert.deepEqual(await service[way]("t1"), { success: true });
  await ended();
  assert.deepEqual(await store.load("t1"), []);
  assert.deepEqual(await store.listThreads(), []);
  assert.equal(queuedRan(), false, "what waited there doesn't run either");
}));

test("the Assistant can't delete or clear a conversation at work, so not the one it speaks in", (t) => working(t, async ({ service, store, controller, ended }) => {
  for (const way of ["deleteThread", "clearHistory"]) await assert.rejects(runAsAgent(() => service[way]("t1")), { code: "THREAD_BUSY" });
  assert.equal(controller.signal.aborted, false, "and its work goes on");
  assert.equal((await store.load("t1")).length, 1);
  await service.stopTurn("t1"); await ended();
  assert.deepEqual(await runAsAgent(() => service.deleteThread("t1")), { success: true });
  assert.deepEqual(await store.listThreads(), []);
}));
