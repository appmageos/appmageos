// The conversation list draws a page at a time and is not redrawn when nothing in it
// changed; streamed words are drawn once per frame. Budgets are for 1600 conversations.
import { test } from "node:test";
import assert from "node:assert/strict";

const N = 1600;
const UNCHANGED_RENDER_BUDGET_MS = 8;

function fakeDocument() {
  const el = () => ({ className: "", innerHTML: "", textContent: "", style: {}, dataset: {}, appendChild() {}, remove() {}, setAttribute() {},
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], classList: { toggle() {}, add() {}, remove() {} } });
  return { createElement: el };
}

async function sidebar() {
  globalThis.document = fakeDocument();
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  const sb = new AgentThreadSidebar({ t: (k) => k, rpc: async () => [] }, {});
  sb.listEl = { innerHTML: "", appendChild() {}, scrollTop: 0, clientHeight: 0, scrollHeight: 0 };
  let drawn = 0;
  sb._renderItem = (thread, active, seen) => { seen.add(thread.threadId); drawn += 1; };
  return { sb, drawn: () => drawn, reset: () => { drawn = 0; } };
}

const threads = () => Array.from({ length: N }, (_, i) => ({ threadId: `t${i}`, title: `Chat ${i}`, updatedAt: Date.now() - i * 1000, pinned: false, unreadCount: 0 }));

test("the list draws one page, with the open conversation even when it is further down", async () => {
  const { sb, drawn } = await sidebar();
  const list = threads();
  sb.render({ threads: list, activeThreadId: "t1500" });
  assert.equal(drawn(), 81, "80 conversations and the open one");
});

test("an unchanged list is not drawn again; a changed title is", async () => {
  const { sb, drawn, reset } = await sidebar();
  const list = threads();
  sb.render({ threads: list, activeThreadId: "t0" });
  reset();
  // Processor time, not elapsed time: on a busy machine the test waits for its turn, which is not the list's work.
  const started = process.cpuUsage();
  for (let i = 0; i < 20; i += 1) sb.render({ threads: list, activeThreadId: "t0" });
  const used = process.cpuUsage(started);
  const perRender = (used.user + used.system) / 1000 / 20;
  assert.equal(drawn(), 0, "twenty streamed words, no list redraws");
  assert.ok(perRender < UNCHANGED_RENDER_BUDGET_MS, `an unchanged list took ${perRender.toFixed(2)} ms of processor time (budget ${UNCHANGED_RENDER_BUDGET_MS})`);
  list[3].title = "Renamed";
  sb.render({ threads: list, activeThreadId: "t0" });
  assert.ok(drawn() > 0);
});

test("streamed words are drawn once per frame; a direct draw drops the pending one", async () => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const frames = [];
  const raf = globalThis.requestAnimationFrame, caf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
  globalThis.cancelAnimationFrame = (id) => { frames[id - 1] = null; };
  try {
    const app = Object.create(OsAgentApp.prototype);
    let draws = 0;
    const realRenderAll = OsAgentApp.prototype._renderAll;
    app._agentDisposed = false;
    app._renderAll = function () { if (this._renderFrame) { cancelAnimationFrame(this._renderFrame); this._renderFrame = null; } draws += 1; };
    for (let i = 0; i < 100; i += 1) app._renderSoon();
    assert.equal(frames.length, 1, "one frame asked for");
    frames[0]();
    assert.equal(draws, 1);
    app._renderSoon();
    app._renderAll();
    assert.equal(frames.at(-1), null, "the pending frame is dropped by a direct draw");
    assert.ok(realRenderAll.toString().includes("_renderFrame"), "the real _renderAll drops a pending frame too");
  } finally {
    globalThis.requestAnimationFrame = raf; globalThis.cancelAnimationFrame = caf;
  }
});

// STUDIO-capture: a recording shows only the conversations started for it; earlier chats are hidden, not touched.
test("the since filter lists only conversations started after a time, and is not offered in the menu", async () => {
  const { sb } = await sidebar();
  const { filterThreads, AGENT_THREAD_FILTERS } = await import("../src/client/components/AgentThreadSidebar.js");
  const t0 = Date.parse("2026-12-09T10:00:00Z");
  const list = [
    { threadId: "old", title: "Owner chat", createdAt: t0 - 86400000, updatedAt: t0 + 5000 },
    { threadId: "new", title: "Showcase", createdAt: t0 + 1000, updatedAt: t0 + 2000 },
    { threadId: "gone", title: "Archived new", createdAt: t0 + 3000, archived: true },
  ];
  assert.deepEqual(filterThreads(list, "since", { since: t0 }).map(t => t.threadId), ["new"]);
  assert.deepEqual(filterThreads(list, "all").map(t => t.threadId), ["old", "new"]);
  assert.equal(AGENT_THREAD_FILTERS.since.menu, false);
  const shown = [];
  sb._renderItem = (thread, active, seen) => { seen.add(thread.threadId); shown.push(thread.threadId); };
  sb.setFilter("since", { since: t0 });
  sb.render({ threads: list, activeThreadId: null });
  assert.deepEqual(shown, ["new"]);
  assert.throws(() => sb.setFilter("since", {}), /needs a time/);
});
