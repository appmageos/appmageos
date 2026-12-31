// UnifiedContactsService with one Google account in memory. Nothing leaves the test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContactsStorage } from "../../src/server/contacts/ContactsStorage.js";
import { ContactsAggregationEngine } from "../../src/server/contacts/ContactsAggregationEngine.js";
import { accountProviderRegistry } from "../../src/server/accounts/AccountProviderRegistry.js";
import UnifiedContactsService from "../../src/server/services/UnifiedContactsService.js";
import { FakePeople } from "./fakePeople.js";

const google = accountProviderRegistry.getProvider("google");

export async function openContacts(t, { people = new FakePeople(), baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-google-")), token = "good" } = {}) {
  people.attach(google, t);
  const account = { id: "g", providerId: "google", label: "ada@example.org", health: "connected", services: {} };
  const accounts = { getAccount: (id) => (id === "g" ? account : null), listAccounts: () => [account], getCredentials: async () => ({ accessToken: token }), storeCredentials: async () => {} };
  const notices = [];
  const services = { UserAccountService: accounts, OSNotificationService: { addNotification: async (notice) => { notices.push(notice); } } };
  const service = new UnifiedContactsService({ io: { emit() {} }, getService: async (name) => services[name] || null });
  service.storage = new ContactsStorage({ baseDir });
  await service.storage.init();
  ContactsAggregationEngine.reaggregate(service.storage);   // as initialize() does
  t.after(async () => { await service.onServerStop().catch(() => {}); fs.rmSync(baseDir, { recursive: true, force: true }); });
  const all = async () => (await service.listContacts()).contacts;
  return {
    service, people, baseDir, account, notices, all,
    names: async () => (await all()).map((contact) => contact.displayName).sort(),
    find: async (name) => (await all()).find((contact) => contact.displayName === name),
    sync: async () => { const result = await service.syncSource("g", { force: true }); assert.equal(result.success, true, result.error); },
    send: () => service.outbox.flush({ now: true })
  };
}
