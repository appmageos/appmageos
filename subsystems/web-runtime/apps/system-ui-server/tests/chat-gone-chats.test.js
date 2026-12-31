// Chats deleted on the phone (Chat usage.md D4, sync-never-deletes-by-mistake.md): many at once wait for the person's answer.
import test from "node:test";
import assert from "node:assert/strict";
import { until, withChat } from "./helpers/chat-service.js";

const address = (i) => `120255501${String(i).padStart(2, "0")}@s.whatsapp.net`;
async function withChats(home, count) {
  const service = await home.start(), chats = [];
  for (let i = 0; i < count; i += 1) chats.push(await home.chat(service, address(i), `Person ${i}`));
  const gone = (from, to) => Promise.all(chats.slice(from, to).map((c) => service.handleChatDeleted("wa_1", { conversationId: c.providerConversationId })));
  const shown = async (s = service) => (await s.storage.getConversations({ sourceId: "wa_1", limit: 100 })).length;
  const waits = async (s = service) => (await s.getSources()).find((source) => source.id === "wa_1").deletedOnPhone;
  return { service, chats, gone, shown, waits };
}

test("a few chats deleted on the phone go from the list, without a question", () => withChat(async (home) => {
  const { gone, shown, waits } = await withChats(home, 20);
  await gone(0, 3);
  assert.deepEqual([await shown(), await waits(), home.notices.length], [17, 0, 0]);
}));

test("many at once stay until the person answers, also after a restart, and it is asked once", () => withChat(async (home) => {
  const { service, gone, shown, waits } = await withChats(home, 20);
  await gone(0, 12);
  await until(() => home.notices.length, "the question");
  await gone(12, 13);
  assert.deepEqual([await shown(), await waits(), home.notices.length], [20, 13, 1]);
  await home.crash(service);
  const next = await home.start();
  assert.deepEqual([await shown(next), await waits(next)], [20, 13]);
  assert.deepEqual(await next.answerDeletedChats("wa_1", true), { success: true, chats: 13, removed: true });
  assert.deepEqual([await shown(next), await waits(next)], [7, 0]);
}));

test("kept means kept; and a chat with a new message is no question any more", () => withChat(async (home) => {
  const { service, chats, gone, shown, waits } = await withChats(home, 20);
  await gone(0, 12);
  await service.ingestRawChat("wa_1", { id: "NEW", providerMessageId: "NEW", conversationId: chats[0].providerConversationId, senderId: chats[0].providerConversationId, text: "Still here", timestamp: new Date().toISOString() });
  assert.equal(await waits(), 11);
  await service.answerDeletedChats("wa_1", false);
  assert.deepEqual([await shown(), await waits()], [20, 0]);
}));

test("K2: the notification of a picture is in the person's language", () => withChat(async (home) => {
  const service = await home.start(), get = service.appServer.getService;
  await home.chat(service, address(1), "Ann");
  service.appServer.getService = async (name) => (name === "OSConfigurationService" ? { getSettings: async () => ({ language: "es" }) } : get(name));
  await service.ingestRawChat("wa_1", { id: "PIC", providerMessageId: "PIC", conversationId: address(1), senderId: address(1), mediaType: "image", timestamp: new Date().toISOString() });
  assert.deepEqual([home.notices[0].body, home.notices[0].actions[0].label], ["📷 Foto", "Marcar como leído"]);
}));
