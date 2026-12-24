// Deleting and changing synced contacts (docs/usage.md of Contacts): an account sends every contact again
// with every sync, and is never written to.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";

const ADA = { providerContactId: "g1", name: "Ada", phones: [{ value: "+44 20 7946 0001", label: "mobile" }, { value: "+44 20 7946 0002", label: "work" }],
  emails: [{ value: "ada@example.org", label: "work" }], organizations: [{ name: "Engines", title: "Lead" }], notes: [{ text: "Met in May" }] };
const BOB = { providerContactId: "g2", name: "Bob", phones: ["+44 20 7946 0009"], emails: [] };

async function open(t, baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-synced-"))) {
  const service = new UnifiedContactsService({ io: { emit() {} }, getService: async () => null });
  service.storage = new ContactsStorage({ baseDir });
  await service.storage.init();
  t.after(async () => { await service.onServerStop().catch(() => {}); await service.storage.sqliteDb?.close?.(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  const names = async () => (await service.listContacts()).contacts.map(contact => contact.displayName).sort();
  const sync = (...people) => service.ingestProviderSnapshot("acc", "source_acc", people);
  const find = async (name) => service.getContact((await service.listContacts()).contacts.find(contact => contact.displayName === name).id);
  return { service, baseDir, names, sync, find };
}
const values = list => list.map(entry => entry.value ?? entry.text ?? entry.name);

test("a deleted synced contact stays deleted after the next sync and after a restart", async (t) => {
  const first = await open(t);
  await first.sync(ADA, BOB);
  await first.service.deleteContact((await first.find("Ada")).id);
  await first.sync(ADA, BOB);
  assert.deepEqual(await first.names(), ["Bob"]);
  await first.service.onServerStop();

  const second = await open(t, first.baseDir);
  await second.sync(ADA, BOB);
  assert.deepEqual(await second.names(), ["Bob"]);
  await second.service.batchDeleteContacts([(await second.find("Bob")).id]);
  await second.sync(ADA, BOB);
  assert.deepEqual(await second.names(), []);
  // Taking the account away forgets what was deleted.
  await second.service.removeSource("source_acc");
  await second.sync(ADA, BOB);
  assert.deepEqual(await second.names(), ["Ada", "Bob"]);
});

test("a deletion that could not be stored is reported, not claimed", async (t) => {
  const { service, sync, find } = await open(t);
  await sync(ADA);
  const { id } = await find("Ada");
  const batch = service.storage.sqliteDb.batch;
  service.storage.sqliteDb.batch = async () => { throw new Error("disk full"); };
  await assert.rejects(service.deleteContact(id), /disk full/u);
  service.storage.sqliteDb.batch = batch;
});

test("an account removed during its sync leaves nothing behind, and contacts are still stored", async (t) => {
  const first = await open(t);
  const people = Array.from({ length: 120 }, (_, index) => ({ providerContactId: `p${index}`, name: `Person ${index}` }));
  const syncing = first.sync(...people);
  while (!first.service.storage.rawContacts.size) await new Promise(setImmediate);
  await first.service.removeSource("source_acc");
  await syncing;
  assert.deepEqual(await first.names(), []);
  await first.service.createContact({ displayName: "Eve", name: "Eve" });
  await first.service.storage.flushNow();
  await first.service.onServerStop();
  const second = await open(t, first.baseDir);
  await second.sync();
  assert.deepEqual(await second.names(), ["Eve"]);
});

test("an account removed while its contacts are fetched does not come back", async (t) => {
  const { service, sync, names } = await open(t);
  await sync(ADA);
  const account = { id: "acc", providerId: "google", capabilities: { contacts: true }, label: "a", status: "connected" };
  service.userAccountService = { getAccount: () => account, getCredentials: async () => ({}), listAccounts: () => [account], storeCredentials: async () => {} };
  service.appServer.getService = async () => service.userAccountService;
  const provider = { fetchContacts: async () => { await service.removeSource("source_acc"); return { contacts: [ADA, BOB] }; } };
  t.mock.method(accountProviderRegistry, "getProvider", () => provider);
  await service.syncSource("acc", { force: true });
  assert.deepEqual(await names(), []);
  assert.equal(service.storage.sources.has("source_acc"), false);
});
