// Chat usage.md, "Behaviour > The list and the open chat" (B1-B4) and "Safe rendering".
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatInfoPanel } from "../src/client/components/ChatInfoPanel.js";
import { ChatConversationHeader } from "../src/client/components/ChatConversationHeader.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { withPage, ScreenElement } from "./helpers/chat-screen.js";

const chat = (n, more = {}) => ({ id: `c${n}`, title: `Chat ${String(n).padStart(3, "0")}`, kind: "direct", sourceId: "local", providerConversationId: `local_${n}`, lastActivityAt: new Date(Date.UTC(2026, 11, 1) - n * 60_000).toISOString(), ...more });
/** A server with these chats, that sorts and cuts as the real one does. */
const run = (chats, body) => () => withPage(async () => {
  const calls = [], down = new Set();
  const store = new ChatStateStore({ socket: { on() {}, off() {} }, rpc: async (method, params = {}) => {
    const name = method.slice(8); calls.push([name, params]);
    if (down.has(name)) throw new Error("socket gone");
    if (name === "getSources") return [{ id: "local", providerType: "local", displayName: "This computer" }, { id: "wa_1", providerType: "whatsapp", displayName: "Work phone" }];
    if (name === "getConversation") return chats.find((c) => c.id === params.conversationId) || null;
    if (name !== "getConversations") return [];
    const order = params.sortOrder === "alphabetical" ? (a, b) => a.title.localeCompare(b.title) : (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt);
    return chats.filter((c) => Boolean(c.isArchived) === Boolean(params.isArchived)).sort((a, b) => Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) || order(a, b)).slice(params.offset || 0, (params.offset || 0) + params.limit).map((c) => ({ ...c }));
  } });
  try { await body({ store, calls, down, ids: () => store.state.conversations.map((c) => c.id) }); } finally { store.destroy(); }
});
const many = () => Array.from({ length: 120 }, (_, i) => chat(i));

test("B1: a pinned chat is at the top in every order", run([chat(1), chat(2), chat(3, { isPinned: true })], async ({ store, ids }) => {
  await store.init(); // the list is here, so every order is also made on this side
  for (const sort of ["recent", "unread_first", "alphabetical"]) { await store.setSort(sort); assert.equal(ids()[0], "c3", sort); }
}));

test("B1: another order is one of all chats, not of those shown", run(many().map((c, i) => ({ ...c, title: i === 100 ? "Aaron" : c.title })), async ({ store, ids }) => {
  await store.init();
  assert.ok(!ids().includes("c100"));
  await store.setSort("alphabetical");
  assert.equal(ids()[0], "c100");
}));

test("B2: a list that was scrolled further stays as long when it is refreshed; another list begins at its top", run(many(), async ({ store, ids }) => {
  await store.init(); await store.loadMoreConversations();
  assert.equal(ids().length, 100);
  await store.refreshConversations();
  assert.equal(ids().length, 100); assert.equal(store.state.hasMoreConversations, true);
  await store.loadMoreConversations();
  assert.equal(ids().length, 120);
  await store.setFilter("all");
  assert.equal(ids().length, 50);
}));

test("B3: an open chat that the list doesn't show keeps its name and its details", run([chat(1), chat(2, { isArchived: true, title: "Family", kind: "group" })], async ({ store }) => {
  await store.init(); await store.selectConversation("c2"); await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.getActiveConversation()?.title, "Family");
  const box = new ScreenElement(), header = new ChatConversationHeader(store); header.mount(box);
  assert.match(box.innerHTML, /Family/u);
  await store.toggleArchive("c2");
  assert.equal(store.getActiveConversation().isArchived, false);
  await store.selectConversation("c1");
  assert.equal(store.getActiveConversation().id, "c1");
}));

test("B4: Sync says when it did not work, and pressed twice it is one", run([chat(1)], async ({ store, calls, down }) => {
  await store.init();
  const before = calls.length, [one, two] = await Promise.all([store.syncMessages(), store.syncMessages()]);
  assert.deepEqual([one?.success, two?.success], [true, true]);
  assert.equal(calls.slice(before).filter(([m]) => m === "repairConversationMetadata").length, 1);
  down.add("repairConversationMetadata");
  assert.match((await store.syncMessages()).error, /Work phone/u);
  down.clear(); down.add("getConversations");
  assert.equal((await store.syncMessages()).success, false);
}));

test("the details name what is true: only here, no made-up number, and every file can be had", run([chat(1), chat(2, { sourceId: "wa_1", providerConversationId: "15550001111@s.whatsapp.net", avatarBlobId: "face" })], async ({ store, calls }) => {
  await store.init();
  const box = new ScreenElement(), panel = new ChatInfoPanel(store); panel.mount(box);
  await store.selectConversation("c1"); store.toggleInfoPanel();
  store.state.activeMessages = [{ id: "m1", parts: [{ kind: "image", metadata: {} }] }];
  panel.render(store.state);
  assert.doesNotMatch(box.innerHTML, /Encrypted|local_1/u); assert.match(box.innerHTML, /Only on this computer/u);
  assert.doesNotMatch(box.innerHTML, /href="#"/u);
  await box.querySelectorAll(".info-fetch")[0].click();
  assert.deepEqual(calls.at(-1), ["requestMessageMedia", { messageId: "m1" }]);
  await store.selectConversation("c2"); panel.render(store.state);
  assert.match(box.innerHTML, /Encrypted/u); assert.match(box.innerHTML, /\+15550001111/u); assert.match(box.innerHTML, /src="\/api\/blobs\/face"/u);
}));

test("a file is saved under its own name, from the details and from the chat", run([chat(1)], async ({ store }) => {
  await store.init();
  const box = new ScreenElement(), panel = new ChatInfoPanel(store); panel.mount(box);
  await store.selectConversation("c1"); store.toggleInfoPanel();
  const file = { id: "p1", kind: "file", blobId: "b1", metadata: { fileName: 'Plan "B".pdf' } };
  store.state.activeMessages = [{ id: "m1", parts: [file] }];
  panel.activeTab = "files";
  panel.render(store.state);
  const named = /href="\/api\/blobs\/b1" download="Plan &quot;B&quot;\.pdf"/u;
  assert.match(box.innerHTML, named);
  assert.match(new ChatMessageTimeline(store)._renderMessagePart(file, "m1"), named);
}));

test("a location asks no other computer by itself, and a caption can be edited", run([], async ({ store }) => {
  const timeline = new ChatMessageTimeline(store);
  const shown = timeline._renderMessagePart({ kind: "location", metadata: { degreesLatitude: 1, degreesLongitude: 2 } }, "m1");
  assert.doesNotMatch(shown, /<img/u); assert.match(shown, /Open in Maps/u);
  let current; timeline._editMessage = (_id, text) => { current = text; };
  store.state.activeMessages = [{ id: "m2", parts: [{ kind: "image", textContent: "the sea" }] }];
  const button = { getAttribute: () => "m2", classList: { contains: (c) => c === "btn-edit-msg" } };
  timeline._onClick({ target: { closest: () => button }, stopPropagation() {} });
  assert.equal(current, "the sea");
}));
