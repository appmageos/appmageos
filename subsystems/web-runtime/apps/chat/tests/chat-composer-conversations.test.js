// Chat usage.md, Behaviour > What you are writing: text and files stay with the conversation they were added in.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatComposer } from "../src/client/components/ChatComposer.js";

function element() {
  const listeners = {};
  return { value: "", style: {}, scrollHeight: 20, innerHTML: "", hidden: true, dataset: {},
    addEventListener(type, callback) { listeners[type] = callback; },
    fire(type, event = {}) { return listeners[type]?.({ target: this, preventDefault() {}, ...event }); },
    querySelector() { return null; }, querySelectorAll() { return []; } };
}

function compose(t, callbacks = {}) {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  t.after(() => { globalThis.document = previous; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parts = new Map(), stored = [], sent = [];
  const container = { innerHTML: "", querySelector(selector) { if (!parts.has(selector)) parts.set(selector, element()); return parts.get(selector); } };
  const store = {
    state: { activeConversationId: "ann", replyingToMessage: null, drafts: new Map() },
    async rpc(method, params) { assert.equal(method, "ChatRpc.saveDraft"); stored.push(params); },
    async sendMessage(text, media) { sent.push({ to: store.state.activeConversationId, text, files: media.map((item) => item.filename) }); },
  };
  const composer = new ChatComposer(store, callbacks);
  composer.mount(container);
  const input = container.querySelector("#chat-composer-input");
  return { composer, store, stored, sent, input, container,
    open(id) { store.state.activeConversationId = id; composer.render(store.state); },
    type(text) { input.value = text; input.fire("input"); },
    chips: () => container.querySelector("#chat-attachment-chips-container").innerHTML,
    attach: () => container.querySelector("#btn-attach").fire("click") };
}

test("an attached file stays in its conversation and is never sent to another one", async (t) => {
  const chat = compose(t, { onPickFiles: async () => "/home/me/contract.pdf" });
  await chat.attach();
  assert.match(chat.chips(), /contract\.pdf/);
  chat.open("bob");
  assert.equal(chat.chips(), "");
  chat.type("Hello Bob"); await chat.composer._handleSend();
  assert.deepEqual(chat.sent, [{ to: "bob", text: "Hello Bob", files: [] }]);
  chat.open("ann");
  assert.match(chat.chips(), /contract\.pdf/);
  await chat.composer._handleSend();
  assert.deepEqual(chat.sent[1], { to: "ann", text: "", files: ["contract.pdf"] });
  assert.equal(chat.chips(), "");
});

test("a file chosen while another conversation is opened goes to the one where Attach was pressed", async (t) => {
  let choose; const chat = compose(t, { onPickFiles: () => new Promise((resolve) => { choose = resolve; }) });
  const picking = chat.attach();
  chat.open("bob"); choose("/home/me/contract.pdf"); await picking;
  assert.equal(chat.chips(), "");
  chat.open("ann");
  assert.match(chat.chips(), /contract\.pdf/);
});

test("text is stored for the conversation it was typed in, also right after a change to another", async (t) => {
  const chat = compose(t);
  chat.type("for Ann"); chat.open("bob");
  assert.equal(chat.input.value, "");
  t.mock.timers.tick(1000);
  assert.deepEqual(chat.stored, [{ conversationId: "ann", text: "for Ann" }]);
  chat.type("for Bob"); chat.open("ann");
  assert.equal(chat.input.value, "for Ann");
  assert.deepEqual(chat.stored[1], { conversationId: "bob", text: "for Bob" });
});

test("a stored draft that arrives late is shown, but never over what was typed", async (t) => {
  const chat = compose(t);
  chat.store.state.drafts.set("ann", { text: "from before" }); chat.composer.render(chat.store.state);
  assert.equal(chat.input.value, "from before");
  chat.open("bob"); chat.type("x"); chat.type("");
  chat.store.state.drafts.set("bob", { text: "older" }); chat.composer.render(chat.store.state);
  assert.equal(chat.input.value, "");
});

test("a sent text does not come back as a draft", async (t) => {
  const chat = compose(t);
  chat.type("sent"); await chat.composer._handleSend();
  t.mock.timers.tick(1000); chat.composer.render(chat.store.state);
  assert.deepEqual(chat.stored, []);
  assert.equal(chat.input.value, "");
});
