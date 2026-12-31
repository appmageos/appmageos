// Chat usage.md, "Accounts": chats leave this computer only when a person removes the account. An account list that is
// empty, or can't be read, says nothing about that. Found 2026-12-23: it deleted all chats, unsent messages and drafts.
import test from "node:test";
import assert from "node:assert/strict";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import { ANN, BEN, withChat, until, NOT_CONNECTED } from "./helpers/chat-service.js";

async function withHistory(home) {
  const service = await home.start(), ann = await home.chat(service);
  await service.storage.saveMessage({ id: "in_1", conversationId: ann.id, sourceId: "wa_1", senderName: "Ann", sentAt: new Date(1e12).toISOString() }, [{ id: "p1", kind: "text", textContent: "Hi" }]);
  home.wa.fail = NOT_CONNECTED;
  await service.sendMessage({ conversationId: ann.id, text: "Not sent yet" });
  await service.saveDraft(ann.id, "Half written");
  const left = async () => [(await service.getMessages(ann.id)).length ?? (await service.getMessages(ann.id)).messages.length, (await service.getUnsentMessages()).length, (await service.getDraft(ann.id))?.text ?? null];
  return { service, ann, left };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 80));

test("an account list that is empty or can't be read deletes nothing", () => withChat(async (home) => {
  const { left } = await withHistory(home);
  assert.deepEqual(await left(), [2, 1, "Half written"]);
  for (const accounts of [() => [], () => null, () => { throw new Error("unreadable"); }, () => [{ id: "mail_1", providerId: "google" }]]) {
    home.accounts = accounts;
    home.io.emit("user-accounts-changed", []); home.io.emit("online-accounts-changed", { action: "network_online" });
    await settled();
    assert.deepEqual(await left(), [2, 1, "Half written"]);
  }
}));

test("removing the account removes its chats, and only its own", () => withChat(async (home) => {
  const { service, left } = await withHistory(home);
  await service.storage.upsertSource({ id: "wa_2", accountId: "wa_2", providerType: "whatsapp", displayName: "Work" });
  home.io.emit("online-accounts-changed", { action: "removed", accountId: "wa_2" });
  await until(async () => !(await service.storage.getSources()).some((s) => s.id === "wa_2"), "the removed account's chats to go");
  assert.deepEqual(await left(), [2, 1, "Half written"]);
  home.io.emit("online-accounts-changed", { action: "removed", accountId: "wa_1" });
  await until(async () => (await service.storage.getSources()).every((s) => s.providerType === "local"), "the chats to go");
}));

test("a removal that failed, or was cut off, is finished at the next start, and only by its own note", () => withChat(async (home) => {
  const { service } = await withHistory(home);
  await service.storage.upsertSource({ id: "wa_2", accountId: "wa_2", providerType: "whatsapp", displayName: "Work" });
  const batch = service.storage.sqliteDb.batch.bind(service.storage.sqliteDb);
  service.storage.sqliteDb.batch = async (steps) => { if (steps.some((s) => s.sql?.includes("DELETE FROM chat_sources"))) return batch([...steps, { type: "run", sql: "INSERT INTO no_such_table VALUES (1)", params: [] }]); return batch(steps); };
  home.io.emit("online-accounts-changed", { action: "removed", accountId: "wa_1" });
  await settled();
  assert.deepEqual((await service.storage.getSources()).map((s) => s.id).sort(), ["source_local_default", "wa_1", "wa_2"]);
  assert.equal((await service.getUnsentMessages()).length, 1, "nothing is taken by halves");
  await home.crash(service);
  home.wa.fail = null; home.accounts = () => []; // also with a list that says nothing
  const start = home.start.bind(home), asked = home.wa.tried;
  let next;
  const first = UnifiedChatService.prototype._finishRemovals;
  let left = null;
  UnifiedChatService.prototype._finishRemovals = async function () { await first?.call(this); left = (await this.storage.getSources()).map((s) => s.id); };
  try { next = await start(); } finally { if (first) UnifiedChatService.prototype._finishRemovals = first; else delete UnifiedChatService.prototype._finishRemovals; }
  assert.deepEqual(left?.sort(), ["source_local_default", "wa_2"], "the account that is only missing from the list stays");
  assert.equal(home.wa.tried, asked, "nothing of a removed account is sent");
  assert.deepEqual(await next.removedAccounts.list(), []);
}));

test("an account that is linked again under its id keeps what it has", () => withChat(async (home) => {
  const { service, left } = await withHistory(home);
  await service.removedAccounts.add("wa_1");
  home.io.emit("online-accounts-changed", { action: "connected", accountId: "wa_1" });
  await until(async () => !(await service.removedAccounts.list()).length, "the note to go");
  await service._finishRemovals();
  assert.equal((await left())[2], "Half written");
}));

/** The real manager after a second pairing of the number of wa_1, with the real chat service; no bridge is ever started. */
function linkedAgain(home, service) {
  const accounts = new Map([["wa_1", { id: "wa_1", providerId: "whatsapp", username: "+1 202 555 0123" }]]), stopped = [];
  let manager;
  const users = { getAccount: (id) => accounts.get(id) || null, listAccounts: () => [...accounts.values()], addAccount: async (a) => { accounts.set(a.id, a); return a; }, setProviderIdentity: async (id, { username, displayName }) => { Object.assign(accounts.get(id), { username, displayName }); },
    removeAccount: async (id) => { await manager.removeAccount(id); accounts.delete(id); home.io.emit("online-accounts-changed", { action: "removed", accountId: id }); } };
  home.accounts = users.listAccounts;
  manager = new WhatsAppBridgeManager({ isTestEnvironment: true, getService: async (name) => ({ UserAccountService: users, UnifiedChatService: service })[name] || null, io: { emit() {} } });
  Object.assign(manager, { _pairingAccounts: new Set(["wa_9"]), _qrShown: new Set(["wa_9"]), unifiedChatService: service,
    _accountStateDirs: () => [], getSocketPath: () => "/nonexistent/none.sock", stopBridge: async (id) => { stopped.push(id); }, getChats: async () => [] });
  return { manager, accounts, stopped, connect: (id = "wa_9") => manager._handleBridgeConnected(id, { id: "12025550123:4@s.whatsapp.net", phone: "+12025550123", name: "Demo" }) };
}

test("the same number linked again keeps its chats, unsent messages and drafts", () => withChat(async (home) => {
  const { service, ann, left } = await withHistory(home), { storage } = service;
  await storage.upsertIdentity("wa_1", { id: "p_old", providerIdentityId: ANN, displayName: "Ann" });
  await storage.saveMessage({ id: "in_2", conversationId: ann.id, sourceId: "wa_1", providerMessageId: "M2", senderIdentityId: "p_old", sentAt: new Date(2e12).toISOString() }, [{ id: "p2", kind: "text", textContent: "Again" }]);
  // The new link has already brought the same chat, with one message that is here and one that is new.
  await storage.upsertSource({ id: "wa_9", accountId: "wa_9", providerType: "whatsapp", displayName: "WhatsApp" });
  await storage.upsertIdentity("wa_9", { id: "p_new", providerIdentityId: ANN, displayName: "Ann" });
  const twin = await storage.upsertConversation({ sourceId: "wa_9", providerConversationId: ANN, kind: "direct", title: "Ann" });
  for (const [id, text] of [["M2", "Again"], ["M3", "New"]]) await storage.saveMessage({ id: `new_${id}`, conversationId: twin.id, sourceId: "wa_9", providerMessageId: id, sentAt: new Date(3e12).toISOString() }, [{ id: `np_${id}`, kind: "text", textContent: text }]);
  const { accounts, stopped, connect } = linkedAgain(home, service);
  home.wa.fail = null; home.wa.manager._bridges.set("wa_9", home.wa.manager._bridges.get("wa_1"));
  await connect();
  await until(async () => !(await service.getUnsentMessages()).length, "the unsent message to go");
  await settled();
  assert.deepEqual([...accounts.keys()], ["wa_9"]);
  assert.ok(stopped.includes("wa_1"));
  assert.deepEqual((await storage.getSources()).map((s) => s.id).sort(), ["source_local_default", "wa_9"]);
  assert.deepEqual((await storage.getConversations({ sourceId: "wa_9" })).map((c) => c.id), [ann.id], "one chat, under the id open windows know");
  assert.deepEqual(await left(), [4, 0, "Half written"]);
  assert.deepEqual(home.wa.sent.map((m) => m.accountId), ["wa_9"], "sent once, by the new account");
  assert.equal((await storage.getMessage("in_2")).senderIdentityId, "p_new");
  assert.deepEqual(await storage.addressesOf("wa_9", ANN), [ANN]);
}));

test("when the chats can't go to the new account, the old one stays with them", () => withChat(async (home) => {
  const { service, left } = await withHistory(home), { accounts, connect } = linkedAgain(home, service);
  service.storage.moveSource = async () => { throw new Error("disk I/O error"); };
  await connect();
  assert.deepEqual([...accounts.keys()].sort(), ["wa_1", "wa_9"]);
  assert.deepEqual(await left(), [2, 1, "Half written"]);
}));

/** wa_9 was linked with another number before, and has chats of that one. */
async function anotherNumber(home) {
  const { service, ann } = await withHistory(home), { storage } = service, again = linkedAgain(home, service);
  again.accounts.set("wa_9", { id: "wa_9", providerId: "whatsapp", username: "+1 202 555 0177" });
  await storage.upsertSource({ id: "wa_9", accountId: "wa_9", providerType: "whatsapp", displayName: "WhatsApp" });
  const ben = await storage.upsertConversation({ sourceId: "wa_9", providerConversationId: BEN, kind: "direct", title: "Ben" });
  home.wa.manager._bridges.set("wa_9", home.wa.manager._bridges.get("wa_1"));
  await service.sendMessage({ conversationId: ben.id, text: "From the other number" });
  await service.saveDraft(ben.id, "Of the other number");
  home.wa.fail = null;
  // What goes out passes the real manager's check first.
  const send = home.wa.manager.sendMessage, { manager } = again;
  for (const id of ["wa_1", "wa_9"]) manager._bridges.set(id, { socketPath: "/", client: { call: async () => null, destroy() {} } });
  home.wa.manager.sendMessage = async (id, payload) => { await manager._send(id, "sendMessage", payload); return send(id, payload); };
  return { service, storage, ann, ben, ...again };
}

test("an account that had another number is cleared of that one first, and then gets the chats of the number it has now", () => withChat(async (home) => {
  const { service, storage, ann, ben, accounts, connect } = await anotherNumber(home);
  await connect();
  await until(async () => !(await service.getUnsentMessages()).length, "the unsent message to go");
  assert.deepEqual([...accounts.values()].map((a) => [a.id, a.username]), [["wa_9", "+12025550123"]]);
  assert.deepEqual((await storage.getConversations({ sourceId: "wa_9" })).map((c) => c.id), [ann.id]);
  assert.deepEqual([(await service.getDraft(ann.id))?.text, (await service.getDraft(ben.id))?.text], ["Half written", undefined]);
  assert.deepEqual(home.wa.sent.map((m) => [m.accountId, m.text]), [["wa_9", "Not sent yet"]]);
}));

test("when the other number's chats can't be cleared, nothing is moved and nothing is sent, until the next start finishes it", () => withChat(async (home) => {
  const { service, storage, ann, ben, accounts, manager, connect } = await anotherNumber(home), purge = storage.purgeSource;
  storage.purgeSource = async () => { throw new Error("disk I/O error"); };
  await connect();
  await service.outbox.flush({ now: true });
  await settled();
  assert.deepEqual([...accounts.values()].map((a) => [a.id, a.username]), [["wa_1", "+1 202 555 0123"], ["wa_9", "+1 202 555 0177"]]);
  assert.deepEqual([(await storage.getConversation(ann.id)).sourceId, (await storage.getConversation(ben.id)).sourceId], ["wa_1", "wa_9"]);
  assert.deepEqual(home.wa.sent.filter((m) => m.accountId === "wa_9"), []);
  await assert.rejects(manager.ensureBridge("wa_9"), /not connected/u, "it doesn't connect over and over");
  storage.purgeSource = purge;
  await service._finishRemovals(); // as at the next start
  assert.deepEqual([(await storage.getConversation(ann.id))?.id, (await storage.getConversation(ben.id)) || null], [ann.id, null]);
}));

test("someone first seen as two people is joined in one go", () => withChat(async (home) => {
  const { service } = await withHistory(home), { storage } = service, LID = "990000000000001@lid";
  await storage.upsertIdentity("wa_1", { id: "p_lid", providerIdentityId: LID });
  await storage.upsertIdentity("wa_1", { id: "p_number", providerIdentityId: ANN });
  await storage.upsertIdentity("wa_1", { providerIdentityId: LID, aliases: [ANN] });
  await storage.upsertSource({ id: "wa_9", accountId: "wa_9", providerType: "whatsapp", displayName: "WhatsApp" });
  await storage.upsertIdentity("wa_9", { id: "p_new", providerIdentityId: ANN });
  let rounds = 0;
  const durably = storage.sqliteDb.durably.bind(storage.sqliteDb);
  storage.sqliteDb.durably = (work) => { rounds += 1; return durably(work); };
  await storage.moveSource("wa_1", "wa_9");
  assert.equal(rounds, 1);
  assert.deepEqual((await storage.sqliteDb.all("SELECT id, source_id FROM chat_identities", [])).map((r) => [r.id, r.source_id]), [["p_new", "wa_9"]]);
  assert.deepEqual((await storage.addressesOf("wa_9", ANN)).sort(), [ANN, LID].sort());
}));

test("two accounts of one number that connect at the same moment end as one, with all chats, and it goes on taking messages", () => withChat(async (home) => {
  const { service, ann } = await withHistory(home), { storage } = service, { manager, accounts, connect } = linkedAgain(home, service);
  accounts.set("wa_9", { id: "wa_9", providerId: "whatsapp", username: "+1 202 555 0123" });
  manager._pairingAccounts.clear(); manager._qrShown.clear(); // both were linked in an earlier session
  await storage.upsertSource({ id: "wa_9", accountId: "wa_9", providerType: "whatsapp", displayName: "WhatsApp" });
  const ben = await storage.upsertConversation({ sourceId: "wa_9", providerConversationId: BEN, kind: "direct", title: "Ben" });
  await storage.saveMessage({ id: "ben_1", conversationId: ben.id, sourceId: "wa_9", sentAt: new Date(1e12).toISOString() }, [{ id: "pb", kind: "text", textContent: "Hi" }]);
  const ended = await Promise.race([Promise.all([connect("wa_1"), connect("wa_9")]).then(() => true), new Promise((resolve) => setTimeout(resolve, 3000, false))]);
  assert.equal(ended, true, "it ends");
  assert.equal(accounts.size, 1);
  const [left] = accounts.keys();
  assert.deepEqual((await storage.getConversations({ sourceId: left })).map((c) => c.id).sort(), [ann.id, ben.id].sort());
  assert.equal((await service.getDraft(ann.id))?.text, "Half written");
  await manager._enqueueForAccount(left, () => manager._handleIncomingMessage(left, { id: "late", conversationId: BEN, senderId: BEN, senderName: "Ben", text: "Later" }));
  assert.equal(JSON.stringify(await service.getMessages(ben.id)).includes("Later"), true);
}));

test("a late \"connected\" of an account that is being removed brings nothing back", () => withChat(async (home) => {
  const { service } = await withHistory(home);
  home.wa.manager.isLinked = async () => false;
  await service.forgetAccount("wa_1");
  await service.removedAccounts.add("wa_1");
  home.io.emit("whatsapp-connection-state", { accountId: "wa_1", status: "connected", user: { name: "Demo" } });
  await settled();
  assert.deepEqual([(await service.storage.getSources()).some((s) => s.id === "wa_1"), await service.removedAccounts.list()], [false, ["wa_1"]]);
}));
