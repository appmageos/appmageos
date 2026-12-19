// The Assistant's conversation list a page at a time. A real machine had 1616
// conversations: the full list took ~350 ms (one profile file read per thread) and the sidebar
// rebuilt all of them on every streamed word. Budgets here are for that size.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const N = 1600;
const PAGE_BUDGET_MS = 120; // one page from 1600 conversations, including the count

async function bigStore() {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-threadpage-")));
  await store._ensure();
  const ops = [];
  for (let i = 0; i < N; i += 1) {
    ops.push(store._createThreadRow(`t${i}`, { title: i % 100 === 0 ? `Budget plan ${i}` : `Chat ${i}`, pinned: i === 1500, starred: i % 7 === 0,
      archived: i % 50 === 1, unreadCount: i % 13 === 0 ? 2 : 0, createdAt: i, updatedAt: 10_000 + i }));
  }
  ops.push(store._createThreadRow("voip-1", { title: "call", createdAt: 1, updatedAt: 99_999 }));
  ops.push(store._createThreadRow("subagent-1", { title: "child", createdAt: 1, updatedAt: 99_998 }));
  await Promise.all(ops);
  return store;
}

test("a page is pinned first, then newest; with the total, filters, search and the open thread", async () => {
  const store = await bigStore();
  try {
    const started = performance.now();
    const page = await store.listThreadPage({ limit: 100 });
    const ms = performance.now() - started;
    assert.equal(page.total, N, "calls and sub-agent threads never count");
    assert.equal(page.threads.length, 100);
    assert.equal(page.threads[0].threadId, "t1500", "pinned first");
    assert.equal(page.threads[1].threadId, "t1599", "then newest");
    assert.ok(ms < PAGE_BUDGET_MS, `a page took ${ms.toFixed(1)} ms (budget ${PAGE_BUDGET_MS})`);

    const next = await store.listThreadPage({ limit: 100, offset: 100 });
    assert.equal(next.threads[0].threadId, "t1499");

    const withOpen = await store.listThreadPage({ limit: 10, include: ["t3", "t1599"] });
    assert.deepEqual(withOpen.threads.slice(-1).map((t) => t.threadId), ["t3"], "the open conversation outside the page is added once");
    assert.equal(withOpen.threads.length, 11);

    assert.equal((await store.listThreadPage({ filter: "all", limit: 1 })).total, N - N / 50);
    assert.equal((await store.listThreadPage({ filter: "archived", limit: 1 })).total, N / 50);
    const found = await store.listThreadPage({ query: "budget PLAN", limit: 100 });
    assert.equal(found.total, N / 100);
    assert.ok(found.threads.every((t) => t.title.startsWith("Budget plan")));
    assert.equal((await store.listThreadPage({ query: "%" })).total, 0, "LIKE wildcards are literal");
    assert.ok(Array.isArray(await store.listThreads()), "the full list is unchanged for its other callers");
  } finally {
    await store.close();
  }
});

test("the service reads profiles only for the page's rows", async () => {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  const all = Array.from({ length: N }, (_, i) => ({ threadId: `t${i}`, title: `Chat ${i}`, updatedAt: i, pinned: false }));
  let reads = 0;
  svc._threadPermissionStoreForCurrentUser = () => ({ getProfileState: async () => { reads += 1; return { mode: "assisted" }; } });
  svc._storeForCurrentUser = () => ({
    listThreads: async () => all,
    listThreadPage: async ({ limit }) => ({ threads: all.slice(0, limit), total: all.length, offset: 0, limit }),
  });
  const page = await svc.listThreadPage({ limit: 100 });
  assert.equal(page.total, N);
  assert.equal(page.threads.length, 100);
  assert.equal(page.threads[0].mode, "assisted");
  assert.equal(reads, 100);
  // A store without paging is paged by the service (pinned first, newest first).
  svc._storeForCurrentUser = () => ({ listThreads: async () => all });
  const fallback = await svc.listThreadPage({ limit: 5 });
  assert.deepEqual(fallback.threads.map((t) => t.threadId), ["t1599", "t1598", "t1597", "t1596", "t1595"]);
});
