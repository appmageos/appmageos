// What is written and not sent survives closing the window, a crash and a restart, in the conversation it was written in.
// The window talks to the real draft store.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memory, openAgent, settle, type } from "./fixtures/agent-window.js";
import { press, seen } from "../../studio/tests/fixtures/mini-dom.js";
import { SqliteThreadStore } from "../../system-ui-server/src/server/ai/memory/SqliteThreadStore.js";
import { AssistantDrafts } from "../../system-ui-server/src/server/ai/memory/AssistantDrafts.js";

function computer() {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-unsent-")));
  const drafts = new AssistantDrafts({ store });
  const it = { store, drafts, storage: memory(), diskFull: false, chat: null, clipboard: null };
  it.open = (options = {}) => openAgent({ storage: it.storage, ...options, server: async (method, params) => {
    if (method === "AiAgentRpc.getDraft") return drafts.get(params.threadId);
    if (method === "AiAgentRpc.saveDraft") { if (it.diskFull) throw new Error("SQLITE_FULL: database or disk is full"); return drafts.save(params); }
    if (method === "AiAgentRpc.listThreadPage") return store.listThreadPage(params);
    if (method === "AiAgentRpc.getHistoryPage") return store.loadPage(params.threadId, params);
    if (method === "AiAgentRpc.deleteThread") { await store.deleteThread(params.threadId); return { success: true }; }
    if (method === "AiAgentRpc.chat" && it.chat) return it.chat(params);
    if (method === "ClipboardRpc.read") return it.clipboard;
    return undefined;
  } });
  return it;
}
async function until(check, what) {
  for (let i = 0; i < 300; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`never: ${what}`);
}
const box = (w) => w.app.composer.textarea.value;
const pasteEvent = (types, text = "") => Object.assign(new Event("paste", { cancelable: true }), { clipboardData: { types, getData: () => text } });

test("closing and opening the window: the text and the attached files are there", async () => {
  const pc = computer();
  let w = await pc.open();
  type(w.app, "A long question I am still");
  w.app.composer._addTo(w.app.threadId, { files: ["/home/u/plan.pdf"] });
  assert.deepEqual(w.app.unsavedWork().length, 1, "closing waits for it");
  assert.equal(await w.app.saveUnsavedWork(), true);
  assert.deepEqual(w.app.unsavedWork(), []);
  const threadId = w.app.threadId;
  w.close();
  w = await pc.open();
  try {
    await until(() => box(w), "the text is back");
    assert.equal(w.app.threadId, threadId);
    assert.equal(box(w), "A long question I am still");
    assert.match(seen(w.app.composer.container), /plan\.pdf/);
    assert.match(seen(w.list()), /A long question I am still[\s\S]*Draft/);
  } finally { w.close(); }
});

test("a crash loses nothing that was written a moment before", async () => {
  const pc = computer();
  let w = await pc.open();
  type(w.app, "Written before the crash");
  const { threadId } = w.app;
  await until(async () => (await pc.drafts.get(threadId)).text, "it is stored while the window is open");
  w.app.unsent.flush = async () => false; // nothing more is said by this window
  w.close();
  w = await pc.open();
  try { await until(() => box(w) === "Written before the crash", "the text is back"); } finally { w.close(); }
});

test("each conversation keeps its own text", async () => {
  const pc = computer();
  await pc.store.append("t1", [{ role: "user", content: "Hello" }]);
  const w = await pc.open();
  try {
    type(w.app, "In the new chat");
    const first = w.app.threadId;
    await w.app.switchThread("t1");
    assert.equal(box(w), "");
    type(w.app, "In the old one");
    await w.app.newThread();
    assert.equal(box(w), "");
    await w.app.switchThread(first);
    assert.equal(box(w), "In the new chat");
    await w.app.switchThread("t1");
    assert.equal(box(w), "In the old one");
    await until(() => /In the new chat/.test(seen(w.list())), "the never-sent chat is listed");
    await w.app.deleteThread(first);
    assert.equal((await pc.drafts.get(first)).text, "");
  } finally { w.close(); }
});

test("a sent message leaves the box and does not come back, also when the window goes while it is answered", async () => {
  const pc = computer();
  pc.chat = async ({ threadId, message, messageId }) => { await pc.store.append(threadId, [{ role: "user", content: message, messageId }]); return new Promise(() => {}); };
  let w = await pc.open();
  type(w.app, "What is new?");
  w.app.composer._submit();
  assert.equal(box(w), "");
  await settle();
  w.app.unsent.flush = async () => false;
  w.close();
  w = await pc.open();
  try {
    await settle(40);
    assert.equal(box(w), "");
  } finally { w.close(); }
});

test("a message that never arrived is back in the box when the window is opened again, once", async () => {
  const pc = computer();
  pc.chat = async () => { throw new Error("socket closed"); };
  let w = await pc.open();
  type(w.app, "Please don't lose me");
  w.app.composer._addTo(w.app.threadId, { files: ["/home/u/a.txt"] });
  w.app.composer._submit();
  await settle();
  assert.match(seen(w.conversation()), /Please don't lose me[\s\S]*Retry/);
  assert.equal(box(w), "", "Retry is beside it; the box is free");
  assert.equal(await w.app.saveUnsavedWork(), true);
  w.close();
  w = await pc.open();
  await until(() => box(w) === "Please don't lose me", "the message is back");
  assert.deepEqual(w.app.composer.files, ["/home/u/a.txt"]);
  await w.app.saveUnsavedWork();
  w.close();
  w = await pc.open();
  try {
    await until(() => box(w), "and stays");
    assert.equal(box(w), "Please don't lose me");
  } finally { w.close(); }
});

test("a message that failed is back in the box when its conversation is opened again, and gone when Retry worked", async () => {
  const pc = computer();
  await pc.store.append("t1", [{ role: "user", content: "Hello" }]);
  pc.chat = async () => { throw new Error("socket closed"); };
  const w = await pc.open();
  try {
    await w.app.switchThread("t1");
    await w.app.send("First try");
    await w.app.newThread();
    await w.app.switchThread("t1");
    await until(() => box(w) === "First try", "it is in the box");
    type(w.app, "");
    await w.app.send("Second try");
    pc.chat = async ({ threadId, message, retry }) => { await pc.store.append(threadId, [{ role: "user", content: message, messageId: retry.messageId }]); return { type: "message", message: { role: "assistant", content: "Done." } }; };
    press(w.conversation(), "Retry");
    await settle();
    await w.app.newThread();
    await w.app.switchThread("t1");
    await w.app.saveUnsavedWork();
    assert.equal(box(w), "");
  } finally { w.close(); }
});

test("two windows writing in one conversation: both texts stay", async () => {
  const pc = computer();
  await pc.store.append("t1", [{ role: "user", content: "Hello" }]);
  const w = await pc.open({ launch: "t1" });
  try {
    await pc.drafts.save({ threadId: "t1", text: "From the other window", revision: 0 });
    type(w.app, "From this one");
    assert.equal(await w.app.saveUnsavedWork(), true);
    assert.equal(box(w), "From the other window\nFrom this one");
    assert.equal((await pc.drafts.get("t1")).text, "From the other window\nFrom this one");
  } finally { w.close(); }
});

test("a full disk: the text stays, the window says it isn't saved, and closing asks", async () => {
  const pc = computer();
  const w = await pc.open();
  try {
    pc.diskFull = true;
    type(w.app, "Keep this");
    assert.equal(await w.app.saveUnsavedWork(), false);
    assert.equal(w.app.unsavedWork().length, 1);
    assert.equal(box(w), "Keep this");
    assert.match(seen(w.app.composer.container), /Not saved yet/);
    assert.doesNotMatch(seen(w.app.composer.container), /SQLITE/);
    pc.diskFull = false;
    assert.equal(await w.app.saveUnsavedWork(), true);
    assert.doesNotMatch(seen(w.app.composer.container), /Not saved yet/);
  } finally { w.close(); }
});

test("attached files are shown as files, can be taken out, and go with the message", async () => {
  const pc = computer();
  let sent = null;
  pc.chat = async (params) => { sent = params; return { type: "message", message: { role: "assistant", content: "Read." } }; };
  const w = await pc.open();
  try {
    w.app.composer._addTo(w.app.threadId, { files: ["/home/u/a.txt", "/home/u/b.txt"] });
    type(w.app, "Compare");
    w.app.composer.filesRow.querySelectorAll("[data-remove]")[0].click();
    w.app.composer._submit();
    await settle();
    assert.equal(sent.message, "Compare\n[File: /home/u/b.txt]");
    const shown = seen(w.conversation());
    assert.match(shown, /Compare[\s\S]*b\.txt/);
    assert.doesNotMatch(shown, /\[File:/);
    assert.deepEqual(w.app.composer.files, []);
  } finally { w.close(); }
});

test("a pasted picture is attached; one that can't be read is said; text is left to the box", async () => {
  const pc = computer();
  const w = await pc.open();
  try {
    pc.clipboard = { ok: true, path: "/home/u/Pictures/Clipboard/c.png" };
    const picture = pasteEvent(["image/png"]);
    w.app.composer.textarea.dispatchEvent(picture);
    await settle();
    assert.equal(picture.defaultPrevented, true);
    assert.deepEqual(w.app.composer.files, ["/home/u/Pictures/Clipboard/c.png"]);
    pc.clipboard = { ok: false };
    w.app.composer.textarea.dispatchEvent(pasteEvent(["Files"]));
    await settle();
    assert.match(w.notices.at(-1), /could not be pasted/);
    const words = pasteEvent(["text/plain", "Files"], "words");
    w.app.composer.textarea.dispatchEvent(words);
    assert.equal(words.defaultPrevented, false);
  } finally { w.close(); }
});
