// A direct WhatsApp chat shows the name the person gave the contact here (live 2026-12-09: a contact renamed
// "Kiran" kept the WhatsApp name in Chat, through Chat restarts). Aggregated contacts carry displayName/isNamed,
// not `name`, so the linked name was never found; and a stored title only changed at that chat's next event.
import test from "node:test";
import assert from "node:assert/strict";
import UnifiedChatService, { contactDisplayName } from "../src/server/services/UnifiedChatService.js";

const PHONE_JID = "15550001111@s.whatsapp.net";

function harness({ contact, conversations }) {
  const service = Object.create(UnifiedChatService.prototype);
  const updates = [], emitted = [];
  service.log = { warn() {}, info() {} };
  service.storage = {
    getSources: async () => [{ id: "src_wa", accountId: "acc_wa", providerType: "whatsapp" }],
    getConversations: async ({ isArchived }) => (isArchived ? [] : conversations),
    updateConversation: async (id, changes) => { updates.push({ id, ...changes }); return { id, ...changes }; },
  };
  const contacts = {
    // The real aggregate's shape (ContactsAggregationEngine): displayName and isNamed, no `name`.
    searchContacts: async ({ query }) => (String(query).replace(/\D/g, "").endsWith("15550001111") ? [contact] : []),
    getContact: async (id) => (id === contact.id ? contact : null),
  };
  service.appServer = {
    getService: async (name) => (name === "UnifiedContactsService" ? contacts : null),
    io: { emit: (event, data) => emitted.push([event, data]) },
  };
  return { service, updates, emitted };
}

const kiran = { id: "contact_1", displayName: "Kiran", isNamed: true, phones: [{ value: "+1 555 000 1111", valueNormalized: "+15550001111" }] };

test("a contact's own name is its displayName, never a number standing in for one", () => {
  assert.equal(contactDisplayName(kiran), "Kiran");
  assert.equal(contactDisplayName({ displayName: "+15550001111", isNamed: false }), null);
  assert.equal(contactDisplayName(null), null);
});

test("the linked contact's name is found for a direct chat (by phone and by link)", async () => {
  const { service } = harness({ contact: kiran, conversations: [] });
  assert.deepEqual(await service._linkedContactName(null, "+15550001111"), { contactId: "contact_1", name: "Kiran" });
  assert.deepEqual(await service._linkedContactName("contact_1", null), { contactId: "contact_1", name: "Kiran" });
});

test("a contact named here retitles its direct chat at once, and links it", async () => {
  const conv = { id: "conv_1", kind: "direct", providerConversationId: PHONE_JID, title: "Some Person", contactId: null };
  const group = { id: "conv_2", kind: "group", providerConversationId: "123@g.us", title: "Team" };
  const { service, updates, emitted } = harness({ contact: kiran, conversations: [conv, group] });
  assert.deepEqual(await service.refreshContactTitles(), { updated: 1 });
  assert.deepEqual(updates, [{ id: "conv_1", title: "Kiran", contactId: "contact_1" }]);
  assert.equal(emitted[0][0], "chat-conversation-updated");
});

test("a later WhatsApp event keeps the contact's name over the WhatsApp ones", async () => {
  const { service } = harness({ contact: kiran, conversations: [] });
  const { name } = await service._linkedContactName(null, "+15550001111");
  assert.equal(service._resolveTitle("Kiran", { localContactName: name, waContactName: "Some Person", pushName: "Some Person", phone: "+15550001111", jid: PHONE_JID }), null);
  assert.equal(service._resolveTitle("Some Person", { localContactName: name, pushName: "Some Person", phone: "+15550001111", jid: PHONE_JID }), "Kiran");
});
