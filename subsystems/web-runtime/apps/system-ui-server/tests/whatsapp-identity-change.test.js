// Re-pairing an OS WhatsApp account to a different number kept every chat and WhatsApp contact of the number linked
// before (only the username changed), so the new number showed the old number's chats. The connected handler now
// removes them, before the new number's chats are taken in, and tells the person.
import test from "node:test";
import assert from "node:assert/strict";
import UserAccountService from "../src/server/services/UserAccountService.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";

function harness({ storedUsername, justLinked = false }) {
  const calls = [];
  const account = { id: "wa_test", providerId: "whatsapp", username: storedUsername, credentials: { accountId: "wa_test", paired: true } };
  const services = {
    UserAccountService: {
      // As the real service: a copy, without credentials.
      getAccount: (id) => (id === account.id ? { ...account, credentials: undefined } : null),
      listAccounts: () => [{ ...account, credentials: undefined }],
      setProviderIdentity: async (id, { username, displayName }) => { account.username = username || account.username; account.displayName = displayName || account.displayName; },
      removeAccount: async () => {},
      addAccount: async (a) => a,
      _saveAccounts: async () => {},
    },
    UnifiedChatService: {
      forgetAccount: async (id) => { calls.push(["purgeChat", id]); return 1; },
      removedAccounts: { list: async () => [] },
      ensureExternalConversation: async (_, ch) => { calls.push(["ingest", ch.id]); },
    },
    UnifiedContactsService: { removeSource: async (id) => { calls.push(["purgeContacts", id]); } },
    OSNotificationService: { addNotification: async (n) => { calls.push(["notify", n.title]); } },
  };
  const manager = new WhatsAppBridgeManager({ getService: async (n) => services[n] ?? null, io: { emit: () => {}, on: () => {} } });
  if (justLinked) manager._qrShown.add(account.id);
  manager.getChats = async () => { calls.push(["getChats"]); return [{ id: "15550002222@s.whatsapp.net" }]; };
  manager.unifiedChatService = services.UnifiedChatService;
  return { manager, calls, account };
}

test("linking a different number removes the previous number's chats and WhatsApp contacts first", async () => {
  const { manager, calls, account } = harness({ storedUsername: "+15550001111", justLinked: true });
  await manager._handleBridgeConnected("wa_test", { id: "15550002222:7@s.whatsapp.net", phone: "+15550002222", name: "Demo" });
  const order = calls.map((c) => c[0]);
  assert.ok(order.includes("purgeChat"), order.join(","));
  assert.ok(order.includes("purgeContacts"), order.join(","));
  assert.ok(order.includes("notify"), order.join(","));
  assert.ok(order.indexOf("purgeChat") < order.indexOf("getChats"), "purged before the new number's chats are taken in");
  assert.deepEqual(calls.find((c) => c[0] === "purgeContacts"), ["purgeContacts", "source_wa_test"]);
  assert.equal(account.username, "+15550002222");
  // The next connections of that number find its own chats. Found 2026-12-23: each one removed them again.
  calls.length = 0;
  await manager._handleBridgeConnected("wa_test", { id: "15550002222:7@s.whatsapp.net", phone: "+15550002222", name: "Demo" });
  assert.deepEqual(calls.filter((c) => ["purgeChat", "purgeContacts", "notify"].includes(c[0])), []);
});

test("a connection that names no number and no name leaves both as they are", async () => {
  const { manager, account } = harness({ storedUsername: "+15550001111" });
  account.displayName = "Demo";
  await manager._handleBridgeConnected("wa_test", { id: "connected_user", phone: "connected_user", name: "WhatsApp User" });
  assert.deepEqual([account.username, account.displayName], ["+15550001111", "Demo"]);
});

test("the accounts service keeps the number an account is linked with now", async () => {
  const accounts = Object.create(UserAccountService.prototype), kept = { id: "wa_test", providerId: "whatsapp", username: "+15550001111", displayName: "Demo" };
  let saved = 0;
  Object.assign(accounts, { _accounts: new Map([["wa_test", kept]]), _isVisibleToCurrentCaller: () => true, _saveAccounts: async () => { saved += 1; } });
  await accounts.setProviderIdentity("wa_test", { username: "+15550002222", displayName: "Demo" });
  assert.deepEqual([kept.username, saved], ["+15550002222", 1]);
  await assert.rejects(accounts.setProviderIdentity("wa_none", { username: "+15550002222" }), /not found/u);
});

test("the same number reconnecting removes nothing", async () => {
  const { manager, calls } = harness({ storedUsername: "+15550001111" });
  await manager._handleBridgeConnected("wa_test", { id: "15550001111:3@s.whatsapp.net", phone: "+15550001111", name: "Demo" });
  assert.deepEqual(calls.filter((c) => ["purgeChat", "purgeContacts", "notify"].includes(c[0])), []);
});
