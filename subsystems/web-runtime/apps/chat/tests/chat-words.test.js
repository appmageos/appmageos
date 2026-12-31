// Chat usage.md, "Keyboard, touch and language" (K1, K2). Found 2026-12-22: the actions of a message needed a mouse,
// the clock was always the 12-hour one, and many words were English in every language.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { ChatConversationHeader } from "../src/client/components/ChatConversationHeader.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { pressWithKeys } from "../src/client/words.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

async function inGerman(run) {
  const before = globalThis.translationManager;
  globalThis.translationManager = { currentLanguage: "de", t: (key, values = {}) => `«${String(key).replace(/\{(\w+)\}/gu, (_, n) => values[n])}»` };
  try { return await run(); } finally { globalThis.translationManager = before; }
}
const at = (days) => { const d = new Date(); d.setDate(d.getDate() - days); d.setHours(15, 5, 0, 0); return d.toISOString(); };
const store = { state: { activeMessages: [], conversations: [] }, subscribe() {} };

test("K2: the clock and the words are the person's", () => inGerman(() => withPage(async () => {
  const timeline = new ChatMessageTimeline(store), list = new ChatConversationList(store);
  const bubble = (over) => timeline._renderMessageBubble({ id: "m", sentAt: at(0), localState: "received", parts: [{ kind: "image", metadata: {} }], ...over }, false);
  assert.match(bubble({}), /15:05/u);
  assert.doesNotMatch(bubble({}), /PM/u);
  assert.match(bubble({}), /«Photo»/u);
  assert.match(bubble({ deletedAt: at(0) }), /«This message was deleted»/u);
  assert.deepEqual([timeline._formatDateSeparator(new Date(at(0))), timeline._formatDateSeparator(new Date(at(1)))], ["«Today»", "«Yesterday»"]);
  assert.equal(list._formatTime(at(0)), "15:05");
  assert.match(list._renderItem({ id: "c", title: "Ann", lastMessagePreview: "📷 Photo" }), /📷 «Photo»/u);
  assert.match(list._renderItem({ id: "c", title: "Ann", lastMessagePreview: "Photo of us" }), />Photo of us</u);
  assert.equal(timeline._quotedSnippetText({ parts: [{ kind: "text", textContent: "a & b" }] }), "a & b");
})));

test("K2: a person seen last on another day is not shown as seen today", () => inGerman(() => withPage(async () => {
  const box = new ScreenElement(), conv = { id: "c", title: "Ann", kind: "direct" };
  const header = new ChatConversationHeader({ state: {}, getActiveConversation: () => conv }); header.container = box;
  header.render({ activeConversationId: "c", conversations: [conv], presences: { c: { lastSeen: at(1) } } });
  assert.match(box.html, /«Last seen «Yesterday» 15:05»/u);
})));

test("K1: the actions are there without a mouse, with a name, and rows open with Enter", async () => {
  const html = new ChatMessageTimeline(store)._renderMessageBubble({ id: "m", isFromSelf: true, sentAt: at(0), localState: "sent", parts: [{ kind: "text", textContent: "hi" }] }, false);
  const buttons = html.match(/<button class="hover-action-btn[^>]*>/gu);
  assert.ok(buttons.length >= 5 && buttons.every((b) => /aria-label="[^"]+"/u.test(b)));
  const css = await readFile(new URL("../assets/chat.css", import.meta.url), "utf8");
  assert.match(css, /focus-within \.chat-bubble-hover-actions/u);
  assert.doesNotMatch(/\n\.chat-bubble-hover-actions \{[^}]*\}/u.exec(css)[0], /display: none/u);
  const row = new ScreenElement(); let opened = 0;
  row.setAttribute("role", "button"); row.addEventListener("click", () => { opened += 1; });
  pressWithKeys(row);
  for (const key of ["Enter", " ", "a"]) await row.fire("keydown", { key });
  assert.equal(opened, 2);
});
