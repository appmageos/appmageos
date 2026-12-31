// A list, a conversation or a search that could not be loaded says so and offers Try again: it never looks like lost history.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent } from "./fixtures/agent-window.js";
import { press, seen } from "../../studio/tests/fixtures/mini-dom.js";

const THREADS = [{ threadId: "t1", title: "Holiday plan", updatedAt: Date.now(), pinned: false }];
const down = () => { throw Object.assign(new Error("ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" }); };

function server(state) {
  return (method) => {
    if (method === "AiAgentRpc.listThreadPage" || method === "AiAgentRpc.listThreads") return state.list ? down() : { threads: THREADS, total: 1 };
    if (method === "AiAgentRpc.getHistoryPage") return state.history ? down() : { messages: [{ role: "user", content: "Where shall we go?", seq: 5, timestamp: 1 }], oldestSeq: 5, hasMore: Boolean(state.more) };
    if (method === "AiAgentRpc.searchThreadMessages") return state.search ? down() : [];
    return undefined;
  };
}

async function withWindow(state, run) {
  const w = await openAgent({ server: server(state), launch: "t1" });
  try { await run(w); } finally { w.close(); }
}

test("a list that could not be loaded says so, and Try again brings it", async () => {
  const state = { list: true };
  await withWindow(state, async (w) => {
    assert.doesNotMatch(seen(w.list()), /No conversations yet|ECONNREFUSED/);
    assert.match(seen(w.list()), /couldn't be loaded/);
    press(w.list(), "Try again");
    await w.settle();
    assert.match(seen(w.list()), /couldn't be loaded/, "still down: it still says so");
    state.list = false;
    press(w.list(), "Try again");
    await w.settle();
    assert.match(seen(w.list()), /Holiday plan/);
    assert.doesNotMatch(seen(w.list()), /Try again/);
  });
});

test("a later failure keeps the conversations that are listed", async () => {
  const state = {};
  await withWindow(state, async (w) => {
    state.list = true;
    w.app._refreshThreadListSoon();
    await w.settle();
    assert.match(seen(w.list()), /Holiday plan/);
    assert.match(seen(w.list()), /Not all conversations could be loaded\. Try again/);
  });
});

test("a conversation that could not be loaded is not shown as an empty one, and Try again brings it", async () => {
  const state = { history: true };
  await withWindow(state, async (w) => {
    assert.doesNotMatch(seen(w.conversation()), /Say hello|ECONNREFUSED/);
    assert.match(seen(w.conversation()), /This conversation couldn't be loaded\. It's still saved\./);
    state.history = false;
    press(w.conversation(), "Try again");
    await w.settle();
    assert.match(seen(w.conversation()), /Where shall we go\?/);
    assert.doesNotMatch(seen(w.conversation()), /Try again/);
  });
});

test("it loads by itself when the connection is back", async () => {
  const state = { history: true, list: true };
  await withWindow(state, async (w) => {
    Object.assign(state, { history: false, list: false });
    await w.emit("connect");
    assert.match(seen(w.conversation()), /Where shall we go\?/);
    assert.match(seen(w.list()), /Holiday plan/);
  });
});

test("what was written in a conversation that did not load stays under its messages when they come", async () => {
  const state = { history: true };
  await withWindow(state, async (w) => {
    await w.app.send("And the hotel?");
    await w.settle();
    assert.match(seen(w.conversation()), /Earlier messages couldn't be loaded/);
    state.history = false;
    press(w.conversation(), "Try again");
    await w.settle();
    const text = seen(w.conversation());
    assert.ok(text.indexOf("Where shall we go?") >= 0 && text.indexOf("Where shall we go?") < text.indexOf("And the hotel?"), text);
  });
});

test("older messages that could not be loaded say so above the ones on screen", async () => {
  const state = { more: true };
  await withWindow(state, async (w) => {
    state.history = true;
    await w.app.loadOlderHistory();
    const row = w.conversation().children[0];
    assert.match(seen(row), /Earlier messages couldn't be loaded\. They're still saved\. Try again/);
    assert.match(seen(w.conversation()), /Where shall we go\?/);
  });
});

test("a search that failed does not say that nothing matches", async () => {
  const state = { search: true };
  await withWindow(state, async (w) => {
    w.app.sidebar._searchQuery = "hotel";
    await w.app.sidebar._runSearch();
    assert.doesNotMatch(seen(w.list()), /No messages match/);
    assert.match(seen(w.list()), /The search didn't work\. Try again/);
    state.search = false;
    press(w.list(), "Try again");
    await w.settle();
    assert.match(seen(w.list()), /No messages match "hotel"/);
  });
});
