// Chat usage.md, "Behaviour > Read" (R1): the other people see that a chat was read. The Assistant opening one is not that.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { withPage } from "./helpers/chat-screen.js";

const message = (id, conversationId = "ann") => ({ id, conversationId, isFromSelf: false, sentAt: "2026-12-20T10:00:00Z", localState: "received", parts: [{ kind: "text", textContent: id }] });

const withStore = (run) => withPage(async () => {
  const read = [], heard = new Map();
  const store = new ChatStateStore({
    rpc: async (method, params) => { if (method === "ChatRpc.markConversationRead") read.push(params.conversationId); return method === "ChatRpc.getMessages" ? [message("m1", params.conversationId)] : []; },
    socket: { on(event, fn) { heard.set(event, fn); }, off() {} }
  });
  store.state.conversations = [{ id: "ann", title: "Ann", unreadCount: 2 }, { id: "ben", title: "Ben", unreadCount: 1 }];
  try { await run(store, read, (event, data) => heard.get(event)(data)); } finally { store.destroy(); }
});
const unread = (store, id) => store.state.conversations.find((c) => c.id === id).unreadCount;

test("R1: a chat the Assistant opened is read when the person uses it, not before", () => withStore(async (store, read) => {
  await store.openMessage("ann", "m1", { byPerson: false });
  assert.deepEqual([read, unread(store, "ann"), store.state.activeConversationId], [[], 2, "ann"]);
  store._handleIncomingMessage(message("m2"));
  await new Promise((done) => setTimeout(done, 900));
  assert.deepEqual(read, [], "a message that arrives meanwhile is not read either");
  store.personIsHere();
  assert.deepEqual([read, unread(store, "ann")], [["ann"], 0]);
  store.personIsHere();
  assert.deepEqual(read, ["ann"], "once");
}));

test("R1: a chat the person opens is read at once, and stays theirs when the Assistant opens it again", () => withStore(async (store, read) => {
  await store.selectConversation("ann");
  assert.deepEqual([read, unread(store, "ann")], [["ann"], 0]);
  await store.openMessage("ann", "gone", { byPerson: false });
  assert.deepEqual(read, ["ann", "ann"]);
  await store.selectConversation("ben", { byPerson: false });
  assert.equal(unread(store, "ben"), 1);
  await store.selectConversation("ann");
  store.personIsHere();
  assert.equal(unread(store, "ben"), 1, "one left again without being used stays unread");
}));

test("R1: a forward the Assistant prepares leaves the other chat unread", () => withStore(async (store, read) => {
  await store.selectConversation("ann");
  store.startForward("m1");
  await store.forwardTo("ben", { byPerson: false });
  assert.deepEqual([read, unread(store, "ben")], [["ann"], 1]);
}));

test("R1: a message that arrived just before another chat was opened doesn't mark the first one read", () => withStore(async (store, read) => {
  await store.selectConversation("ann", { byPerson: false });
  store._handleIncomingMessage(message("m2"));
  await store.selectConversation("ben");
  await new Promise((done) => setTimeout(done, 900));
  assert.deepEqual([read, unread(store, "ann")], [["ben"], 2]);
}));

test("R1: a chat joined into another keeps waiting for the person", () => withStore(async (store, read, say) => {
  await store.selectConversation("ann", { byPerson: false });
  say("chat-conversation-deleted", { conversationId: "ann", mergedInto: "ben" });
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual([store.state.activeConversationId, read], ["ben", []]);
  store.personIsHere();
  assert.deepEqual(read, ["ben"]);
}));
