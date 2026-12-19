import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-triggerstore-"));
}

test("list() on a fresh store returns an empty array, not a throw", async () => {
  const store = new AgentTriggerStore(tmpDir());
  assert.deepEqual(await store.list(), []);
});

test("create() assigns an id, defaults enabled true, and round-trips through list()/get()", async () => {
  const store = new AgentTriggerStore(tmpDir());
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: "2026-01-01T00:00:00.000Z" }, instruction: "check in" });
  assert.ok(trigger.id);
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.lastFiredAt, null);
  assert.deepEqual(await store.list(), [trigger]);
  assert.deepEqual(await store.get(trigger.id), trigger);
});

test("create() with no targetThreadId stores null (the 'start a new thread each fire' sentinel)", async () => {
  const store = new AgentTriggerStore(tmpDir());
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: null, type: "event", config: { eventName: "voip-call-ended" }, instruction: "log it" });
  assert.equal(trigger.targetThreadId, null);
});

test("update() merges a patch and persists it; returns null for an unknown id", async () => {
  const store = new AgentTriggerStore(tmpDir());
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: "2026-01-01T00:00:00.000Z" }, instruction: "x" });
  const updated = await store.update(trigger.id, { enabled: false, lastFiredAt: "2026-01-01T00:05:00.000Z" });
  assert.equal(updated.enabled, false);
  assert.equal(updated.lastFiredAt, "2026-01-01T00:05:00.000Z");
  assert.equal(updated.instruction, "x"); // untouched fields survive the merge
  assert.equal(await store.update("does-not-exist", { enabled: false }), null);
});

test("remove() drops the trigger; removing an unknown id is a harmless no-op", async () => {
  const store = new AgentTriggerStore(tmpDir());
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: {}, instruction: "x" });
  await store.remove(trigger.id);
  assert.deepEqual(await store.list(), []);
  await store.remove("does-not-exist"); // must not throw
});

test("a second AgentTriggerStore instance pointed at the same dir sees writes from the first", async () => {
  const dir = tmpDir();
  const storeA = new AgentTriggerStore(dir);
  const trigger = await storeA.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: {}, instruction: "x" });
  const storeB = new AgentTriggerStore(dir);
  assert.deepEqual(await storeB.get(trigger.id), trigger);
});
