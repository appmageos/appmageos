// Chat usage.md, "Groups" (G1-G4), in the window.
import test from "node:test";
import assert from "node:assert/strict";
import { appDialogs } from "@appmage/app-sdk/component";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatInfoPanel } from "../src/client/components/ChatInfoPanel.js";
import { NewChatModal } from "../src/client/components/NewChatModal.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const GROUP = "120363000000000001@g.us", ANN = "15550001111@s.whatsapp.net";
const tick = () => new Promise((r) => { setTimeout(r, 5); });
const people = () => [{ id: "9@lid", isSelf: true, admin: true, phone: null, name: null }, { id: ANN, name: "<b>Ann</b>", phone: "+15550001111", admin: false, isSelf: false }];

const withGroup = (body) => () => withPage(async (page) => {
  const s = { calls: [], answers: { getGroupMembers: { success: true, isAdmin: true, members: people() } }, said: [], yes: true };
  const before = { destructive: appDialogs.destructive, alert: appDialogs.alert };
  appDialogs.destructive = async (text, { vars } = {}) => { s.said.push(text); s.asked = vars; return s.yes; };
  appDialogs.alert = async (text) => { s.said.push(text); };
  const listeners = new Map();
  const store = new ChatStateStore({ rpc: async (method, params) => {
    const name = method.split(".")[1];
    s.calls.push([name, params]);
    if (method === "ContactsRpc.listContacts") return { contacts: [{ id: "c1", displayName: "Ben", phones: [{ value: "+15550002222" }] }] };
    if (s.answers[name] instanceof Error) throw s.answers[name];
    return s.answers[name] ?? null;
  }, socket: { on: (e, fn) => listeners.set(e, fn), off() {} } });
  store.state.sources = [{ id: "wa_1", providerType: "whatsapp" }];
  store.state.conversations = [{ id: "g", sourceId: "wa_1", kind: "group", title: "Trip", providerConversationId: GROUP }, { id: "a", sourceId: "wa_1", kind: "direct", title: "Ann", providerConversationId: ANN }];
  const box = new ScreenElement(), panel = new ChatInfoPanel(store, { onAddMembers: (conv) => { s.adding = conv.id; } });
  store.subscribe((state) => panel.render(state));
  panel.mount(box);
  try { await body({ s, store, box, page, event: (e, p) => listeners.get(e)(p), called: (name) => s.calls.filter(([n]) => n === name).map(([, p]) => p),
    async open(id) { store.state.activeConversationId = id; store.toggleInfoPanel(); await tick(); await tick(); } }); } finally { store.destroy(); Object.assign(appDialogs, before); }
});

test("G1/G3: a group's details show its members; an admin can remove, after being asked", withGroup(async ({ s, box, open, called }) => {
  await open("g");
  assert.match(box.innerHTML, /Members \(2\)/u); assert.match(box.innerHTML, /&lt;b&gt;Ann/u); assert.match(box.innerHTML, /Admin/u);
  assert.equal(called("getGroupMembers").length, 1, "asked once, not at each redraw");
  const remove = box.querySelectorAll(".info-member-remove");
  assert.equal(remove.length, 1, "not for the person");
  s.yes = false; await remove[0].click();
  assert.deepEqual([s.said.length, called("removeGroupMember").length], [1, 0]);
  s.yes = true; s.answers.removeGroupMember = { success: false, error: "WhatsApp did not allow this. In this group only an admin can do it." };
  await remove[0].click(); await tick();
  assert.deepEqual(called("removeGroupMember"), [{ conversationId: "g", memberId: ANN, name: "+15550001111" }]);
  assert.match(s.asked.name, /15550001111/u, "the question shows the number, since members choose their own names");
  assert.match(s.said.at(-1), /only an admin/u);
  box.querySelector("#btn-add-members").click(); assert.equal(s.adding, "g");
  s.answers.leaveGroup = { success: true }; s.answers.getGroupMembers = { success: false, error: "WhatsApp doesn't show who is in this group. You may not be in it any more." };
  await box.querySelector("#btn-leave-group").click(); await tick(); await tick();
  assert.deepEqual(called("leaveGroup"), [{ conversationId: "g" }]);
  assert.match(box.innerHTML, /may not be in it any more/u); assert.equal(box.querySelector("#btn-leave-group"), null);
}));

test("G1: no removing for others, the list follows changes, and a failure is said with Try again", withGroup(async ({ s, box, open, event, called }) => {
  s.answers.getGroupMembers = { success: true, isAdmin: false, members: people() };
  await open("g");
  assert.equal(box.querySelectorAll(".info-member-remove").length, 0);
  event("chat-group-participants-changed", { conversationId: GROUP }); await tick();
  assert.equal(called("getGroupMembers").length, 2);
  s.answers.getGroupMembers = new Error("socket gone");
  event("chat-group-participants-changed", { conversationId: GROUP }); await tick(); await tick();
  assert.match(box.innerHTML, /could not be loaded/u); assert.doesNotMatch(box.innerHTML, /socket gone/u);
  s.answers.getGroupMembers = { success: true, isAdmin: false, members: people() };
  await box.querySelector("#btn-members-again").click(); await tick(); await tick();
  assert.match(box.innerHTML, /Members \(2\)/u);
}));

test("a chat with one person has no members", withGroup(async ({ box, open, called }) => {
  await open("a");
  assert.equal(called("getGroupMembers").length, 0); assert.doesNotMatch(box.innerHTML, /info-members|btn-leave-group/u);
}));

test("G2: who was not added stays in the dialog with the reason; who was added does not", withGroup(async ({ s, store, page, called }) => {
  await NewChatModal.show(store, null, { addTo: store.state.conversations[0] });
  const box = page.children.at(-1), get = (id) => box.querySelector(id);
  assert.match(box.innerHTML, /Add people to Trip/u);
  await get("#btn-create-new-chat").click();
  assert.equal(called("addGroupMembers").length, 0);
  await get("#modal-contacts-scroll").querySelectorAll(".modal-contact-row")[0].click();
  s.answers.addGroupMembers = { success: false, results: [{ phone: "+15550002222", success: true }, { phone: "+15550003333", success: false, error: "{name} is already in the group.", values: { name: "+15550003333" } }] };
  get("#input-recipient").value = "+15550003333"; await get("#btn-create-new-chat").click();
  assert.deepEqual(called("addGroupMembers")[0], { conversationId: "g", phones: ["+15550002222", "+15550003333"] });
  assert.equal(get("#new-chat-problem").textContent, "+15550003333 is already in the group.");
  assert.doesNotMatch(get("#group-people").innerHTML, /5550002222/u); assert.match(get("#group-people").innerHTML, /5550003333/u);
  s.answers.addGroupMembers = { success: true };
  await get("#btn-create-new-chat").click();
  assert.equal(box.removed, true);
}));
