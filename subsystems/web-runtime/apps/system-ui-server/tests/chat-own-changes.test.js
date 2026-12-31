// Chat usage.md R2, D5, D6, D7, Q1: what a person changes only for themselves, here and on their phone.
import test from "node:test";
import assert from "node:assert/strict";
import { access, writeFile, mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withChat, until, NOT_CONNECTED } from "./helpers/chat-service.js";
import { muteEnd } from "../src/server/chat/MuteTime.js";

const at = (minutes) => new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString();
async function open(home, { kind } = {}) {
  const service = await home.start(), changes = home.changes = [];
  home.wa.manager.chatModify = async (_id, { conversationId, mod }) => { changes.push([conversationId, mod]); };
  const ann = kind === "group"
    ? await service.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: "120363000000000002@g.us", kind, title: "Family" })
    : await home.chat(service);
  return { service, ann };
}
const said = (service, conv, id, minute, more = {}) => service.storage.saveMessage({ id, conversationId: conv.id, providerMessageId: `P-${id}`, isFromSelf: false, localState: "received", incrementUnread: false, sentAt: at(minute), ...more }, [{ kind: "text", textContent: `words of ${id}` }]);
const arrives = (service, conv, id, minute, more = {}) => service.ingestRawChat("wa_1", { providerConversationId: conv.providerConversationId, providerMessageId: `P-${id}`, text: `words of ${id}`, senderId: conv.providerConversationId, timestamp: at(minute), ...more });

test("R2: a chat marked as unread stays so, also on the phone, until it is opened", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await said(service, ann, "m1", 1);
  const { conversation } = await service.markConversationUnread(ann.id);
  assert.deepEqual([conversation.unreadCount, conversation.markedUnread], [0, true]);
  assert.deepEqual((await service.getConversations({ unreadOnly: true })).map((c) => c.id), [ann.id]);
  await until(() => home.changes.length, "the phone");
  const seconds = Date.parse(at(1)) / 1000;
  assert.deepEqual(home.changes[0], [ann.providerConversationId, { markRead: false, lastMessages: { lastMessageTimestamp: seconds, messages: [{ key: { remoteJid: ann.providerConversationId, id: "P-m1", fromMe: false }, timestamp: seconds }] } }]);
  await home.chat(service); // found again, for example by New Conversation
  assert.equal((await service.getConversation(ann.id)).markedUnread, true);
  await service.markConversationRead(ann.id);
  await until(() => home.changes.length === 2, "the mark to go");
  assert.equal(home.changes[1][1].markRead, true);
  assert.equal((await service.getConversation(ann.id)).markedUnread, false);
}));

test("R2: a new message counts from one, and a count is not replaced by the mark", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await service.markConversationUnread(ann.id);
  await arrives(service, ann, "m1", 1);
  const conv = await service.getConversation(ann.id);
  assert.deepEqual([conv.unreadCount, conv.markedUnread], [1, false]);
  await service.markConversationUnread(ann.id);
  assert.equal((await service.getConversation(ann.id)).unreadCount, 1);
}));

test("R2: marked as unread on the phone it is marked here", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  const conv = await service.ensureExternalConversation("wa_1", { id: ann.providerConversationId, unreadCount: -1 });
  assert.deepEqual([conv.unreadCount, conv.markedUnread], [0, true]);
}));

test("R2: in a group no message of somebody else is named to WhatsApp, only the time", () => withChat(async (home) => {
  const { service, ann } = await open(home, { kind: "group" });
  await said(service, ann, "m1", 1);
  await service.markConversationUnread(ann.id);
  await until(() => home.changes.length, "the phone");
  assert.deepEqual(home.changes[0][1].lastMessages, { lastMessageTimestamp: Date.parse(at(1)) / 1000 });
}));

test("D6: a chat that was deleted is in the list again with a new message, not with old ones", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await service.storage.updateConversation(ann.id, { localHidden: true });
  await arrives(service, ann, "old", 1, { isHistory: true });
  assert.deepEqual((await service.getConversations({})).map((c) => c.id), []);
  await arrives(service, ann, "new", 2);
  assert.deepEqual((await service.getConversations({})).map((c) => c.id), [ann.id]);
}));

test("Q1: a chat muted for 8 hours gets that end here and on the phone, and notifications come again after it", () => withChat(async (home) => {
  const { service, ann } = await open(home), start = Date.now();
  const conv = await service.setConversationMuted(ann.id, true, null, "8h");
  const end = Date.parse(conv.muteUntil);
  assert.ok(end >= start + 8 * 3600_000 && end <= Date.now() + 8 * 3600_000);
  await until(() => home.changes.length, "the phone");
  assert.deepEqual(home.changes[0][1], { mute: end }, "in milliseconds, as a point in time");
  await arrives(service, ann, "m1", 1);
  assert.equal(home.notices.length, 0);
  await service.storage.updateConversation(ann.id, { muteUntil: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await service.getConversation(ann.id)).isMuted, false);
  assert.deepEqual([(await service.getConversations({ isMuted: true })).length, (await service.getConversations({ isMuted: false })).length], [0, 1]);
  await arrives(service, ann, "m2", 2);
  assert.equal(home.notices.length, 1);
}));

test("Q1: always has no end, unmuting takes it away, and a time that is over is refused", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  const always = await service.setConversationMuted(ann.id, true, null, "always");
  assert.deepEqual([always.isMuted, always.muteUntil], [true, null]);
  await service.setConversationMuted(ann.id, false);
  await until(() => home.changes.length === 2, "the phone");
  assert.deepEqual(home.changes.map(([, mod]) => mod.mute), [-1, null]);
  for (const time of ["2020-01-01T10:00", "soon"]) assert.equal((await service.setConversationMuted(ann.id, true, time)).code, "BAD_TIME");
  assert.equal((await service.getConversation(ann.id)).isMuted, false);
}));

test("Q1: the end chosen on the phone holds here, in every form WhatsApp writes it", () => withChat(async (home) => {
  const { service, ann } = await open(home), end = Math.floor(Date.now() / 1000) + 3600, iso = new Date(end * 1000).toISOString();
  for (const muteUntil of [end * 1000, end]) assert.equal((await service.ensureExternalConversation("wa_1", { id: ann.providerConversationId, isMuted: true, muteUntil })).muteUntil, iso);
  const over = await service.ensureExternalConversation("wa_1", { id: ann.providerConversationId, isMuted: true, muteUntil: 1_700_000_000_000 });
  assert.equal(over.isMuted, false);
  assert.deepEqual([-1, 18446744073709551615, 28800, null].map(muteEnd), [null, null, null, null]);
}));

const ids = async (service, conv) => (await service.getMessages(conv.id)).map((m) => m.id).sort();
const there = (file) => access(file).then(() => true, () => false);

test("D5: a cleared chat is empty here and on the phone, stays in the list, and history doesn't fill it again", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await arrives(service, ann, "m1", 1); await arrives(service, ann, "m2", 2);
  assert.equal((await service.clearConversation(ann.id)).success, true);
  assert.deepEqual(await ids(service, ann), []);
  assert.deepEqual(await service.searchChat("words"), []);
  const [conv] = await service.getConversations({});
  assert.deepEqual([conv.id, conv.unreadCount, conv.lastMessagePreview], [ann.id, 0, ""]);
  assert.ok(home.events.some(([name, e]) => name === "chat-conversation-cleared" && e.conversationId === ann.id));
  await until(() => home.changes.length, "the phone");
  assert.equal(home.changes[0][1].clear, true);
  assert.equal(home.changes[0][1].lastMessages.messages[0].key.id, "P-m2");
  await arrives(service, ann, "m1", 1, { isHistory: true });
  assert.equal((await service.getMessages(ann.id)).length, 0);
  await arrives(service, ann, "late", 3); // written before the clearing, never seen here: it is new
  assert.equal((await service.getMessages(ann.id)).length, 1);
}));

test("D5, D6: a deleted chat takes its draft along and comes back with a new message only", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await arrives(service, ann, "m1", 1);
  await service.saveDraft(ann.id, "half");
  assert.equal((await service.deleteConversation(ann.id)).success, true);
  assert.deepEqual(await service.getConversations({}), []);
  assert.equal(await service.getDraft(ann.id), null);
  await until(() => home.changes.length, "the phone");
  assert.equal(home.changes[0][1].delete, true);
  await arrives(service, ann, "m1", 1, { isHistory: true });
  assert.deepEqual(await service.getConversations({}), []);
  await arrives(service, ann, "m2", 2);
  assert.deepEqual((await service.getConversations({})).map((c) => c.id), [ann.id]);
  assert.equal((await service.getMessages(ann.id)).length, 1);
}));

test("D5: a chat with a message that isn't sent is refused whole", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await arrives(service, ann, "m1", 1);
  home.wa.fail = NOT_CONNECTED;
  await service.sendMessage({ conversationId: ann.id, text: "waits" });
  for (const change of ["clearConversation", "deleteConversation"]) assert.equal((await service[change](ann.id)).code, "UNSENT");
  assert.equal((await service.getMessages(ann.id)).length, 2);
}));

test("D5: files go with their messages, but not one that another chat still shows", () => withChat(async (home) => {
  const { service, ann } = await open(home), ben = await home.chat(service, "15550002222@s.whatsapp.net", "Ben");
  const keep = async (name) => { const blob = await service.blobStore.storeBlob(Buffer.from(name)); await service.storage.upsertBlob(blob); return blob; };
  const [one, both, thumb] = [await keep("one"), await keep("both"), await keep("thumb")];
  const show = (id, conv, blob, metadata = {}) => service.storage.saveMessage({ id, conversationId: conv.id, providerMessageId: `P-${id}`, sentAt: at(1) }, [{ kind: "image", blobId: blob.id, metadata }]);
  await show("a", ann, one, { thumbnailBlobId: thumb.id }); await show("b", ann, both); await show("c", ben, both);
  await service.clearConversation(ann.id);
  assert.deepEqual([await there(one.storagePath), await there(thumb.storagePath), await there(both.storagePath)], [false, false, true]);
  assert.ok(await service.storage.getBlob(both.id));
}));

test("D7: somebody else's message is deleted only for the person, and doesn't come back", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await said(service, ann, "m1", 1); await said(service, ann, "m2", 2);
  assert.equal((await service.deleteMessage("m1")).code, "NOT_YOURS");
  assert.equal((await service.deleteMessage("m1", { onlyForMe: true })).success, true);
  assert.deepEqual(await ids(service, ann), ["m2"]);
  await until(() => home.changes.length, "the phone");
  assert.deepEqual(home.changes[0][1], { deleteForMe: { deleteMedia: false, key: { remoteJid: ann.providerConversationId, id: "P-m1", fromMe: false }, timestamp: Date.parse(at(1)) / 1000 } });
  for (const isHistory of [true, false]) await arrives(service, ann, "m1", 1, { isHistory });
  assert.deepEqual(await ids(service, ann), ["m2"]);
}));

test("D5, D7: a full resync brings back nothing the person deleted, and the phone still hears of it", () => withChat(async (home) => {
  const { service, ann } = await open(home), ben = await home.chat(service, "15550002222@s.whatsapp.net", "Ben"), cy = await home.chat(service, "15550003333@s.whatsapp.net", "Cy");
  service.mutationEngine.retryMs = 1;
  let offline = true;
  home.wa.manager.chatModify = async (_id, { conversationId, mod }) => { if (offline) throw new Error(NOT_CONNECTED); home.changes.push([conversationId, mod]); };
  for (const conv of [ann, ben, cy]) { await arrives(service, conv, `${conv.id}-1`, 1); await arrives(service, conv, `${conv.id}-2`, 2); }
  const [first] = await service.getMessages(cy.id);
  await service.clearConversation(ann.id); await service.deleteConversation(ben.id); await service.deleteMessage(first.id, { onlyForMe: true });
  await service.resyncSourceFromStart("wa_1");
  for (const conv of [ann, ben, cy]) for (const n of [1, 2]) await arrives(service, conv, `${conv.id}-${n}`, n, { isHistory: true });
  const kept = async (conv) => (await service.getMessages((await service.storage.getConversationByProviderId("wa_1", conv.providerConversationId)).id)).length;
  assert.deepEqual([await kept(ann), await kept(ben), await kept(cy)], [0, 0, 1]);
  assert.ok(!(await service.getConversations({})).some((c) => c.providerConversationId === ben.providerConversationId));
  offline = false;
  await until(() => home.changes.length === 3, "the phone");
  assert.deepEqual(home.changes.map(([, mod]) => Object.keys(mod)[0]).sort(), ["clear", "delete", "deleteForMe"]);
}));

test("D5, D6: what was written while the account was away is new, though it comes as history", () => withChat(async (home) => {
  const { service, ann } = await open(home), ben = await home.chat(service, "15550002222@s.whatsapp.net", "Ben");
  for (const conv of [ann, ben]) await arrives(service, conv, `${conv.id}-1`, 1);
  // Sent from here: WhatsApp's own time for it is a little later than this computer's.
  await said(service, ann, "mine", 2, { isFromSelf: true, localState: "sent" });
  await service.clearConversation(ann.id); await service.deleteConversation(ben.id);
  await arrives(service, ann, "mine", 3, { isFromSelf: true, isHistory: true });
  for (const conv of [ann, ben]) { await arrives(service, conv, `${conv.id}-1`, 1, { isHistory: true }); await arrives(service, conv, `${conv.id}-new`, 9, { isHistory: true }); }
  for (const conv of [ann, ben]) assert.deepEqual((await service.getMessages(conv.id)).map((m) => m.providerMessageId), [`P-${conv.id}-new`]);
  assert.equal((await service.getConversations({})).length, 2);
}));

test("D6: writing in a deleted chat puts it in the list again", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  await arrives(service, ann, "m1", 1);
  await service.deleteConversation(ann.id);
  await service.sendMessage({ conversationId: ann.id, text: "hello again" });
  assert.deepEqual((await service.getConversations({})).map((c) => c.id), [ann.id]);
}));

test("D7: what was deleted for everyone while offline still goes to the others when it was then deleted here", () => withChat(async (home) => {
  const { service, ann } = await open(home), deleted = [];
  service.mutationEngine.retryMs = 1;
  await said(service, ann, "m1", 1, { isFromSelf: true, localState: "sent" });
  let offline = true;
  home.wa.manager.deleteMessage = async (_id, p) => { if (offline) throw new Error(NOT_CONNECTED); deleted.push(p.messageKey); };
  await service.deleteMessage("m1");
  await service.deleteMessage("m1", { onlyForMe: true });
  offline = false;
  await until(() => home.changes.length, "both changes");
  assert.deepEqual(deleted, ["P-m1"]);
  assert.equal(home.notices.length, 0);
}));

test("D5: when WhatsApp keeps refusing, the person hears that it is still on the phone", () => withChat(async (home) => {
  const { service, ann } = await open(home);
  service.mutationEngine.retryMs = 1;
  home.wa.manager.chatModify = async () => { throw new Error("not allowed"); };
  await service.clearConversation(ann.id);
  await until(() => home.notices.length, "the notice");
  assert.match(home.notices[0].body, /still on your phone/u);
}));

test("D5, D7: the copies the WhatsApp program keeps go too, with their files", async () => {
  const { BridgeProviderStore } = await import("../../whatsapp-bridge/src/BridgeProviderStore.js");
  const { WhatsAppBridgeEngine: Bridge } = await import("../../whatsapp-bridge/src/bridge-server.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-forget-"));
  try {
    const store = new BridgeProviderStore(path.join(dir, "state")), jid = "15550001111@s.whatsapp.net", lid = "777@lid", asked = [];
    const bridge = Object.assign(Object.create(Bridge.prototype), { accountId: "wa_1", status: "connected", providerStore: store, mediaDir: path.join(dir, "media"), _rawMessagesCache: new Map([["B", {}]]), _messagesCache: new Map([[jid, [{ id: "A", timestamp: new Date(100_000).toISOString() }, { id: "C", timestamp: new Date(300_000).toISOString() }]]]), _pnToLid: new Map([[jid, lid]]), _lidToPn: new Map([[lid, jid]]), sock: { chatModify: async (mod, to) => { asked.push([to, mod]); } } });
    await mkdir(bridge.mediaDir);
    const keep = async (remoteJid, id, messageTimestamp) => { const key = { remoteJid, id, fromMe: false }; store.saveRawMessage({ key, messageTimestamp, message: { conversation: id } }); await bridge._keepMedia("thumb", bridge._mediaKey(key), "jpg", Buffer.from(id)); };
    await keep(jid, "A", 100); await keep(lid, "B", 200); await keep(jid, "C", 300); await keep("15550002222@s.whatsapp.net", "D", 100);
    const left = () => ["A", "B", "C", "D"].filter((id) => store.getRawMessage(id)).join("");
    await bridge.chatModify({ conversationId: jid, mod: { clear: true, lastMessages: { lastMessageTimestamp: 200 } } });
    const cached = () => bridge._messagesCache.get(jid).map((m) => m.id).join("");
    assert.deepEqual([left(), (await readdir(bridge.mediaDir)).length, bridge._rawMessagesCache.size, cached()], ["CD", 2, 0, "C"]);
    const { chatModify } = bridge.sock;
    bridge.sock.chatModify = async () => { asked.push("refused"); throw new Error("not allowed"); };
    await assert.rejects(bridge.chatModify({ conversationId: jid, mod: { deleteForMe: { key: { id: "C" } } } }), /not allowed/u);
    assert.deepEqual([left(), (await readdir(bridge.mediaDir)).length, asked.length, cached()], ["D", 1, 2, ""], "gone here, whatever WhatsApp answers");
    bridge.sock.chatModify = chatModify;
    bridge.canonicalJid = (id) => bridge._lidToPn.get(id) || id;
    await bridge.chatModify({ conversationId: jid, mod: { delete: true, lastMessages: { lastMessageTimestamp: 1 } } });
    assert.deepEqual(["15550002222@s.whatsapp.net", lid, jid].map((id) => bridge._isOwnDelete(id)), [false, true, false], "its own report once, then the phone's count");
    store.close?.();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
