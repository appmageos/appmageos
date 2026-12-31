// Spec: docs/usage.md, "Expected behaviour" / "Reading the address book" and "Errors from actions and dialogs".
import test from "node:test";
import assert from "node:assert/strict";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { OsContactsApp } from "../src/client/components/OsContactsApp.js";

const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name] ?? "");

test("failing source and list reads keep what the sidebar showed instead of emptying it", async () => {
  let fail = false;
  const store = new ContactsStateStore({ rpc: async method => {
    if (fail) throw new Error("service offline");
    if (method === "ContactsRpc.listSources") return [{ id: "source_local" }];
    if (method === "ContactsRpc.listLists") return [{ id: "list-1", name: "Family" }];
    return { contacts: [], total: 0 };
  } });
  await Promise.all([store.refreshSources(), store.refreshLists()]);
  fail = true;
  await Promise.all([store.refreshSources(), store.refreshLists()]);
  assert.deepEqual(store.state.sources.map(item => item.id), ["source_local"]);
  assert.deepEqual(store.state.lists.map(item => item.id), ["list-1"]);
});

test("a failed list load and a failed action produce a visible notice; a good load clears it", async () => {
  let fail = true;
  const store = new ContactsStateStore({ rpc: async () => { if (fail) throw new Error("service offline"); return { contacts: [], total: 0 }; } });
  await store.refreshContacts(true);
  assert.equal(OsContactsApp.noticeText(store.state, t, { freshError: false }), "Contacts could not be loaded. Try again in a moment.");
  fail = false;
  await store.refreshContacts(true);
  assert.equal(OsContactsApp.noticeText(store.state, t, { freshError: false }), "");
  store.setExecutor(async () => { throw new Error("merge refused"); });
  await store.run("contacts.contact.merge", {});
  assert.ok(Number.isFinite(store.state.errorAt), "the failure is time-stamped so the window shows it once");
  assert.equal(OsContactsApp.noticeText(store.state, t, { freshError: true }), "That didn't work. Try again in a moment.");
});
