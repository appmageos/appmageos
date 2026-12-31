// Read only what a person could see (usage.md R1), and what Chat says of its accounts (A4, D4).
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const pause = (ms = 900) => new Promise((resolve) => setTimeout(resolve, ms));
const setUp = (sources = []) => {
  const calls = [], listeners = {}, page = { focus: true, sources };
  Object.assign(globalThis.document, { visibilityState: "visible", hasFocus: () => page.focus, addEventListener: (type, fn) => { listeners[type] = fn; } });
  globalThis.window.addEventListener = (type, fn) => { listeners[type] = fn; };
  const on = {};
  const store = new ChatStateStore({ rpc: async (method, params) => { calls.push([method.slice(8), params]); return /getSources$/u.test(method) ? page.sources : /get(Messages|Pinned|Conv)/u.test(method) ? [] : null; }, socket: { on: (name, fn) => { on[name] = fn; }, off() {} } });
  return Object.assign(page, { store, calls, listeners, on, read: () => calls.filter(([m]) => m === "markConversationRead").length });
};

test("R1: a chat opened, or a message that arrives, while another window is in front is read when the person comes back", () => withPage(async () => {
  const page = setUp(), { store } = page;
  store.state.conversations = [{ id: "ann", unreadCount: 2 }];
  page.focus = false;
  await store.selectConversation("ann");
  page.on["chat-message-added"]({ id: "m1", conversationId: "ann", sentAt: new Date().toISOString() });
  await pause();
  assert.deepEqual([page.read(), store.state.conversations[0].unreadCount], [0, 2]);
  page.focus = true; page.listeners.focus();
  assert.deepEqual([page.read(), store.state.conversations[0].unreadCount], [1, 0]);
  page.listeners.focus();
  assert.equal(page.read(), 1, "once");
  page.on["chat-message-added"]({ id: "m2", conversationId: "ann", sentAt: new Date().toISOString() });
  await pause();
  assert.equal(page.read(), 2, "in front it is read as it comes");
  store.destroy();
}));

test("R1: a person's own key counts where the focus isn't told, a program's doesn't; behind the list of a narrow window nothing is read", () => withPage(async () => {
  const page = setUp(), { store } = page;
  page.focus = false;
  await store.selectConversation("ann");
  page.listeners.keydown({ isTrusted: false }); assert.equal(page.read(), 0);
  page.listeners.keydown({ isTrusted: true }); assert.equal(page.read(), 1);
  page.focus = true; globalThis.window.innerWidth = 400; store.state.mobileView = "list";
  store._markRead("ann"); page.listeners.pointerdown({ isTrusted: true });
  assert.equal(page.read(), 1);
  store.destroy();
}));

test("R1: coming back to the window doesn't read a chat the Assistant opened; using it does", () => withPage(async () => {
  const page = setUp(), { store } = page;
  page.focus = false;
  await store.selectConversation("ann", { byPerson: false });
  page.focus = true; page.listeners.focus(); page.listeners.pointerdown({ isTrusted: true });
  assert.equal(page.read(), 0, "a press beside the chat is not in it");
  store.personIsHere();
  assert.equal(page.read(), 1);
  store.destroy();
}));

test("A4, D4: the bars above the chats", () => withPage(async () => {
  const page = setUp([{ id: "wa_1", displayName: "WhatsApp <1>", connection: "disconnected" }]), { store } = page;
  let settings = 0;
  const list = new ChatConversationList(store, { onAccounts: () => { settings += 1; } }), pane = new ScreenElement();
  list.mount(pane);
  const bar = (id) => pane.querySelector(id), show = async () => { await store.refreshSources(); list.render(store.state); };
  await show();
  assert.equal(bar("#chat-account-bar").hidden, true, "every start begins like that");
  store._cutOffSince.set("wa_1", Date.now() - 11_000); list.render(store.state);
  assert.match(bar("#chat-account-bar").innerHTML, /WhatsApp &lt;1&gt; isn(?:'|&#39;|&#039;)t connected right now/u);
  page.sources = [{ id: "wa_1", displayName: "WhatsApp", connection: "logged_out", deletedOnPhone: 12 }]; await show();
  assert.match(bar("#chat-account-bar").innerHTML, /was unlinked on the phone/u);
  await bar("#chat-account-bar").querySelector("#btn-account-settings").click();
  assert.equal(settings, 1);
  assert.match(bar("#chat-deleted-bar").innerHTML, /12 chats were deleted on the phone/u);
  page.sources = [{ id: "wa_1", displayName: "WhatsApp", connection: "connected", deletedOnPhone: 0 }];
  await bar("#chat-deleted-bar").querySelector("#btn-deleted-keep").click(); await pause(20);
  assert.deepEqual(page.calls.find(([m]) => m === "answerDeletedChats")[1], { sourceId: "wa_1", remove: false });
  list.render(store.state);
  assert.deepEqual([bar("#chat-account-bar").hidden, bar("#chat-deleted-bar").hidden], [true, true]);
  store.destroy(); list.destroy();
}));
