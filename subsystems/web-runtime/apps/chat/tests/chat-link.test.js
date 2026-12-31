// Chat usage.md, "New chats" N5: a WhatsApp link chooses the chat and fills in the message box. Nothing is sent by a link.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { OsChatApp } from "../src/client/components/OsChatApp.js";
import { withPage } from "./helpers/chat-screen.js";

const WHATSAPP = { id: "wa_1", providerType: "whatsapp" };
function setUp({ sources = [{ id: "local", providerType: "local" }, WHATSAPP], conversation = { id: "ann" }, draft = null } = {}) {
  const calls = [];
  const answers = { "ChatRpc.createDirectConversation": conversation, "ChatRpc.getDraft": draft };
  const store = new ChatStateStore({ rpc: async (method, params) => { calls.push([method, params]); return method in answers ? answers[method] : /get(Messages|Pinned|Conv)/u.test(method) ? [] : null; }, socket: { on() {}, off() {} } });
  store.state.sources = sources;
  return { store, calls, asked: (method) => calls.filter(([name]) => name === method).map(([, params]) => params) };
}

test("N5: a link with a number opens that chat, its text after what is half-written, once, and not sent", () => withPage(async () => {
  const { store, asked } = setUp({ draft: { revision: 1, text: "half", attachments: [] } });
  for (let i = 0; i < 2; i += 1) assert.equal(await store.openFromLink({ phone: "+15550100123", text: "Hi there" }), null);
  assert.deepEqual(asked("ChatRpc.createDirectConversation")[0], { phone: "+15550100123", sourceId: "wa_1" });
  assert.deepEqual([store.state.activeConversationId, store.compose.of("ann").text], ["ann", "half\nHi there"]);
  assert.deepEqual([asked("ChatRpc.sendMessage"), asked("ChatRpc.messageContact")], [[], []]);
  store.destroy();
}));

test("N5: a text without a number waits for the person to choose the chat", () => withPage(async () => {
  const { store, asked } = setUp();
  assert.equal(await store.openFromLink({ text: "look" }), null);
  assert.deepEqual([store.state.forwarding, asked("ChatRpc.createDirectConversation")], [{ text: "look", files: [] }, []]);
  await store.forwardTo("ben");
  assert.deepEqual([store.compose.of("ben").text, asked("ChatRpc.sendMessage")], ["look", []]);
  store.destroy();
}));

test("N5: a refusal is said, and without a WhatsApp account no chat is made", () => withPage(async () => {
  const refused = setUp({ conversation: { success: false, code: "NOT_ON_WHATSAPP", error: "{number} is not on WhatsApp.", values: { number: "+15550100123" } } });
  assert.equal(await refused.store.openFromLink({ phone: "+15550100123", text: "x" }), "+15550100123 is not on WhatsApp.");
  const without = setUp({ sources: [{ id: "local", providerType: "local" }] });
  assert.match(await without.store.openFromLink({ phone: "+15550100123" }), /Add your WhatsApp account/u);
  assert.deepEqual(without.asked("ChatRpc.createDirectConversation"), []);
  refused.store.destroy(); without.store.destroy();
}));

test("the same link is opened once, also when a new window gets it twice; a reason is shown", async () => {
  const opened = [], told = [];
  const app = Object.assign(Object.create(OsChatApp.prototype), { store: { openFromLink: async (chat) => { opened.push(chat); return "No."; } }, _tell: async (reason) => { told.push(reason); } });
  await app._openLinked({ phone: "+1555", text: "a", linkId: "1" });
  await app._openLinked({ phone: "+1555", text: "a", linkId: "1" });
  await app._openLinked({ phone: "+1555", text: "a", linkId: "2" });
  assert.deepEqual([opened.length, told], [2, ["No.", "No."]]);
});

test("closing stores what is half-written, and asks only when that fails", () => withPage(async () => {
  const { store } = setUp();
  store.state.conversations = [{ id: "ann", title: "Ann" }];
  const app = Object.assign(Object.create(OsChatApp.prototype), { store, config: { appId: "org.appmage.Chat", title: "Chat" } });
  const asked = [];
  Object.defineProperty(app, "t", { value: (text) => text });
  app.askUnsaved = async (question) => { asked.push(question); return "cancel"; };
  let flushed = true;
  store.compose.setText("ann", "half");
  assert.deepEqual(app.unsavedWork(), [{ id: "ann", title: "Ann" }]);
  store.compose.flush = async () => { if (flushed) store.compose.of("ann").session.dirty = false; return flushed; };
  flushed = false;
  assert.equal(await app.unsavedGuard.confirmClose(), false);
  assert.equal(asked.length, 1);
  flushed = true;
  assert.equal(await app.unsavedGuard.confirmClose(), true);
  assert.equal(asked.length, 1);
  let kept = false;
  app.composer = { voice: { conversationId: "ann", async flush() { if (kept) this.conversationId = null; return kept; } } };
  assert.deepEqual(app.unsavedWork(), [{ id: "ann", title: "Ann" }], "a recording ends with the window, so it is unsaved work");
  assert.equal(await app.unsavedGuard.confirmClose(), false);
  assert.equal(asked.length, 2);
  kept = true;
  assert.equal(await app.unsavedGuard.confirmClose(), true, "it is stored with its chat, without a question");
  assert.equal(asked.length, 2);
  store.destroy();
}));
