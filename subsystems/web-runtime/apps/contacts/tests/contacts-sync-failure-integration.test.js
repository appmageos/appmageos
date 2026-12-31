import { test, expect } from "bun:test";
import UnifiedContactsService from "../../system-ui-server/src/server/services/UnifiedContactsService.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { contactsComponent, destroyContactsComponent } from "./helpers/contacts-component-fixture.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";

// Synthetic providers only: no real account, credential or network is involved.
function fixture() {
  accountProviderRegistry._providers.set("synthetic-failing", { instance: { fetchContacts: async () => { throw new Error("401 invalid_grant"); } } });
  accountProviderRegistry._providers.set("synthetic-ok", { instance: { fetchContacts: async () => ({ contacts: [], nextSyncCursor: "cursor-2" }) } });
  accountProviderRegistry._providers.set("synthetic-unsupported", { instance: {} });
  const sources = new Map([["source_bad", { id: "source_bad" }], ["source_good", { id: "source_good" }], ["source_none", { id: "source_none" }]]);
  const service = Object.create(UnifiedContactsService.prototype);
  service.storage = { sources, rawContacts: new Map(), changes: new Map(), sourceState: new Map(), save() {} };
  service._activeSyncs = new Set();
  service.log = { info() {}, warn() {}, error() {} };
  service.ingestProviderSnapshot = async () => ({ sure: true });
  const accounts = [
    { id: "bad", providerId: "synthetic-failing", health: "connected" },
    { id: "good", providerId: "synthetic-ok", health: "connected" },
    { id: "none", providerId: "synthetic-unsupported", health: "connected" },
    { id: "offline", providerId: "synthetic-ok", health: "disconnected" }
  ];
  service.userAccountService = { listAccounts: async () => accounts, getAccount: id => accounts.find(account => account.id === id), getCredentials: async () => ({ token: "synthetic" }), storeCredentials: async () => {} };
  return { service, sources };
}

test("A failing provider is reported per source, others still sync, and the failing source records its error", async () => {
  const { service, sources } = fixture();
  const result = await service.syncAllSources();
  expect(result.success).toBe(false);
  expect(result.results.map(item => [item.sourceId, item.success])).toEqual([["source_bad", false], ["source_good", true], ["source_none", false]]);
  expect(result.results[0].error).toBe("401 invalid_grant");
  expect(result.results[2].error).toBe("Provider does not support Contacts fetch");
  expect("error" in result.results[1]).toBe(false);
  expect(sources.get("source_bad").syncStatus).toBe("error");
  expect(sources.get("source_bad").lastError).toBe("401 invalid_grant");
  expect(sources.get("source_good").syncStatus).toBe("healthy");
  expect(sources.get("source_good").stableSyncCursor).toBe("cursor-2");
  expect(result.results.some(item => item.sourceId === "source_offline")).toBe(false);
});

test("A sync that is asked for runs each time and sends what waits; WhatsApp and background syncs are left out for five minutes", async () => {
  const { service } = fixture(), read = [], sent = [];
  const { default: ContactsRpc } = await import("../../system-ui-server/src/server/rpc/ContactsRpc.js");
  accountProviderRegistry._providers.set("synthetic-ok", { instance: { fetchContacts: async (_creds, _cursor, _renew, _server, account) => { read.push(account.id); return { contacts: [], nextSyncCursor: "c" }; } } });
  const whatsapp = accountProviderRegistry._providers.get("whatsapp");
  accountProviderRegistry._providers.set("whatsapp", accountProviderRegistry._providers.get("synthetic-ok"));
  try {
    const accounts = [{ id: "good", providerId: "synthetic-ok", health: "connected" }, { id: "wa", providerId: "whatsapp", health: "connected" }];
    Object.assign(service.userAccountService, { listAccounts: async () => accounts, getAccount: id => accounts.find(account => account.id === id) });
    service.outbox.sendDue = async (id, now) => { sent.push([id, now]); };
    const rpc = Object.create(ContactsRpc.prototype); rpc.service = async () => service;
    await service.syncAllSources();
    await service.syncAllSources();
    expect(read).toEqual(["good", "wa"]);
    const asked = await rpc.syncNow();
    expect(asked.results.map(item => [item.sourceId, item.throttled])).toEqual([["source_good", false], ["source_wa", true]]);
    expect(await rpc.syncNow({ accountId: "good" })).toMatchObject({ success: true, count: 0 });
    expect(read).toEqual(["good", "wa", "good", "good"]);
    expect(sent).toEqual([["good", false], ["wa", false], ["good", true], ["good", true]]);
  } finally { if (whatsapp) accountProviderRegistry._providers.set("whatsapp", whatsapp); else accountProviderRegistry._providers.delete("whatsapp"); }
});

test("A background call within the throttle window is reported as throttled, not as a fresh sync", async () => {
  const { service } = fixture();
  await service.syncAllSources();
  const again = await service.syncAllSources();
  const good = again.results.find(item => item.sourceId === "source_good");
  expect(good).toEqual({ sourceId: "source_good", success: true, coalesced: false, throttled: true });
  const bad = again.results.find(item => item.sourceId === "source_bad");
  expect(bad.success).toBe(false);
});

test("A provider failure with a very long message is bounded in the aggregate", async () => {
  const { service } = fixture();
  accountProviderRegistry._providers.set("synthetic-failing", { instance: { fetchContacts: async () => { throw new Error("x".repeat(5000)); } } });
  const result = await service.syncAllSources();
  expect(result.results[0].error.length).toBe(200);
});

test("End to end: the real service result reaches the real window store and domain; the command fails and names the failing source, never an aggregate success", async () => {
  const { service } = fixture();
  const rpc = async method => {
    if (method === "ContactsRpc.syncNow") return service.syncAllSources();
    if (method === "ContactsRpc.listSources") return service.listSources();
    if (method === "ContactsRpc.listContacts") return { contacts: [], total: 0 };
    if (method === "ContactsRpc.listLists") return [];
    throw new Error(`unexpected RPC ${method}`);
  };
  const store = new ContactsStateStore({ rpc });
  const app = contactsComponent(store);
  const commands = app.commands;
  store.setExecutor((id, input) => commands.execute(id, input));
  await store.loadInitialData();
  let failure = null;
  try { await commands.execute("contacts.sync.now"); } catch (error) { failure = error; }
  expect(failure?.code).toBe("SYNC_FAILED");
  expect(failure.message).toContain("source_bad: 401 invalid_grant");
  expect(failure.message).toContain("source_none: Provider does not support Contacts fetch");
  expect(failure.message).not.toContain("source_good");
  expect(store.getState().isSyncing).toBe(false);
  expect(store.getState().lastSync.results.map(item => item.success)).toEqual([false, true, false]);
  destroyContactsComponent(app);
});
