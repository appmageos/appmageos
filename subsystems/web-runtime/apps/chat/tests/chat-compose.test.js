// Chat usage.md, "Behaviour > Writing" (S8-S10). Found 2026-12-22: one list of attached files served every conversation,
// so a file attached in one went to whoever was opened next; a draft was saved under the conversation on screen when
// the timer fired; and a message that could not be stored was gone.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatComposer } from "../src/client/components/ChatComposer.js";
import { ChatThreadPanel } from "../src/client/components/ChatThreadPanel.js";
import { withPage, ScreenElement } from "./helpers/chat-screen.js";

/** The session server's drafts and sends, shared by the windows of one test. */
function server() {
  const drafts = new Map(), sent = [], windows = [];
  const s = { drafts, sent, windows, refuse: null, down: false, gate: null };
  let n = 0;
  const tell = (conversationId) => { for (const w of windows) w.receive("chat-draft-changed", { conversationId, draft: drafts.get(conversationId) || null }); };
  s.answer = async (method, p) => {
    if (s.down) throw new Error("no answer");
    if (method === "ChatRpc.getDraft") return drafts.get(p.conversationId) || null;
    if (method === "ChatRpc.saveDraft") {
      const there = drafts.get(p.conversationId);
      if (there && there.revision !== p.revision) return { success: false, conflict: true, draft: { revision: there.revision } };
      if (p.text || p.attachments?.length) drafts.set(p.conversationId, { text: p.text, attachments: p.attachments, replyTo: null, revision: ++n });
      else drafts.delete(p.conversationId);
      tell(p.conversationId);
      return { success: true, revision: drafts.get(p.conversationId)?.revision || 0 };
    }
    if (method === "ChatRpc.sendMessage") {
      await s.gate;
      if (s.refuse) return s.refuse;
      sent.push(p);
      if (drafts.get(p.conversationId)?.revision === p.draftRevision) { drafts.delete(p.conversationId); tell(p.conversationId); }
      return { success: true, id: `m${sent.length}`, conversationId: p.conversationId };
    }
    return method === "ChatRpc.getConversations" ? [{ id: "ann" }, { id: "ben" }] : [];
  };
  return s;
}

async function openWindow(s, { pick } = {}) {
  const listeners = new Map();
  const store = new ChatStateStore({ rpc: s.answer, socket: { on: (e, f) => listeners.set(e, f), off() {} } });
  if (store.compose) Object.assign(store.compose.timing, { delayMs: 15, retryMs: 30 });
  const composer = new ChatComposer(store, { onPickFiles: pick });
  const box = new ScreenElement();
  composer.mount(box);
  store.subscribe((state) => composer.render(state));
  const w = {
    store, composer, receive: (event, data) => listeners.get(event)?.(data), input: box.querySelector("#chat-composer-input"),
    async open(id) { await store.selectConversation(id); await w.wait(); },
    async type(text) { w.input.value = text; await w.input.fire("input"); },
    files: () => [...box.querySelector("#chat-attachment-chips-container").innerHTML.matchAll(/chip-name"[^>]*>([^<]*)</gu)].map((m) => m[1]),
    notice: () => { const n = box.querySelector("#chat-composer-notice"); return n.hidden ? "" : n.textContent; },
    send: () => composer._handleSend(), attach: () => box.querySelector("#btn-attach").fire("click"), wait: (ms = 5) => new Promise((r) => setTimeout(r, ms))
  };
  s.windows.push(w);
  await w.open("ann");
  return w;
}
const run = (body) => () => withPage(async () => { const s = server(); try { await body(s); } finally { for (const w of s.windows) { w.composer.destroy(); w.store.destroy(); } } });

test("S8: text and files stay with their conversation, also when another is opened before Send", run(async (s) => {
  const w = await openWindow(s, { pick: () => ["/home/u/plan.pdf"] });
  await w.type("for Ann"); await w.attach();
  await w.open("ben");
  assert.deepEqual([w.input.value, w.files()], ["", []]);
  await w.type("for Ben"); await w.send();
  await w.open("ann");
  assert.deepEqual([w.input.value, w.files()], ["for Ann", ["plan.pdf"]]);
  await w.send();
  assert.deepEqual(s.sent.map((p) => [p.conversationId, p.text, (p.media || []).map((f) => f.filePath)]), [["ben", "for Ben", []], ["ann", "for Ann", ["/home/u/plan.pdf"]]]);
}));

test("S8: a file goes to the conversation the button was pressed in, a draft to the one it was typed in", run(async (s) => {
  let chosen; const w = await openWindow(s, { pick: () => new Promise((r) => { chosen = r; }) });
  await w.type("half");
  const attaching = w.attach();
  await w.open("ben");
  chosen(["/home/u/photo.png"]); await attaching;
  await w.wait(60);
  assert.deepEqual([w.files(), s.drafts.has("ben")], [[], false]);
  assert.deepEqual([s.drafts.get("ann").text, s.drafts.get("ann").attachments.map((f) => f.name)], ["half", ["photo.png"]]);
}));

test("S9: what was half-written is there when the conversation is opened first, and ends with the message it became", run(async (s) => {
  s.drafts.set("ann", { text: "from yesterday", attachments: [], revision: 7 });
  const w = await openWindow(s);
  assert.equal(w.input.value, "from yesterday");
  await w.type("from yesterday, done"); await w.send(); await w.wait(60);
  assert.deepEqual([w.input.value, s.drafts.size, s.sent.length], ["", 0, 1]);
}));

test("S9: what is typed while a message is sent stays, and is saved", run(async (s) => {
  const w = await openWindow(s);
  await w.type("one"); await w.wait(40);
  let open; s.gate = new Promise((r) => { open = r; });
  const sending = w.send();
  await w.type("two"); open(); await sending; await w.wait(60);
  assert.deepEqual([s.sent.map((p) => p.text), w.input.value, s.drafts.get("ann").text], [["one"], "two", "two"]);
}));

test("S10: a message that can't be stored comes back with its files and the reason", run(async (s) => {
  const w = await openWindow(s, { pick: () => ["/home/u/a.png"] });
  await w.type("keep me"); await w.attach();
  s.refuse = { success: false, code: "NOT_STORED", error: "The message could not be saved on this computer, so it was not sent." };
  await w.send();
  assert.deepEqual([w.input.value, w.files(), w.notice()], ["keep me", ["a.png"], s.refuse.error]);
  s.refuse = null; await w.send();
  assert.deepEqual([s.sent.length, w.input.value, w.notice()], [1, "", ""]);
}));

test("S2, S10: without an answer the text comes back; pressing Send again is the same press for the server", run(async (s) => {
  const w = await openWindow(s), keys = [];
  const answer = w.store.compose.rpc;
  w.store.compose.rpc = (m, p) => { if (m === "ChatRpc.sendMessage") keys.push(p.sendKey); return answer(m, p); };
  await w.type("once"); s.down = true; await w.send(); s.down = false;
  assert.equal(w.input.value, "once"); assert.match(w.notice(), /never goes twice/u);
  await Promise.all([w.send(), w.send()]);
  assert.equal(s.sent.length, 1, "two presses sent it twice");
  assert.equal(keys[0], keys[1]);
  await w.type("once"); await w.send();
  assert.notEqual(keys[2], keys[0]);
}));

test("S9: two windows: one without changes follows, two texts are both kept", run(async (s) => {
  const a = await openWindow(s), b = await openWindow(s);
  await a.type("from A"); await a.wait(40);
  assert.equal(b.input.value, "from A");
  await a.type("A writes on"); await b.type("B writes on"); await b.wait(120);
  const text = s.drafts.get("ann").text;
  assert.ok(text.includes("A writes on") && text.includes("B writes on"), text);
}));

test("S8: when the conversation becomes part of another one, the person and their text go along", run(async (s) => {
  const w = await openWindow(s);
  await w.type("half");
  w.receive("chat-conversation-deleted", { conversationId: "ann", mergedInto: "ben" });
  await w.wait(60);
  assert.deepEqual([w.store.state.activeConversationId, w.input.value], ["ben", "half"]);
  await w.send();
  assert.equal(s.sent[0].conversationId, "ben");
}));

test("S9: closing waits until it is stored, and stays when it can't be", run(async (s) => {
  const w = await openWindow(s);
  await w.type("last words"); s.down = true;
  assert.equal(await w.store.compose.flush(), false);
  assert.equal(w.notice(), "Not saved yet. Chat keeps trying.");
  s.down = false;
  assert.equal(await w.store.compose.flush(), true);
  assert.deepEqual([s.drafts.get("ann").text, w.notice()], ["last words", ""]);
}));

test("S8: a reply in a thread goes to that thread and leaves the message below alone; the main box never posts in it", run(async (s) => {
  const w = await openWindow(s);
  w.store.state.activeMessages = [{ id: "root", conversationId: "ann", parts: [{ kind: "text", textContent: "topic" }] }];
  Object.assign(w.store.state, { activeThreadRootId: "root", isRightPanelOpen: true, rightPanelMode: "thread" });
  const panel = new ChatThreadPanel(w.store), box = new ScreenElement();
  panel.mount(box); panel.render(w.store.state);
  await w.type("main");
  const input = box.querySelector("#thread-composer-input"); input.value = "in the thread"; await input.fire("input");
  panel.render(w.store.state);
  assert.equal(box.querySelector("#thread-composer-input").value, "in the thread", "a redraw emptied the box");
  await box.querySelector("#thread-composer-input").fire("keydown", { key: "Enter" }); await w.wait();
  await w.send();
  assert.deepEqual(s.sent.map((p) => [p.conversationId, p.text, p.threadRootMessageId]), [["ann", "in the thread", "root"], ["ann", "main", undefined]]);
}));
