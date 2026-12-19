// Chat usage.md, "Behaviour > Deletes and edits made elsewhere": delete for me on another device removes the
// message from the open conversation, its cache and an open thread, with no placeholder.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";

test("a message deleted for me elsewhere leaves the open conversation", () => {
  const store = new ChatStateStore({ rpc: async () => [] });
  let notified = 0; store.notify = () => { notified++; };
  const msgs = [{ id: "a", conversationId: "c" }, { id: "b", conversationId: "c" }];
  store.state.activeConversationId = "c";
  store.state.activeMessages = [...msgs];
  store.state.threadMessages = [msgs[1]];
  store._messageCache.set("c", { messages: [...msgs] });
  store._handleRemovedMessage("b", "c");
  assert.deepEqual(store.state.activeMessages.map(m => m.id), ["a"]);
  assert.deepEqual(store.state.threadMessages, []);
  assert.deepEqual(store._messageCache.get("c").messages.map(m => m.id), ["a"]);
  assert.equal(notified, 1);
});
