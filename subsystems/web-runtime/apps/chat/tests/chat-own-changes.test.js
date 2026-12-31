// What a person changes only for themselves (docs/usage.md R2, D5, D7, Q1), on the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { ChatInfoPanel } from "../src/client/components/ChatInfoPanel.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

/** An open chat with its details beside it. `asked` holds the dialogs, `answers` what the person presses, in order. */
async function open(conv = {}, answer = {}) {
  const calls = [], asked = [], answers = [], on = {};
  globalThis.window.AppMageDialog = { request: async (dialog) => { asked.push(dialog); return answers.shift() ?? null; } };
  const store = new ChatStateStore({ socket: { on: (name, fn) => { on[name] = fn; }, off() {} }, rpc: async (method, params) => {
    calls.push([method.slice(8), params]);
    return method.slice(8) in answer ? answer[method.slice(8)] : /get(Messages|Pinned|Conv|Sources)/u.test(method) ? [] : null;
  } });
  store.state.conversations = [{ id: "ann", title: "Ann", kind: "direct", unreadCount: 0, ...conv }];
  await store.selectConversation("ann");
  Object.assign(store.state, { isRightPanelOpen: true, rightPanelMode: "info" });
  const el = new ScreenElement(), panel = new ChatInfoPanel(store);
  panel.mount(el);
  const press = async (selector, type = "click") => { await el.querySelector(selector).fire(type); await new Promise((r) => setTimeout(r, 20)); };
  return { store, calls, asked, answers, on, el, panel, press, called: (name) => calls.filter(([m]) => m === name).map(([, p]) => p) };
}

test("R2: marked as unread, the chat closes and shows the mark without a number", () => withPage(async () => {
  const view = await open({}, { markConversationUnread: { success: true, conversation: { id: "ann", unreadCount: 0, markedUnread: true } } });
  const read = view.called("markConversationRead").length;
  await view.press("#btn-unread-conv");
  assert.equal(view.store.state.activeConversationId, null);
  assert.equal(view.called("markConversationRead").length, read);
  const list = new ScreenElement();
  new ChatConversationList(view.store).mount(list);
  view.store.destroy();
  assert.match([list, ...(list.children || []), ...list.found.values()].map((e) => e.innerHTML).join(""), /class="unread-badge"[^>]*>•</u);
}));

test("R2: a chat that is gone is said, and nothing closes", () => withPage(async () => {
  const view = await open({}, { markConversationUnread: { success: false, error: "This chat is not here any more." } });
  await view.press("#btn-unread-conv");
  assert.equal(view.store.state.activeConversationId, "ann");
  assert.match(view.asked[0].message, /not here any more/u);
  view.store.destroy();
}));

test("Q1: muting asks for how long and shows until when; Cancel changes nothing", () => withPage(async () => {
  const muteUntil = new Date(Date.now() + 8 * 3600_000).toISOString();
  const view = await open({}, { setConversationMuted: { id: "ann", isMuted: true, muteUntil } });
  view.answers.push("cancel", "8h");
  await view.press("#toggle-mute-conv", "change");
  assert.deepEqual(view.called("setConversationMuted"), []);
  await view.press("#toggle-mute-conv", "change");
  assert.deepEqual(view.called("setConversationMuted"), [{ conversationId: "ann", isMuted: true, muteFor: "8h" }]);
  assert.deepEqual(view.asked[1].actions.map((a) => a.value), ["cancel", "8h", "1w", "always"]);
  assert.match(view.el.innerHTML, /info-setting-note">Until /u);
  await view.press("#toggle-mute-conv", "change");
  assert.equal(view.called("setConversationMuted")[1].isMuted, false);
  view.store.destroy();
}));

test("Q1: a mute whose time is over is shown as over", () => withPage(async () => {
  const view = await open({ isMuted: true, muteUntil: new Date(Date.now() - 1000).toISOString() });
  assert.doesNotMatch(view.el.innerHTML, /toggle-mute-conv" checked|info-setting-note/u);
  view.store.destroy();
}));

test("D7: one's own message asks for whom; somebody else's goes only for the person", () => withPage(async () => {
  const view = await open({}, { deleteMessage: { success: true } }), timeline = new ChatMessageTimeline(view.store);
  view.store.state.activeMessages = [{ id: "mine", isFromSelf: true }, { id: "theirs", isFromSelf: false }, { id: "gone", isFromSelf: true, deletedAt: "2026-12-01" }];
  view.answers.push("everyone", "me", "cancel", null, true, true);
  for (const id of ["mine", "mine", "mine", "theirs", "theirs", "gone"]) await timeline._deleteMessage(id);
  assert.deepEqual(view.called("deleteMessage"), [{ messageId: "mine" }, { messageId: "mine", onlyForMe: true }, { messageId: "theirs", onlyForMe: true }, { messageId: "gone", onlyForMe: true }]);
  assert.deepEqual(view.asked[0].actions.map((a) => a.value), ["cancel", "me", "everyone"]);
  assert.match(view.asked[3].message, /here and on your phone/u);
  timeline._activeIsGroup = true;
  await timeline._deleteMessage("theirs");
  assert.match(view.asked.at(-1).message, /your phone may still show it/u, "in a group the phone may not follow");
  view.store.destroy();
}));

test("D5: clearing asks, empties the open chat and keeps it open; also when another window did it", () => withPage(async () => {
  const view = await open({}, { clearConversation: { success: true } }), { state } = view.store;
  state.activeMessages = [{ id: "m1" }];
  view.answers.push(null, true);
  await view.press("#btn-clear-conv");
  assert.equal(state.activeMessages.length, 1);
  await view.press("#btn-clear-conv");
  assert.deepEqual([state.activeMessages.length, state.activeConversationId], [0, "ann"]);
  state.activeMessages = [{ id: "m2" }]; view.store._messageCache.set("ann", { messages: [{ id: "m2" }] });
  view.on["chat-conversation-cleared"]({ conversationId: "ann" });
  assert.deepEqual([state.activeMessages.length, view.store._messageCache.has("ann")], [0, false]);
  view.store.destroy();
}));

test("D5: deleting closes the chat and doesn't save its draft again; a refusal leaves everything", () => withPage(async () => {
  const answer = { deleteConversation: { success: false, error: "A message in this chat is not sent yet. Delete it or send it first." }, saveDraft: { success: true, revision: 1 } };
  const view = await open({}, answer), { store } = view;
  store.compose.setText("ann", "half");
  view.answers.push(true, true, true);
  await view.press("#btn-delete-conv");
  assert.deepEqual([store.state.activeConversationId, store.compose.of("ann").text], ["ann", "half"]);
  assert.match(view.asked[1].message, /not sent yet/u);
  answer.deleteConversation = { success: true };
  await view.press("#btn-delete-conv");
  assert.deepEqual([store.state.activeConversationId, store.state.conversations.length], [null, 0]);
  const saves = view.called("saveDraft").length;
  store.destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(view.called("saveDraft").length, saves);
}));
