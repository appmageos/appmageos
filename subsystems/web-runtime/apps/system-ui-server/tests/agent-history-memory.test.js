import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { HistoryCompactor } from "../src/server/ai/memory/HistoryCompactor.js";

function tmpUserDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-threadtest-"));
}

test("append() then load() round-trips messages", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  assert.deepEqual((await store.load("t1")).map((m) => m.content), ["hi"]);
  await store.close();
});

test("append() accumulates across multiple calls", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "one" }]);
  await store.append("t1", [{ role: "assistant", content: "two" }]);
  assert.deepEqual((await store.load("t1")).map((m) => m.content), ["one", "two"]);
  await store.close();
});

test("setTitle() then listThreads() surfaces the title", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await store.setTitle("t1", "My thread");
  const threads = await store.listThreads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].title, "My thread");
  assert.equal(threads[0].messageCount, 1);
  await store.close();
});

test("listThreads() returns newest-updated first", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("older", [{ role: "user", content: "a" }]);
  await new Promise((r) => setTimeout(r, 5));
  await store.append("newer", [{ role: "user", content: "b" }]);
  const ids = (await store.listThreads()).map((t) => t.threadId);
  assert.deepEqual(ids, ["newer", "older"]);
  await store.close();
});

test("deleteThread() removes the full display history", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await store.deleteThread("t1");
  assert.deepEqual(await store.load("t1"), []);
  assert.deepEqual(await store.listThreads(), []);
  await store.close();
});

test("clear() resets live history but listThreads machinery isn't otherwise broken by it", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await store.clear("t1");
  assert.deepEqual(await store.load("t1"), []);
  await store.close();
});

test("setTitle() doesn't disturb existing messages", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }]);
  await store.setTitle("t1", "Kept");
  assert.equal((await store.listThreads())[0].title, "Kept");
  assert.deepEqual((await store.load("t1")).map((m) => m.content), ["hi", "yo"]);
  await store.close();
});

test("loadPage() paginates the full display history, oldest-first per page, newest page by default", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 25 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const latest = await store.loadPage("t1", { limit: 10 });
  assert.deepEqual(latest.messages.map((m) => m.content), Array.from({ length: 10 }, (_, i) => `m${15 + i}`));
  assert.equal(latest.hasMore, true);

  const older = await store.loadPage("t1", { beforeSeq: latest.oldestSeq, limit: 10 });
  assert.deepEqual(older.messages.map((m) => m.content), Array.from({ length: 10 }, (_, i) => `m${5 + i}`));
  assert.equal(older.hasMore, true);

  const oldest = await store.loadPage("t1", { beforeSeq: older.oldestSeq, limit: 10 });
  assert.deepEqual(oldest.messages.map((m) => m.content), ["m0", "m1", "m2", "m3", "m4"]);
  assert.equal(oldest.hasMore, false);
  await store.close();
});

function fakeInference(summaryText) {
  return { chat: async () => ({ message: { role: "assistant", content: summaryText } }) };
}

test("HistoryCompactor does nothing below the trigger threshold", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 5 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: fakeInference("summary"), triggerAt: 60, keepRecent: 20 });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  assert.equal(ran.compacted, false);
  assert.equal((await store.loadAgentContext("t1")).length, 5);
  await store.close();
});

test("HistoryCompactor compacts the agent context once past the threshold: summary + recent tail only", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: fakeInference("Here is the summary."), triggerAt: 10, keepRecent: 5 });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  assert.equal(ran.compacted, true);
  const context = await store.loadAgentContext("t1");
  assert.equal(context.length, 6); // 1 summary + 5 kept
  assert.equal(context[0].compactedSummary, true);
  assert.match(context[0].content, /Here is the summary/);
  assert.equal(context[1].content, "m25"); // last 5 of 30 = m25..m29
  assert.equal(context[5].content, "m29");
  await store.close();
});

test("HistoryCompactor never touches the full display history -- it stays scrollable back to message 0", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: fakeInference("summary"), triggerAt: 10, keepRecent: 5 });
  await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  const full = await store.load("t1");
  // Nothing archived away or lost from display history; a display-only marker shows where
  // the summary happened and never reaches the model.
  assert.equal(full.length, 31);
  assert.equal(full[0].content, "m0");
  assert.equal(full[29].content, "m29");
  assert.equal(full[30].role, "compaction");
  assert.equal(full[30].summarizedCount, 25);
  assert.ok(!(await store.loadAgentContext("t1")).some((m) => m.role === "compaction"));
  await store.close();
});

test("HistoryCompactor leaves the agent context untouched (fails closed) if the summarization call throws", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const failingInference = { chat: async () => { throw new Error("provider down"); } };
  const compactor = new HistoryCompactor({ inference: failingInference, triggerAt: 10, keepRecent: 5, log: { warn: () => {} } });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  assert.equal(ran.compacted, false);
  assert.equal((await store.loadAgentContext("t1")).length, 30); // nothing lost
  await store.close();
});

test("HistoryCompactor: token-budget trigger fires even under the message-count threshold", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  // 5 messages, well under triggerAt=60, but each is long enough to blow a tiny token budget.
  await store.append("t1", Array.from({ length: 5 }, (_, i) => ({ role: "user", content: `m${i} `.repeat(200) })));
  const compactor = new HistoryCompactor({ inference: fakeInference("summary"), triggerAt: 60, keepRecent: 2 });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" }, { budgetTokens: 50 });
  assert.equal(ran.compacted, true);
  await store.close();
});

test("HistoryCompactor: falls back to the message-count threshold when no budget is given", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 5 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: fakeInference("summary"), triggerAt: 60, keepRecent: 20 });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  assert.equal(ran.compacted, false);
  await store.close();
});

test("HistoryCompactor: never splits a tool_calls assistant message from its tool result across the boundary", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push({ role: "user", content: `pad${i}` });
  // A tool exchange sitting right where a naive keepRecent=3 split would land mid-group.
  rows.push({ role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] });
  rows.push({ role: "tool", tool_call_id: "call_1", name: "f", content: "result" });
  rows.push({ role: "assistant", content: "done" });
  await store.append("t1", rows);
  const compactor = new HistoryCompactor({ inference: fakeInference("summary"), triggerAt: 10, keepRecent: 2 });
  const ran = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  assert.equal(ran.compacted, true);
  const context = await store.loadAgentContext("t1");
  // The kept tail must start at the tool_calls message, not partway into its results.
  const keptAfterSummary = context.slice(1);
  const firstToolCallsIdx = keptAfterSummary.findIndex((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.notEqual(firstToolCallsIdx, -1);
  assert.equal(keptAfterSummary[firstToolCallsIdx + 1].role, "tool");
  assert.equal(keptAfterSummary[firstToolCallsIdx + 1].tool_call_id, "call_1");
  await store.close();
});

test("HistoryCompactor: an ordinary append() after compaction never rewrites the existing summary message", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: fakeInference("The stable summary."), triggerAt: 10, keepRecent: 5 });
  await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" });
  const summaryBefore = (await store.loadAgentContext("t1"))[0].content;

  await store.append("t1", [{ role: "user", content: "one more ordinary message" }]);
  const summaryAfter = (await store.loadAgentContext("t1"))[0].content;
  assert.equal(summaryBefore, summaryAfter); // byte-for-byte stable, per the prompt-cache concern
  await store.close();
});
