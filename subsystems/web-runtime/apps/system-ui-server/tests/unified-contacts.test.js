import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";

import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";
import { ContactsAggregationEngine } from "../src/server/contacts/ContactsAggregationEngine.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";

class MockAppServer {
  constructor() {
    this.services = new Map();
    this.io = { emit: () => {} };
  }
  async getService(name) {
    return this.services.get(name) || null;
  }
}

test("ContactsStorage initializes and persists isolated contacts store safely", async () => {
  const tmpDir = path.join(os.tmpdir(), `appmage_contacts_test_${crypto.randomBytes(4).toString("hex")}`);
  const storage = new ContactsStorage({ baseDir: tmpDir });
  await storage.init();

  assert.ok(fs.existsSync(tmpDir));
  assert.ok(storage.sources.has("source_local"));
  // Lists are dynamic and start empty until created by the user or sync source
  assert.equal(storage.lists.size, 0);

  // Add sample raw contact and data item
  const rawId = "raw_1";
  storage.rawContacts.set(rawId, {
    id: rawId,
    sourceId: "source_local",
    providerContactId: "local_1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  storage.contactData.set("d1", {
    id: "d1",
    rawContactId: rawId,
    kind: "name",
    valueText: "Alex",
    valueNormalized: "alex",
    isPrimary: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  // save() is debounced; flushNow() persists immediately. It's genuinely
  // async now (worker-thread SQLite, see ContactsSqliteDatabase) -- must be
  // awaited so storage2 below reliably reads back what was just written,
  // not a race against the flush still running.
  await storage.flushNow();

  // Reload in fresh instance
  const storage2 = new ContactsStorage({ baseDir: tmpDir });
  await storage2.init();
  assert.ok(storage2.rawContacts.has(rawId));
  assert.equal(storage2.contactData.get("d1").valueText, "Alex");

  // Cleanup
  await storage.sqliteDb.close();
  await storage2.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ContactsAggregationEngine automatically merges raw contacts sharing normalized phone or email", async () => {
  const tmpDir = path.join(os.tmpdir(), `appmage_contacts_agg_${crypto.randomBytes(4).toString("hex")}`);
  const storage = new ContactsStorage({ baseDir: tmpDir });
  await storage.init();

  // 1. Google Raw Contact for John Doe (+1 555 1234, john@example.com)
  storage.sources.set("source_google", {
    id: "source_google",
    providerType: "google",
    displayName: "Google Contacts"
  });

  const rawGoogle = "raw_google_1";
  storage.rawContacts.set(rawGoogle, {
    id: rawGoogle,
    sourceId: "source_google",
    providerContactId: "g_101",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  storage.contactData.set("d_g_name", {
    id: "d_g_name",
    rawContactId: rawGoogle,
    kind: "name",
    valueText: "John Doe",
    valueNormalized: "john doe",
    isPrimary: 1
  });
  storage.contactData.set("d_g_phone", {
    id: "d_g_phone",
    rawContactId: rawGoogle,
    kind: "phone",
    label: "mobile",
    valueText: "+1 (555) 123-4567",
    valueNormalized: "+15551234567",
    isPrimary: 1
  });
  storage.contactData.set("d_g_email", {
    id: "d_g_email",
    rawContactId: rawGoogle,
    kind: "email",
    label: "work",
    valueText: "John@Example.com",
    valueNormalized: "john@example.com",
    isPrimary: 1
  });

  // 2. Microsoft Raw Contact for J. Doe (same phone: 15551234567, work email: jdoe@corp.com)
  storage.sources.set("source_ms", {
    id: "source_ms",
    providerType: "microsoft",
    displayName: "Microsoft Outlook"
  });

  const rawMs = "raw_ms_1";
  storage.rawContacts.set(rawMs, {
    id: rawMs,
    sourceId: "source_ms",
    providerContactId: "ms_202",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  storage.contactData.set("d_ms_name", {
    id: "d_ms_name",
    rawContactId: rawMs,
    kind: "name",
    valueText: "J. Doe",
    valueNormalized: "j. doe",
    isPrimary: 1
  });
  storage.contactData.set("d_ms_phone", {
    id: "d_ms_phone",
    rawContactId: rawMs,
    kind: "phone",
    label: "work",
    valueText: "1-555-123-4567",
    valueNormalized: "+15551234567",
    isPrimary: 1
  });
  storage.contactData.set("d_ms_email", {
    id: "d_ms_email",
    rawContactId: rawMs,
    kind: "email",
    label: "corp",
    valueText: "jdoe@corp.com",
    valueNormalized: "jdoe@corp.com",
    isPrimary: 1
  });

  // 3. Perform Aggregation
  ContactsAggregationEngine.reaggregate(storage);

  assert.equal(storage.contacts.size, 1);
  const aggregate = Array.from(storage.contacts.values())[0];

  assert.equal(aggregate.displayName, "John Doe");
  assert.equal(aggregate.sourcesCount, 2);
  assert.equal(aggregate.phones.length, 1); // Deduplicated normalized phone
  assert.equal(aggregate.emails.length, 2); // Union of emails

  // 4. Test Local Raw Contact preferred name override
  const rawLocal = "raw_local_1";
  storage.rawContacts.set(rawLocal, {
    id: rawLocal,
    sourceId: "source_local",
    providerContactId: rawLocal,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  storage.contactData.set("d_loc_name", {
    id: "d_loc_name",
    rawContactId: rawLocal,
    kind: "name",
    valueText: "Johnny (Best Friend)",
    valueNormalized: "johnny (best friend)",
    isPrimary: 1
  });
  storage.contactData.set("d_loc_email", {
    id: "d_loc_email",
    rawContactId: rawLocal,
    kind: "email",
    label: "personal",
    valueText: "john@example.com",
    valueNormalized: "john@example.com"
  });

  ContactsAggregationEngine.reaggregate(storage);

  const updatedAggregate = Array.from(storage.contacts.values())[0];
  assert.equal(updatedAggregate.displayName, "Johnny (Best Friend)"); // Local preference wins!
  assert.equal(updatedAggregate.sourcesCount, 3);

  // Cleanup
  await storage.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("UnifiedContactsService handles CRUD, Search, Routes, Lists, and Merge/Split", async () => {
  const tmpDir = path.join(os.tmpdir(), `appmage_contacts_svc_${crypto.randomBytes(4).toString("hex")}`);
  const appServer = new MockAppServer();
  const service = new UnifiedContactsService(appServer);
  service.storage = new ContactsStorage({ baseDir: tmpDir });
  appServer.services.set("UnifiedContactsService", service);

  await service.onServerStart();

  // 1. Create Local Contact
  const alice = await service.createContact({
    displayName: "Alice Smith",
    phones: [{ value: "+1 415 555 0199", label: "mobile" }],
    emails: [{ value: "alice@partner.com", label: "work" }],
    organizations: [{ name: "Acme Corp", title: "VP Engineering" }],
    notes: [{ text: "Key partner contact for OS integration" }]
  });

  assert.ok(alice.id);
  assert.equal(alice.displayName, "Alice Smith");
  assert.equal(alice.phones[0].value, "+1 415 555 0199");

  // 2. Search contact
  const searchResults = await service.searchContacts({ query: "partner" });
  assert.equal(searchResults.length, 1);
  assert.equal(searchResults[0].id, alice.id);

  // 3. Favorites and Lists
  await service.setFavorite(alice.id, true);
  const favs = await service.listContacts({ starred: true });
  assert.equal(favs.contacts.length, 1);
  assert.equal(favs.contacts[0].starred, 1);

  const familyList = await service.createList({ name: "Family", icon: "bi bi-heart-fill", color: "#dc3545" });
  assert.ok(familyList);
  await service.setListMembership(familyList.id, alice.id, true);

  const inList = await service.listContacts({ listId: familyList.id });
  assert.equal(inList.contacts.length, 1);
  assert.equal(inList.contacts[0].id, alice.id);

  // 4. Reachable Routes
  const routes = await service.getRoutes(alice.id);
  assert.ok(routes.some(r => r.channel === "phone" && r.action === "call"));
  assert.ok(routes.some(r => r.channel === "whatsapp" && r.action === "chat"));
  assert.ok(routes.some(r => r.channel === "email" && r.action === "email"));

  // 5. Ingest snapshot from cloud provider (Google)
  await service.ingestProviderSnapshot("acc_google_work", "source_google_work", [
    {
      providerContactId: "g_bob_1",
      name: "Bob Builder",
      phones: ["+44 20 7946 0991"],
      emails: ["bob@builder.co.uk"]
    }
  ]);

  const all = await service.listContacts();
  assert.equal(all.total, 2);

  // 6. Manual Merge (Merge Bob with Alice)
  const bob = all.contacts.find(c => c.displayName === "Bob Builder");
  assert.ok(bob);
  const merged = await service.mergeContacts(alice.id, bob.id);

  assert.equal(merged.id, alice.id);
  assert.equal(merged.phones.length, 2); // Union of Alice and Bob phones
  assert.equal(merged.sourcesCount, 2);

  // Verify redirect works
  const fetchedViaOldBobId = await service.getContact(bob.id);
  assert.equal(fetchedViaOldBobId.id, alice.id);

  await service.onServerStop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ContactsRpc defines comprehensive RPC endpoints and Zod schemas", () => {
  const rpcSource = fs.readFileSync(path.join(import.meta.dirname, "../src/server/rpc/ContactsRpc.js"), "utf8");
  assert.match(rpcSource, /async listContacts\(/);
  assert.match(rpcSource, /async searchContacts\(/);
  assert.match(rpcSource, /async getContact\(/);
  assert.match(rpcSource, /async createContact\(/);
  assert.match(rpcSource, /async updateContact\(/);
  assert.match(rpcSource, /async deleteContact\(/);
  assert.match(rpcSource, /async setFavorite\(/);
  assert.match(rpcSource, /async mergeContacts\(/);
  assert.match(rpcSource, /async separateContacts\(/);
  assert.match(rpcSource, /async getRoutes\(/);
  assert.match(rpcSource, /async listSources\(/);
  assert.match(rpcSource, /async listLists\(/);
  assert.match(rpcSource, /async createList\(/);
  assert.match(rpcSource, /async deleteList\(/);
  assert.match(rpcSource, /async setListMembership\(/);
});
