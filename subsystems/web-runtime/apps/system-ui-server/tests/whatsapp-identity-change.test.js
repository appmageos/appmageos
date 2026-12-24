// Re-pairing an OS WhatsApp account to a different number kept every chat and WhatsApp contact of the number linked
// before (only the username changed), so the new number showed the old number's chats. The connected handler now
// removes them, before the new number's chats are taken in, and tells the person.
import test from "node:test";
import assert from "node:assert/strict";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";

function harness({ storedUsername, justLinked = false }) {
  const calls = [];
  const account = { id: "wa_test", providerId: "whatsapp", username: storedUsername, credentials: { accountId: "wa_test", paired: true } };
  const services = {
    UserAccountService: {
      getAccount: (id) => (id === account.id ? { ...account, credentials: undefined } : null), // a copy, as in the real service
      listAccounts: () => [{ ...account, credentials: undefined }],
      setProviderIdentity: async (_id, identity) => { Object.assign(account, identity); },
      removeAccount: async () => {},
      addAccount: async (a) => a,
      _saveAccounts: async () => {},
    },
    UnifiedChatService: {
      storage: {
        getSources: async () => [{ id: "wa_test", accountId: "wa_test", providerType: "whatsapp" }],
        purgeSource: async (id) => { calls.push(["purgeChat", id]); },
      },
      ensureExternalConversation: async (_, ch) => { calls.push(["ingest", ch.id]); },
    },
    UnifiedContactsService: { removeSource: async (id) => { calls.push(["purgeContacts", id]); } },
    OSNotificationService: { addNotification: async (n) => { calls.push(["notify", n.title]); } },
  };
  const manager = Object.create(WhatsAppBridgeManager.prototype);
  manager.log = { info() {}, warn() {}, error() {} };
  manager._locallyRemovedAccounts = new Set();
  manager._pairingAccounts = new Set();
  manager._qrShown = new Set(justLinked ? [account.id] : []);
  manager.appServer = { getService: async (n) => services[n] ?? null, io: { emit: () => {}, on: () => {} } };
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
});

test("the same number reconnecting removes nothing", async () => {
  const { manager, calls } = harness({ storedUsername: "+15550001111" });
  await manager._handleBridgeConnected("wa_test", { id: "15550001111:3@s.whatsapp.net", phone: "+15550001111", name: "Demo" });
  assert.deepEqual(calls.filter((c) => ["purgeChat", "purgeContacts", "notify"].includes(c[0])), []);
});
