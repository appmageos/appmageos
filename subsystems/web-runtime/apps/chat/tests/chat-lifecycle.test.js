import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatComposer } from "../src/client/components/ChatComposer.js";
import { NewChatModal } from "../src/client/components/NewChatModal.js";

test("Chat store releases its exact socket listeners, queued render and refresh timers", async () => {
  const priorWindow = globalThis.window, callbacks = new Map();
  globalThis.window = {};
  const socket = { on(event, callback) { callbacks.set(event, callback); }, off(event, callback) { if (callbacks.get(event) === callback) callbacks.delete(event); } };
  try {
    const store = new ChatStateStore({ socket });
    assert.equal(callbacks.size, 12); // 12th: chat-message-removed (delete for me, usage.md Behaviour)
    let publications = 0; store.subscribe(() => publications++);
    store.notify(); store._debouncedRefreshConversations(10000);
    store._refreshConvDebounce.unref?.(); store.destroy();
    await Promise.resolve();
    assert.equal(publications, 0); assert.equal(callbacks.size, 0);
    assert.equal(store._refreshConvDebounce, null);
    await assert.rejects(store.rpc("ChatRpc.getSources"), { code: "CONTRACT_CLOSED" });
    store.destroy();
  } finally { globalThis.window = priorWindow; }
});

test("Chat composer releases pending draft/presence timers and its document listener", () => {
  const old = globalThis.document, documentTarget = new EventTarget(); globalThis.document = documentTarget;
  try {
    const composer = new ChatComposer({}); let clicks = 0;
    composer._boundDocumentClick = () => clicks++;
    documentTarget.addEventListener("click", composer._boundDocumentClick);
    composer._draftDebounce = setTimeout(() => assert.fail("Disposed draft write"), 10000);
    composer._typingTimer = setTimeout(() => assert.fail("Disposed presence write"), 10000);
    composer._draftDebounce.unref?.(); composer._typingTimer.unref?.();
    composer.destroy(); documentTarget.dispatchEvent(new Event("click"));
    assert.equal(clicks, 0); assert.equal(composer._draftDebounce, null); assert.equal(composer._typingTimer, null);
  } finally { globalThis.document = old; }
});

test("Owner abort removes its modal and a late contacts read cannot repopulate it", async () => {
  const previous = globalThis.document;
  let resolveContacts, removed = false, queries = 0;
  const elements = new Map();
  const backdrop = { innerHTML: "", remove() { removed = true; }, querySelector(selector) {
    if (!elements.has(selector)) elements.set(selector, { classList: { add() {}, remove() {} }, style: {},
      set innerHTML(value) { assert.equal(removed, false, "Late render after modal removal"); }, querySelectorAll() { return []; } });
    return elements.get(selector);
  } };
  globalThis.document = { querySelector() { return null; }, createElement() { return backdrop; }, body: { appendChild() {} } };
  try {
    const owner = new AbortController();
    const pending = NewChatModal.show({ state: { sources: [] }, rpc() { queries++; return new Promise(resolve => { resolveContacts = resolve; }); } }, null, { signal: owner.signal });
    assert.equal(queries, 1); owner.abort(); assert.equal(removed, true);
    resolveContacts([]); await pending; assert.equal(queries, 1);
  } finally { globalThis.document = previous; }
});

test("Chat opens on its list: launching never opens (and so never marks read) a conversation", async () => {
  // Live 2026-12-09: opening Chat opened the newest conversation by itself and marked an unread message read.
  const priorWindow = globalThis.window;
  globalThis.window = { innerWidth: 1280 };
  const calls = [];
  try {
    const store = new ChatStateStore({ rpc: async (method, params) => {
      calls.push(method);
      if (method === "ChatRpc.getConversations") return [{ id: "conv_new", title: "Someone", unreadCount: 1 }];
      return [];
    } });
    await store.init();
    assert.equal(store.state.activeConversationId, null);
    assert.ok(!calls.some((m) => /markConversationRead|getMessages/.test(m)), calls.join(", "));
    store.destroy();
  } finally { globalThis.window = priorWindow; }
});
