// One turn at a time per thread. On the old code converse() never checked for a
// running turn, so a trigger, a voice utterance and a typed message ran concurrently on one
// thread and interleaved its history.
import { test } from "node:test";
import assert from "node:assert/strict";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { ThreadRunQueue } from "../src/server/ai/runs/ThreadRunQueue.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** converse() with a tool loop whose turns finish only when the test says so. */
function harness({ inboxRows = [] } = {}) {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc.triggerRunner = {};
  svc._activeControllers = new Map();
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };
  const history = [];
  const inbox = [...inboxRows];
  let nextId = 100;
  const store = {
    loadAgentContext: async () => [],
    append: async (threadId, messages) => history.push(...messages.map((m) => ({ threadId, role: m.role, content: m.content, interrupted: m.interrupted }))),
    incrementUnread: async () => {},
    inboxAdd: async (threadId, item) => { const id = nextId++; inbox.push({ id, threadId, kind: item.kind, payload: item.payload, state: "queued" }); return id; },
    inboxMarkRunning: async (id) => { const row = inbox.find((r) => r.id === id); if (row) row.state = "running"; },
    inboxRemove: async (id) => { const i = inbox.findIndex((r) => r.id === id); if (i >= 0) inbox.splice(i, 1); },
    inboxList: async () => inbox.map((r) => ({ ...r })),
  };
  svc._storeForCurrentUser = () => store;
  svc._autoTitleIfNeeded = async () => {};
  svc.resolvePermissionPolicy = () => ({});
  svc.getAgentConfig = async () => ({ enabled: true, systemPrompt: "Base.", provider: "openai", model: "gpt-x" });
  svc._maybeNotifyQualityWarning = async () => {};
  svc._broadcastTurnOutcome = () => {};

  const running = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  svc.toolLoop = {
    isThreadRunning: () => false,
    findPendingApprovalByThread: () => null,
    startTurn: (ctx, text) => new Promise((resolve) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      running.push({ threadId: ctx.threadId, text, finish: () => { concurrent -= 1; resolve({ type: "message", message: { role: "assistant", content: `re: ${text}`, timestamp: Date.now() } }); } });
    }),
  };
  svc._handleLoopOutcome = async (threadId, st, outcome) => { await st.append(threadId, [outcome.message]); return outcome; };
  return { svc, history, inbox, running, stats: () => ({ maxConcurrent }) };
}

async function finishAll(h) {
  for (let i = 0; i < 20; i++) {
    await tick();
    const next = h.running.shift();
    if (next) next.finish();
  }
}

test("two messages on one thread run one after the other, never interleaved", async () => {
  const h = harness();
  const a = h.svc.converse("t1", "first", {});
  const b = h.svc.converse("t1", "second", { wakeKind: "trigger" });
  await finishAll(h);
  await Promise.all([a, b]);
  assert.equal(h.stats().maxConcurrent, 1);
  assert.deepEqual(h.history.map((m) => m.content), ["first", "re: first", "second", "re: second"]);
});

test("different threads still run at the same time", async () => {
  const h = harness();
  const a = h.svc.converse("t1", "one", {});
  const b = h.svc.converse("t2", "two", {});
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(h.stats().maxConcurrent, 2);
  await finishAll(h);
  await Promise.all([a, b]);
});

test("while busy, the user's message runs before an earlier-queued trigger", async () => {
  const h = harness();
  const first = h.svc.converse("t1", "working", {});
  for (let i = 0; i < 5; i++) await tick();
  const trigger = h.svc.converse("t1", "trigger fired", { wakeKind: "trigger" });
  const user = h.svc.converse("t1", "user asks", {});
  await finishAll(h);
  await Promise.all([first, trigger, user]);
  const order = h.history.filter((m) => m.role === "user").map((m) => m.content);
  assert.deepEqual(order, ["working", "user asks", "trigger fired"]);
});

test("Stop all drops what is queued; the status shows running and queued items", async () => {
  const h = harness();
  const first = h.svc.converse("t1", "working", {});
  for (let i = 0; i < 5; i++) await tick();
  const queued = h.svc.converse("t1", "later", { wakeKind: "job" });
  for (let i = 0; i < 5; i++) await tick();
  const status = await h.svc.getActiveTurnStatus("t1");
  assert.equal(status.queue.running, "user");
  assert.equal(status.queue.queued, 1);
  const stopped = await h.svc.stopAll("t1");
  assert.equal(stopped.cancelled, 1);
  assert.deepEqual(await queued, { type: "cancelled", reason: "stopped by user" });
  await finishAll(h);
  await first;
  assert.ok(!h.history.some((m) => m.content === "later"));
});

test("queued items are written to the inbox and removed once they have run", async () => {
  const h = harness();
  const first = h.svc.converse("t1", "a", {});
  const second = h.svc.converse("t1", "b", {});
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(h.inbox.map((r) => [r.payload.text, r.state]), [["a", "running"], ["b", "queued"]]);
  await finishAll(h);
  await Promise.all([first, second]);
  assert.equal(h.inbox.length, 0);
});

// Work is never abandoned (2026-12-06): a turn cut off before it
// recorded a step is run again, with a note saying so; an earlier change had dropped it.
test("after a restart: a cut-off turn is run again with a note, a waiting item runs again", async () => {
  const h = harness({ inboxRows: [
    { id: 1, threadId: "t1", kind: "user", payload: { text: "was running", options: {} }, state: "running" },
    { id: 2, threadId: "t1", kind: "trigger", payload: { text: "was waiting", options: {} }, state: "queued" },
  ] });
  const now = h.svc.converse("t9", "first after restart", {});
  await finishAll(h);
  await now;
  for (let i = 0; i < 10; i++) await tick();
  await finishAll(h);
  assert.ok(h.history.some((m) => m.threadId === "t1" && m.interrupted));
  assert.ok(h.history.some((m) => m.threadId === "t1" && m.content === "re: was waiting"));
  assert.ok(h.history.some((m) => m.threadId === "t1" && m.content === "re: was running"), "a cut-off turn is run again");
  assert.ok(h.history.some((m) => m.threadId === "t1" && /running it again/u.test(m.content || "")), "and the conversation says so");
});

test("ThreadRunQueue coalesces repeated items with the same key", async () => {
  const queue = new ThreadRunQueue();
  let release;
  const blocker = queue.submit("t", { kind: "user" }, () => new Promise((r) => { release = r; }));
  const runs = [];
  const m1 = queue.submit("t", { kind: "monitor", coalesceKey: "disk" }, ({ count }) => { runs.push(count); return count; });
  const m2 = queue.submit("t", { kind: "monitor", coalesceKey: "disk" }, ({ count }) => { runs.push(count); return count; });
  assert.equal(m1, m2);
  await tick();
  release("done");
  await blocker;
  assert.equal(await m1, 2);
  assert.deepEqual(runs, [2]);
});

// Each queued item runs in its own submitter's context, inside the queue's wrap (the
// Assistant's job grant). On the old code a waiting item ran in whichever context drained the
// queue -- the previous item's -- and nothing wrapped it, so a turn had no grant of its own.
test("each item runs in its own submitter's context, inside wrap", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const als = new AsyncLocalStorage();
  const wrapped = [];
  const queue = new ThreadRunQueue({ log: quiet, wrap: (threadId, fn, item) => { wrapped.push(`${threadId}:${item.label}`); return als.run({ ...als.getStore(), grant: `turn:${threadId}` }, fn); } });
  let releaseFirst;
  const first = als.run({ who: "window" }, () => queue.submit("t1", { kind: "user", label: "a" }, () => { const store = als.getStore(); return new Promise((resolve) => { releaseFirst = () => resolve(store); }); }));
  const second = als.run({ who: "timer" }, () => queue.submit("t1", { kind: "trigger", label: "b" }, async () => als.getStore()));
  await tick();
  releaseFirst();
  assert.deepEqual(await first, { who: "window", grant: "turn:t1" });
  assert.deepEqual(await second, { who: "timer", grant: "turn:t1" });
  assert.deepEqual(wrapped, ["t1:a", "t1:b"]);
});
