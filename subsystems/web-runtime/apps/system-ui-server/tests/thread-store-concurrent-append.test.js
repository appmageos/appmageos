// 2026-12-06: a voice steer stored while the turn stored its own messages got the same seq
// ("UNIQUE constraint failed: messages.thread_id, messages.seq") and was lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

test("appends to one thread at the same moment all keep their messages, in order", async () => {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-concurrent-append-")));
  await store.append("t1", [{ role: "user", content: "first" }]);
  await Promise.all([
    store.append("t1", [{ role: "assistant", content: "reply" }]),
    store.append("t1", [{ role: "user", content: "steer", steered: true }]),
    store.append("t1", [{ role: "user", content: "another" }]),
  ]);
  const messages = await store.load("t1");
  assert.deepEqual(messages.map((m) => m.content), ["first", "reply", "steer", "another"]);
});
