// Chat without room for the copy before its database is changed (usage.md U3): it says so, and opens by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { OsChatApp } from "../src/client/components/OsChatApp.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const waiting = (freeBytes = 3e6) => Object.assign(new Error("Chat is waiting for free space."), { code: "WAITS_TO_OPEN", details: { app: "chat", reason: "NO_SPACE", neededBytes: 40e6, freeBytes } });
const settle = (ms = 5) => new Promise((resolve) => { setTimeout(resolve, ms); });

const withWaiting = (body) => () => withPage(async () => {
  const listeners = new Map(), calls = [], page = { error: waiting() };
  const store = new ChatStateStore({ rpc: async (method) => {
    calls.push(method.slice(8));
    if (page.error) throw page.error;
    return method.endsWith("getSources") ? [{ id: "wa_1", providerType: "whatsapp" }] : method.endsWith("getConversations") ? [{ id: "ann", title: "Ann" }] : [];
  }, socket: { on: (name, fn) => listeners.set(name, fn), off() {} } });
  store.askAgainMs = 15;
  const workspace = new ScreenElement(), app = Object.create(OsChatApp.prototype);
  Object.assign(app, { store, _chatLoaded: true, workspace, t: (key) => key });
  workspace.appendChild = (child) => workspace.found.set("#chat-no-accounts-overlay", child);
  const overlay = () => workspace.found.get("#chat-no-accounts-overlay");
  store.subscribe((state) => app._updateNoAccountsOverlay(state));
  try { await body(Object.assign(page, { store, app, overlay, calls, asked: () => calls.filter((c) => c === "getConversations").length, changed: () => listeners.get("chat-conversations-refresh")() })); } finally { store.destroy(); }
});

test("U3: Chat says what it waits for, not that an account is missing; it opens by itself", withWaiting(async (page) => {
  await page.store.init(); await settle();
  const text = page.overlay().innerHTML;
  for (const words of ["Chat is waiting for free space", "It needs 40 MB of free space and 3 MB is free.", "Chat opens by itself", "No message is lost."]) assert.ok(text.includes(words), words);
  assert.doesNotMatch(text, /No Chat Accounts/u);
  assert.equal(page.app.chatIsOpen(), false, "commands are off");
  let opened = false; void page.store.opened().then(() => { opened = true; });
  page.error = waiting(9e6); await settle(40);
  assert.ok(page.overlay().innerHTML.includes("9 MB is free")); assert.equal(opened, false);
  page.error = null; await settle(50);
  assert.equal(page.overlay().style.display, "none");
  assert.deepEqual([opened, page.app.chatIsOpen(), page.store.state.conversations.length, page.store.state.sources.length], [true, true, 1, 1]);
  const asked = page.asked(); await settle(40);
  assert.equal(page.asked(), asked, "it stops asking");
}));

test("U3: Chat opens at once when the server says so, and a closed window stops asking", withWaiting(async (page) => {
  page.store.askAgainMs = 60_000;
  await page.store.init();
  page.error = null; page.changed(); await settle(450);
  assert.equal(page.store.state.waiting, null);
  page.error = waiting(); page.store.askAgainMs = 15; await page.store.refreshConversations(); page.store.destroy();
  const asked = page.asked(); await settle(40);
  assert.equal(page.asked(), asked);
}));
