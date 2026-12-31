// Chat's live test talks to a stand-in at the WhatsApp bridge's place (scripts/test/messenger-server.mjs). It must know every
// call the real bridge knows, and Chat's own adapter must work with it over the same socket, without the real bridge starting.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import { ANNA, BERT, NOBODY, address, answers, startMessenger } from "../../../../../scripts/test/messenger-server.mjs";
import { until, withChat } from "./helpers/chat-service.js";

const ID = "wa_livetest";

test("the stand-in answers every call that the bridge answers", async () => {
  const bridge = await readFile(new URL("../../whatsapp-bridge/src/bridge-server.js", import.meta.url), "utf8");
  const switched = bridge.slice(bridge.indexOf("switch (method)"), bridge.indexOf("Unknown method"));
  const real = [...switched.matchAll(/case "(\w+)"/gu)].map(([, name]) => name).filter((name) => name !== "simulatePairing");
  assert.ok(real.length > 30);
  assert.deepEqual(real.filter((name) => !Object.hasOwn(answers({}, () => {}), name)), []);
});

test("Chat links with the stand-in, writes, makes a group and reads what comes, and never starts the real bridge", () => withChat(async (home) => {
  const runtime = path.join(home.dir, "run"), before = process.env.XDG_RUNTIME_DIR;
  await mkdir(runtime, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = runtime;
  const wa = await startMessenger({ uid: process.getuid(), accountId: ID, runtime });
  let manager;
  try {
    const accounts = new Map();
    const users = { getAccount: (id) => accounts.get(id) || null, listAccounts: () => [...accounts.values()], addAccount: async (account) => { accounts.set(account.id, account); }, setProviderIdentity: async () => {}, setConnection: async () => {}, removeAccount: async (id) => { accounts.delete(id); } };
    home.accounts = () => users.listAccounts();
    const chat = await home.start();
    const services = { UserAccountService: users, UnifiedChatService: chat };
    manager = new WhatsAppBridgeManager({ io: home.io, getService: async (name) => services[name] || null });
    manager.bridgeScript = path.join(home.dir, "no-such-bridge.js");
    home.wa.manager = manager;
    const real = chat.appServer.getService;
    chat.appServer.getService = async (name) => (name === "WhatsAppBridgeManager" ? manager : name === "UserAccountService" ? users : real(name));

    await manager.startPairing(ID);
    assert.equal(manager._bridges.get(ID).process, null, "no program was started");
    wa.link();
    await until(() => accounts.get(ID), "the account");
    await chat.storage.upsertSource({ id: ID, accountId: ID, providerType: "whatsapp", displayName: "WhatsApp" });
    await until(() => !manager._numberUnchecked.has(ID), "the number");

    const anna = await chat.createDirectConversation({ phone: ANNA.phone, sourceId: ID, title: "Anna" });
    assert.equal((await chat.createDirectConversation({ phone: NOBODY, sourceId: ID })).success, false);
    const sent = await chat.sendMessage({ conversationId: anna.id, text: "hello" });
    await until(async () => wa.asked("sendMessage").length === 1, "the message");
    assert.deepEqual([wa.asked("sendMessage")[0].conversationId, wa.asked("sendMessage")[0].text], [address(ANNA), "hello"]);
    assert.ok(!(await chat.getMessage(sent.id || sent.message?.id)).outbox);

    const group = await chat.createGroup({ title: "Walk", participants: [ANNA.phone], sourceId: ID });
    assert.equal((await chat.getGroupMembers({ conversationId: group.id })).members.length, 2);
    assert.equal((await chat.addGroupMembers({ conversationId: group.id, phones: [BERT.phone] })).success, true);
    assert.equal((await chat.removeGroupMember({ conversationId: group.id, memberId: address(BERT), name: BERT.phone })).success, true);
    assert.equal((await chat.leaveGroup({ conversationId: group.id })).success, true);
    assert.equal((await chat.getGroupMembers({ conversationId: group.id })).code, "NOT_IN_GROUP");

    const filePath = path.join(home.dir, "walk.txt");
    await writeFile(filePath, "ten o'clock");
    const id = wa.writes(ANNA, "see the file", { file: { kind: "document", filePath, mimeType: "text/plain", fileName: "walk.txt", size: 11 } });
    const got = await until(() => chat.storage.findMessageByProviderKey(id, ID), "the message with a file");
    await chat.requestMessageMedia({ messageId: got.id }).catch(() => chat.requestMessageMedia(got.id));
    await until(async () => (await chat.getMessage(got.id)).parts.some((part) => part.blobId), "the file");

    wa.fail("sendMessage", "Timed out");
    const doubt = await chat.sendMessage({ conversationId: anna.id, text: "did it go?" });
    await until(async () => (await chat.getUnsentMessages()).some((message) => message.outbox.status === "uncertain"), "the doubt");
    assert.equal((await chat.markMessageSent((await chat.getUnsentMessages())[0].id)).success, true, JSON.stringify(doubt).slice(0, 200));
  } finally {
    process.env.XDG_RUNTIME_DIR = before;
    if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
    if (manager) { manager._ending = true; for (const { client } of manager._bridges.values()) client.destroy(); }
    await wa.close();
  }
  await assert.rejects(stat(path.join(runtime, "appmage", "whatsapp", `${ID}.sock`)));
}));
