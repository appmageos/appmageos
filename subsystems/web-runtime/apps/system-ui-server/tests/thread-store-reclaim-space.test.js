// Deleted conversations (14.5k leftover probe threads on a test laptop) left threads.db at
// 299 MB: SQLite reuses free pages but never gives them back to the disk. reclaimFreeSpace
// compacts the file once a large share of it is free, keeps every remaining conversation, and is
// a no-op otherwise. On the old code there was no such step and the file never shrank.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

const big = "x".repeat(8000);

test("deleting most conversations then reclaiming shrinks threads.db and keeps the rest", async () => {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-reclaim-")));
  for (let i = 0; i < 40; i++) {
    await store.append(`probe-${i}`, Array.from({ length: 10 }, (_, n) => ({ role: "user", content: `${big} ${i}-${n}` })));
  }
  await store.append("keep", [{ role: "user", content: "a real conversation" }]);
  const opts = { minFreeBytes: 512 * 1024, minFraction: 0.25 };
  assert.equal((await store.reclaimFreeSpace(opts)).vacuumed, false, "nothing deleted yet: no-op");
  for (let i = 0; i < 40; i++) await store.deleteThread(`probe-${i}`);
  const result = await store.reclaimFreeSpace(opts);
  assert.equal(result.vacuumed, true);
  assert.ok(result.afterBytes < result.sizeBytes / 4, `file shrank: ${result.sizeBytes} -> ${result.afterBytes}`);
  assert.equal(fs.statSync(store.dbPath).size, result.afterBytes);
  assert.deepEqual((await store.load("keep")).map((m) => m.content), ["a real conversation"]);
  assert.equal((await store.searchMessages("real conversation")).length, 1, "search index intact");
  assert.equal((await store.reclaimFreeSpace(opts)).vacuumed, false, "second run: no-op");
  await store.close();
});

test("a small deletion is left alone", async () => {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-reclaim-")));
  for (let i = 0; i < 10; i++) await store.append(`t-${i}`, [{ role: "user", content: `${big} ${i}` }]);
  await store.deleteThread("t-0");
  assert.equal((await store.reclaimFreeSpace({ minFreeBytes: 1, minFraction: 0.25 })).vacuumed, false);
  await store.close();
});
