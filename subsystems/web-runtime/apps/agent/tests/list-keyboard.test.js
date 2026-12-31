// The conversation list with the keyboard alone: reached by Tab, arrows move, Enter opens.
import test from "node:test";
import assert from "node:assert/strict";
import { key, openAgent, settle } from "./fixtures/agent-window.js";

const threads = ["t1", "t2", "t3"].map((threadId, i) => ({ threadId, title: `Chat ${i + 1}`, updatedAt: Date.now() - i * 1000, messageCount: 1 }));
async function withWindow(run) {
  const w = await openAgent({ launch: "t1", server: (method) => ({
    "AiAgentRpc.listThreadPage": { threads: structuredClone(threads), total: 3 },
    "AiAgentRpc.searchThreadMessages": [{ threadId: "t2", title: "Chat 2", snippet: "found one", messageIndex: 0, role: "user" }, { threadId: "t3", title: "Chat 3", snippet: "found two", messageIndex: 0, role: "user" }],
  }[method]) });
  try { await run(w, () => w.doc.activeElement.textContent, () => w.app.sidebar._openables().filter((el) => String(el.tabIndex) === "0")); } finally { w.close(); }
}

test("Tab reaches the open conversation; arrows, Home and End move; Enter opens", async () => {
  await withWindow(async (w, at, stops) => {
    assert.deepEqual(stops().map((el) => el.textContent), ["Chat 1"]);
    stops()[0].focus();
    key(w.doc.activeElement, "ArrowDown");
    assert.equal(at(), "Chat 2");
    key(w.doc.activeElement, "End");
    assert.equal(at(), "Chat 3");
    key(w.doc.activeElement, "ArrowDown");
    assert.equal(at(), "Chat 3");
    assert.equal(stops().length, 1);
    key(w.doc.activeElement, "Enter");
    await settle();
    assert.equal(w.app.threadId, "t3");
    assert.equal(stops()[0].ariaCurrent, "true");
  });
});

test("a list redrawn while a reply runs keeps the keyboard where it was", async () => {
  await withWindow(async (w, at) => {
    w.app.sidebar._openables()[1].focus();
    w.app.threads[0].title = "Renamed";
    w.app._renderAll();
    assert.equal(at(), "Chat 2");
  });
});

test("the row's menu opens from the keyboard, arrows move in it, Escape goes back", async () => {
  await withWindow(async (w) => {
    w.app.sidebar._openables()[0].focus();
    key(w.doc.activeElement, "F10", { shiftKey: true });
    assert.equal(w.doc.activeElement.dataset.action, "token-usage");
    key(w.doc.activeElement, "ArrowDown");
    assert.equal(w.doc.activeElement.dataset.action, "pin");
    key(w.doc.activeElement, "Escape");
    assert.equal(w.list().querySelector(".aga-sidebar-item-menu"), null);
  });
});

test("search results open with the keyboard too", async () => {
  await withWindow(async (w) => {
    w.app.sidebar._searchQuery = "found";
    await w.app.sidebar._runSearch();
    w.app.sidebar._openables()[0].focus();
    key(w.doc.activeElement, "ArrowDown");
    key(w.doc.activeElement, " ");
    await settle();
    assert.equal(w.app.threadId, "t3");
  });
});
