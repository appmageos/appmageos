// Chat usage.md, "Behaviour > New chats" (N1-N3). Found 2026-12-22: a contact's number was never read, so the chat was
// made under their email or id, where nothing arrives, and a typed "+…" number made a second chat beside the real one.
import test from "node:test";
import assert from "node:assert/strict";
import { withChat, until, ANN } from "./helpers/chat-service.js";

const contact = (id, displayName, phones = [], emails = []) => ({ id, displayName, phones: phones.map((value) => ({ value })), emails: emails.map((value) => ({ value })) });
const UK = "442079460958@s.whatsapp.net";

test("N1: a chat with a contact goes to their phone number, however it is written, and a message to it is sent there", () => withChat(async (home) => {
  const service = await home.start();
  home.contacts = [contact("c1", "Ann", ["+44 (20) 7946-0958"], ["ann@example.com"])];
  const conv = await service.createDirectConversation({ contactId: "c1", email: "ann@example.com", sourceId: "wa_1" });
  assert.deepEqual([conv.providerConversationId, conv.title, conv.contactId], [UK, "Ann", "c1"]);
  assert.equal((await service.sendMessage({ conversationId: conv.id, text: "Hi" })).success, true);
  assert.equal(home.wa.sent[0].conversationId, UK);
  assert.equal((await service.createDirectConversation({ phone: "+44 20 7946 0958" })).id, conv.id, "the same number made a second chat");
}));

test("N2: a chat that is there is used as it is, also when it is known under the other address", () => withChat(async (home) => {
  const service = await home.start(), lid = await home.chat(service, "998877@lid");
  await service.storage.upsertIdentity("wa_1", { providerIdentityId: "998877@lid", aliases: [UK] });
  await service.storage.updateConversation(lid.id, { isPinned: true, isMuted: true, localHidden: true });
  const conv = await service.createDirectConversation({ phone: "+442079460958", sourceId: "wa_1" });
  assert.deepEqual([conv.id, conv.isPinned, conv.isMuted, Boolean(conv.localHidden)], [lid.id, true, true, false]);
}));

test("N3: without a number, with half a number, or one that is not on WhatsApp nothing is made and the reason is said", () => withChat(async (home) => {
  const service = await home.start();
  home.contacts = [contact("c1", "Ann", [], ["ann@example.com"])];
  home.wa.onNumber = () => ({ exists: false });
  const code = async (params) => { const r = await service.createDirectConversation({ sourceId: "wa_1", ...params }); return [r.success, r.code]; };
  assert.deepEqual(await code({ contactId: "c1", email: "ann@example.com", title: "Ann" }), [false, "NO_NUMBER"]);
  assert.deepEqual(await code({ phone: "12" }), [false, "BAD_NUMBER"]);
  assert.deepEqual(await code({ phone: "+442079460958" }), [false, "NOT_ON_WHATSAPP"]);
  assert.equal((await service.getConversations({ includeEmpty: true })).length, 0);
  const sent = await service.messageContact({ contactId: "c1", sourceId: "wa_1", text: "Hi" });
  assert.deepEqual([sent.success, sent.code, home.wa.tried], [false, "NO_NUMBER", 0]);
}));

test("N1: WhatsApp's own spelling of the number is used; without an answer the number as given", () => withChat(async (home) => {
  const service = await home.start();
  home.wa.onNumber = () => ({ jid: ANN, exists: true });
  assert.equal((await service.createDirectConversation({ phone: "+442079460958" })).providerConversationId, ANN);
  home.wa.onNumber = () => { throw new Error("Connection Closed"); };
  assert.equal((await service.createDirectConversation({ phone: "+442079460959" })).providerConversationId, "442079460959@s.whatsapp.net");
}));

test("chats an earlier version made under a typed number or an email become part of the real one", () => withChat(async (home) => {
  let service = await home.start();
  const typed = await home.chat(service, "+44 20 7946 0958", "typed"), other = await home.chat(service, "+15550001111", "old"), real = await home.chat(service, ANN);
  const dead = await home.chat(service, "ann@example.com", "Ann");
  await service.storage.updateConversation(dead.id, { contactId: "c1" });
  await service.storage.saveMessage({ id: "m-old", conversationId: other.id, isFromSelf: true, localState: "failed", sentAt: new Date().toISOString() }, [{ kind: "text", textContent: "kept" }]);
  await home.crash(service);
  service = await home.start();
  assert.equal((await service.getConversation(typed.id)).providerConversationId, UK);
  assert.deepEqual((await service.getMessages(real.id)).map((m) => m.text), ["kept"]);
  home.contacts = [contact("c1", "Ann", ["+15550001111"])];
  await until(async () => (await service.createDirectConversation({ contactId: "c1", sourceId: "wa_1" })).id === real.id, "the real chat");
  assert.deepEqual((await service.getConversations({ includeEmpty: true })).map((c) => c.id).sort(), [typed.id, real.id].sort());
}));

test("N3: an empty or missing answer from WhatsApp doesn't stop anyone", () => withChat(async (home) => {
  const service = await home.start();
  for (const [answer, phone] of [[() => null, "+442079460958"], [() => undefined, "+442079460959"], [() => { throw new Error("Timed out"); }, "+442079460960"]]) {
    home.wa.onNumber = answer;
    const conv = await service.createDirectConversation({ phone, sourceId: "wa_1" });
    assert.equal(conv.providerConversationId, `${phone.slice(1)}@s.whatsapp.net`);
  }
}));

test("N4: a group is made on WhatsApp with its people, and shown only when WhatsApp made it", () => withChat(async (home) => {
  const service = await home.start(), people = ["+44 20 7946 0958", "+44 (20) 7946-0958", "+442079460959"];
  const group = await service.createGroup({ title: " Trip ", participants: people });
  assert.deepEqual(home.wa.groups, [{ subject: "Trip", participants: ["442079460958@s.whatsapp.net", "442079460959@s.whatsapp.net"] }]);
  assert.deepEqual([group.kind, group.title, group.providerConversationId], ["group", "Trip", "120363000000000001@g.us"]);
  const count = async () => (await service.getConversations({ includeEmpty: true })).length, before = await count();
  const code = async (more, onGroup = null) => { home.wa.onGroup = onGroup; const r = await service.createGroup({ title: "Trip", participants: people, ...more }); assert.ok(r.error); return r.code; };
  assert.equal(await code({ title: " " }), "NO_NAME");
  assert.equal(await code({ participants: [] }), "NO_PEOPLE");
  assert.equal(await code({ participants: ["12"] }), "BAD_NUMBER");
  assert.equal(await code({ sourceId: "source_local_default" }), "NO_GROUPS");
  assert.equal(await code({}, () => ({ id: "wa_group_17@g.us" })), "UNKNOWN", "the bridge's own name is no group");
  assert.equal(await code({}, () => { throw new Error("WhatsApp bridge not connected"); }), "OFFLINE");
  service.groupDeadlineMs = 20;
  assert.equal(await code({}, () => new Promise(() => {})), "UNKNOWN");
  assert.equal(await count(), before);
}));

test("N2: storing a chat that is there keeps its pin, archive, mute, block and count, unless they are given", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), all = ["isPinned", "isArchived", "isMuted", "isBlocked", "unreadCount"];
  const now = (c) => all.map((k) => Number(c[k]));
  await service.storage.updateConversation(ann.id, { isPinned: true, isArchived: true, isMuted: true, isBlocked: true, unreadCount: 3 });
  assert.deepEqual(now(await home.chat(service)), [1, 1, 1, 1, 3]);
  const given = await service.storage.upsertConversation({ id: "another", sourceId: "wa_1", providerConversationId: ANN, isPinned: false });
  assert.deepEqual([given.id, ...now(given)], [ann.id, 0, 1, 1, 1, 3]);
}));
