import test from "node:test";
import assert from "node:assert/strict";
import { createLatestCommandQueue } from "../src/client/core/LatestCommandQueue.js";

test("continuous inputs retain final values with bounded work", async () => {
  const writes = [];
  const queue = createLatestCommandQueue(async value => writes.push(value));
  for (let i = 0; i < 100; i++) queue.enqueue("volume", i);
  queue.enqueue("other", "preserved");
  assert.equal(queue.pendingCount, 2);
  await queue.flush();
  assert.deepEqual(writes, [99, "preserved"]);
});
test("in-flight input retains latest successor and disposal cancels pending writes", async () => {
  let release;
  const writes = [], signals = [];
  const queue = createLatestCommandQueue(async (value, { signal }) => { writes.push(value); signals.push(signal); await new Promise(resolve => { release = resolve; }); });
  queue.enqueue("volume", 0);
  await Promise.resolve();
  for (let i = 1; i <= 100; i++) queue.enqueue("volume", i);
  assert.equal(queue.pendingCount, 1);
  queue.dispose();
  assert.equal(signals[0].aborted, true);
  release(); await queue.flush();
  assert.deepEqual(writes, [0]);
  assert.throws(() => queue.enqueue("volume", 101), { code: "TARGET_NOT_READY" });
});
test("queue reports failures and does not retry a failed mutation", async () => {
  assert.throws(() => createLatestCommandQueue(() => {}, { maxKeys: Infinity }), { code: "INVALID_QUEUE_CONFIG" });
  const errors = [], writes = [];
  const queue = createLatestCommandQueue(async value => { writes.push(value); throw new Error("owned failure"); }, { onError: error => errors.push(error.message), maxKeys: 1 });
  queue.enqueue("first", 1);
  assert.throws(() => queue.enqueue("second", 2), { code: "INPUT_QUEUE_LIMIT" });
  await queue.flush();
  assert.deepEqual(writes, [1]); assert.deepEqual(errors, ["owned failure"]);
});
