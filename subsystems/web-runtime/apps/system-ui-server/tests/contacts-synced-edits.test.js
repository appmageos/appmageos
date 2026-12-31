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

test("a corrected number replaces the old one, and the contact stays one contact", async (t) => {
  const { service, names, sync, find } = await open(t);
  await sync({ ...ADA, phones: [ADA.phones[0]], emails: [] });
  const { id } = await find("Ada");
  const changed = await service.updateContact(id, { displayName: "Ada", phones: [{ value: "+44 20 7946 0555", label: "mobile" }], emails: [] });
  assert.equal(changed.id, id);
  assert.deepEqual(values(changed.phones), ["+44 20 7946 0555"]);
  await sync({ ...ADA, phones: [ADA.phones[0]], emails: [] });
  assert.deepEqual(await names(), ["Ada"], "no second contact with the old number");
  assert.deepEqual(values((await find("Ada")).phones), ["+44 20 7946 0555"]);
  // The old number now belongs to someone else: the two are not joined by it.
  await sync({ ...ADA, phones: [ADA.phones[0]], emails: [] }, { ...BOB, phones: [ADA.phones[0]] });
  assert.deepEqual(await names(), ["Ada", "Bob"]);
});

test("saving the form without a change copies nothing, and later changes in the account arrive", async (t) => {
  const { service, sync, find } = await open(t);
  await sync(ADA);
  const ada = await find("Ada");
  const saved = await service.updateContact(ada.id, { displayName: ada.displayName, phones: ada.phones.map(({ value, label }) => ({ value, label })),
    emails: ada.emails.map(({ value, label }) => ({ value, label })), organizations: ada.organizations.map(({ name, title }) => ({ name, title })), notes: values(ada.notes) });
  assert.deepEqual([values(saved.phones), values(saved.organizations), values(saved.notes)], [values(ada.phones), ["Engines"], ["Met in May"]], "nothing is doubled");
  await sync({ ...ADA, name: "Ada L", phones: [{ value: "+44 20 7946 0777", label: "mobile" }] });
  const later = await find("Ada L");
  assert.equal(later.id, ada.id);
  assert.deepEqual(values(later.phones), ["+44 20 7946 0777"]);
});

test("company and notes are replaced, not doubled; a value taken out can be put back", async (t) => {
  const { service, sync, find } = await open(t);
  await sync(ADA);
  const { id } = await find("Ada");
  await service.updateContact(id, { organizations: [{ name: "Engines", title: "Head" }], notes: ["Met in June"], phones: [ADA.phones[1]] });
  await sync(ADA);
  let ada = await find("Ada");
  assert.deepEqual(ada.organizations.map(({ name, title }) => [name, title]), [["Engines", "Head"]]);
  assert.deepEqual(values(ada.notes), ["Met in June"]);
  assert.deepEqual(values(ada.phones), ["+44 20 7946 0002"]);
  assert.deepEqual(values(ada.emails), ["ada@example.org"], "what was not sent is untouched");
  await service.updateContact(id, { phones: [...ADA.phones], notes: [] });
  ada = await find("Ada");
  assert.deepEqual(values(ada.phones), ["+44 20 7946 0001", "+44 20 7946 0002"]);
  assert.deepEqual(values(ada.notes), []);
  assert.equal(ada.customFields.length, 0);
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
