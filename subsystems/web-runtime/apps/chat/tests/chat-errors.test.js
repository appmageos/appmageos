// Chat usage.md, "Behaviour > What can't be shown" (L1, L2). Found 2026-12-22: a failed load looked like "No
// conversations" and "No accounts", an empty chat stayed on "Loading messages…", and a failed reaction said nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { withPage, ScreenElement } from "./helpers/chat-screen.js";

/** `down`: the methods that fail; everything else answers `answers[method]` or nothing. */
const run = (body) => () => withPage(async () => {
  const s = { down: new Set(), answers: {}, error: new Error("socket gone") };
  const store = new ChatStateStore({ rpc: async (method) => { const name = method.slice(8); if (s.down.has(name)) throw s.error; return s.answers[name] ?? []; }, socket: { on() {}, off() {} } });
  const box = new ScreenElement(), timeline = new ChatMessageTimeline(store);
  timeline.mount(box);
  try { await body({ s, store, timeline, shown: () => { timeline.render(store.state); return box.innerHTML; }, box }); } finally { store.destroy(); }
});
function listOf(store) {
  const list = new ChatConversationList(store, {}), items = new ScreenElement(), part = new ScreenElement();
  Object.assign(list, { _isMounted: true, container: { querySelector: (q) => (q === "#chat-list-items" ? items : part), querySelectorAll: () => [] } });
  return () => { list.render(store.state); return items; };
}

test("L1: chats that can't be loaded say so, and Try again shows them", run(async ({ s, store }) => {
  const list = listOf(store);
  s.down.add("getConversations"); await store.init();
  assert.match(list().innerHTML, /could not be loaded/u);
  assert.ok(!list().innerHTML.includes("No conversations"));
  s.down.clear(); await list().querySelector("#btn-reload-list").click(); await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.state.listError, null);
  assert.match(list().innerHTML, /No conversations/u);
}));

test("L1: messages that can't be loaded say so; a search that fails is not 'nothing found'", run(async ({ s, store, shown }) => {
  s.answers.getConversations = [{ id: "ann", lastActivityAt: "2026-12-22T10:00:00Z" }]; await store.init();
  s.down.add("getMessages"); await store.selectConversation("ann");
  assert.match(shown(), /messages could not be loaded/u);
  s.down.add("searchChat"); await store.search("trip");
  assert.match(listOf(store)().innerHTML, /search did not work/u);
}));

test("L1: an empty chat stops saying it is loading", run(async ({ s, store, shown }) => {
  const wait = ChatStateStore.HISTORY_WAIT_MS; ChatStateStore.HISTORY_WAIT_MS = 15;
  try {
    s.answers.getConversations = [{ id: "ann", lastActivityAt: "2026-12-22T10:00:00Z" }]; await store.init();
    await store.selectConversation("ann");
    assert.match(shown(), /Loading messages/u);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(shown(), /not on this computer/u);
  } finally { ChatStateStore.HISTORY_WAIT_MS = wait; }
}));

test("L2: a reaction that fails is said", run(async ({ s, store, timeline }) => {
  const asked = []; window.AppMageDialog = { request: async (d) => { asked.push(d.message); return true; } };
  s.down.add("addReaction");
  await timeline._done(store.addReaction("m1", "👍"));
  const pill = { getAttribute: (k) => ({ "data-msg-id": "m1", "data-emoji": "👍" })[k], classList: { contains: (c) => c === "reaction-pill" }, dataset: {} };
  timeline._onClick({ target: { closest: () => pill }, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(asked.length, 2);
}));

test("L4: no button that starts a call the other person doesn't know of", async () => {
  const source = await import("node:fs/promises").then((fs) => Promise.all(["OsChatApp", "ChatConversationHeader"].map((f) => fs.readFile(new URL(`../src/client/components/${f}.js`, import.meta.url), "utf8"))));
  assert.doesNotMatch(source.join(""), /meet\.google|header-call/u);
});
