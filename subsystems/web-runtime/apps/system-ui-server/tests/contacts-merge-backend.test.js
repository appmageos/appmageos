import { test, expect } from "bun:test";
import ContactsRpc from "../src/server/rpc/ContactsRpc.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import { ContactsAggregationEngine } from "../src/server/contacts/ContactsAggregationEngine.js";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";

function fixture() {
  const storage = {
    sources: new Map([["local", { providerType: "local", displayName: "Local" }]]),
    rawContacts: new Map(), contactData: new Map(), contacts: new Map(), members: new Map(),
    aggregationRules: new Map(), redirects: new Map(), listMembers: new Map([["fixture-list", new Set(["source"])]]),
    save() {}, async flushNow() {}
  };
  // Source insertion order deliberately precedes the explicitly chosen target.
  for (const id of ["source", "target", "second-source"]) {
    const rawId = `raw-${id}`;
    storage.rawContacts.set(rawId, { id: rawId, sourceId: "local" });
    storage.contactData.set(`name-${id}`, { rawContactId: rawId, kind: "name", valueText: id });
    storage.contactData.set(`phone-${id}`, { rawContactId: rawId, kind: "phone", valueText: `+1555${id.length}`, valueNormalized: id });
    storage.contacts.set(id, { id });
    storage.members.set(id, new Set([rawId]));
  }
  ContactsAggregationEngine.reaggregate(storage);
  const service = Object.create(UnifiedContactsService.prototype);
  service.storage = storage;
  service.getContact = async id => storage.contacts.get(service.getContactId(id)) || null;
  service.appServer = { io: { emit() {} } };
  return { service, storage };
}

test("merge RPC passes the target first for modern and legacy payloads", async () => {
  const rpc = Object.create(ContactsRpc.prototype);
  const calls = [];
  rpc.service = async () => ({ mergeContacts: async (...args) => { calls.push(args); return { id: args[0] }; } });
  await rpc.mergeContacts({ targetContactId: "target", sourceContactIds: ["source"] });
  await rpc.mergeContacts({ contactIdA: "target", contactIdB: "source" });
  expect(calls).toEqual([["target", ["source"]], ["target", ["source"]]]);
});

test("multi-source merge preserves explicit target identity, data, membership and redirects", async () => {
  const { service, storage } = fixture();
  const result = await service.mergeContacts("target", ["source", "second-source"]);
  expect(result.id).toBe("target");
  expect(result.phones.length).toBe(3);
  expect([...storage.members.get("target")].sort()).toEqual(["raw-second-source", "raw-source", "raw-target"]);
  expect(storage.contacts.size).toBe(1);
  expect(service.getContactId("source")).toBe("target");
  expect([...storage.listMembers.get("fixture-list")]).toEqual(["target"]);
});

test("missing source is rejected before any merge rules or redirects are mutated", async () => {
  const { service, storage } = fixture();
  await expect(service.mergeContacts("target", ["source", "missing"])).rejects.toThrow("source not found");
  expect(storage.contacts.size).toBe(3);
  expect(storage.aggregationRules.size).toBe(0);
  expect(storage.redirects.size).toBe(0);
});

test("persistence failure does not acknowledge a durable merge; redirect cycles fail boundedly", async () => {
  const { service, storage } = fixture();
  storage.flushNow = async () => { throw new Error("flush failed"); };
  await expect(service.mergeContacts("target", "source")).rejects.toThrow("flush failed");
  storage.redirects.set("a", "b"); storage.redirects.set("b", "a");
  expect(() => service.getContactId("a")).toThrow("redirect cycle");
});

test("sync aggregates actual per-source failures instead of returning unconditional success", async () => {
  const { service } = fixture();
  service.userAccountService = { listAccounts: async () => ["ok", "failed", "unsupported"].map(id => ({ id, health: "connected" })) };
  service.log = { warn() {} };
  service.syncSource = async id => {
    if (id === "failed") throw new Error("provider offline");
    return { success: id !== "unsupported" };
  };
  const result = await service.syncAllSources();
  expect(result.success).toBe(false);
  expect(result.results.map(item => item.success)).toEqual([true, false, false]);
});

test("real Contacts storage flush propagates worker transaction failure", async () => {
  const maps = Object.fromEntries(["sources", "rawContacts", "contactData", "contacts", "members", "aggregationRules", "redirects", "changes", "sourceState", "lists", "listMembers"].map(key => [key, new Map()]));
  const storage = { ...maps, log: { error() {} }, sqliteDb: { sqlite: true, get: async () => null, batch: async () => { throw new Error("SQLite transaction failed"); } } };
  await expect(ContactsStorage.prototype.flushToSqlite.call(storage)).rejects.toThrow("SQLite transaction failed");
});
