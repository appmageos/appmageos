import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { OsContactsApp } from "../src/client/components/OsContactsApp.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { ContactsListPane } from "../src/client/components/ContactsListPane.js";
import { contactsComponent, destroyContactsComponent } from "./helpers/contacts-component-fixture.js";
import { esc, reachUrl, safeImageSrc } from "../src/client/escape.js";

const SECRET_NOTE = "SECRET-NOTE-TEXT";
const dir = new URL("../src/client/components/", import.meta.url);
const read = name => fs.readFileSync(fileURLToPath(new URL(name, dir)), "utf8");

// ---- an in-memory ContactsRpc faithful to the contracts the domain depends on ---------------------------------------------------
function backend({ failList = false, sync = { success: true }, remoteError = null } = {}) {
  const contacts = new Map();
  const lists = new Map();
  const members = new Map();
  const calls = [];
  let counter = 0;
  const digitsOf = value => String(value).replace(/[^0-9]/g, "");
  const record = contact => ({ ...contact });
  const rpc = async (method, params = {}) => {
    calls.push([method, params]);
    switch (method) {
      case "ContactsRpc.listContacts": {
        if (failList) throw new Error("service offline");
        let rows = [...contacts.values()];
        if (params.search) rows = rows.filter(c => JSON.stringify(c).toLowerCase().includes(params.search.toLowerCase()));
        if (params.starred) rows = rows.filter(c => c.starred);
        if (params.hasPhone) rows = rows.filter(c => c.phones.length);
        if (params.hasEmail) rows = rows.filter(c => c.emails.length);
        if (params.listId) rows = rows.filter(c => members.get(params.listId)?.has(c.id));
        if (params.countOnly) return { total: rows.length };
        return { contacts: rows.map(record), total: rows.length };
      }
      case "ContactsRpc.getContact": { const c = contacts.get(params.contactId); return c ? record(c) : null; }
      case "ContactsRpc.createContact": { const id = `c${++counter}`; const c = { id, displayName: params.displayName, starred: false, phones: params.phones || [], emails: params.emails || [], organizations: params.organizations || [], notes: (params.notes || []).map(text => ({ text })) }; contacts.set(id, c); return record(c); }
      case "ContactsRpc.updateContact": { const c = contacts.get(params.contactId); if (!c) throw new Error("not found"); for (const key of ["displayName", "phones", "emails", "organizations"]) if (params[key] !== undefined) c[key] = params[key]; if (params.notes !== undefined) c.notes = params.notes.map(text => ({ text })); return record(c); }
      case "ContactsRpc.deleteContact": contacts.delete(params.id || params.contactId); return { success: true };
      case "ContactsRpc.batchDeleteContacts": for (const id of params.contactIds) contacts.delete(id); return { success: true };
      case "ContactsRpc.setFavorite": { const c = contacts.get(params.contactId); c.starred = params.starred; return record(c); }
      case "ContactsRpc.mergeContacts": { const target = contacts.get(params.targetContactId); for (const id of params.sourceContactIds) { const source = contacts.get(id); target.phones.push(...source.phones); contacts.delete(id); } return record(target); }
      case "ContactsRpc.createList": { const id = `l${++counter}`; lists.set(id, { id, name: params.name }); members.set(id, new Set()); return { id, name: params.name }; }
      case "ContactsRpc.deleteList": lists.delete(params.listId); return { success: true };
      case "ContactsRpc.listLists": return [...lists.values()];
      case "ContactsRpc.batchSetListMembership": for (const id of params.contactIds) params.isMember ? members.get(params.listId).add(id) : members.get(params.listId).delete(id); return { success: true };
      case "ContactsRpc.listSources": return [{ id: "source_local", providerType: "local", displayName: "Local", syncEnabled: true }, { id: "source_remote", providerType: "google", displayName: "Remote", syncEnabled: true, ...(remoteError ? { syncStatus: "error", lastError: remoteError } : {}) }];
      case "ContactsRpc.syncNow": if (sync instanceof Error) throw sync; return sync;
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  return { rpc, contacts, lists, members, calls, digitsOf };
}

async function build(options = {}) {
  const fake = backend(options);
  const store = new ContactsStateStore({ rpc: fake.rpc });
  let live = true;
  const app = contactsComponent(store, () => live);
  const domain = app.model;
  const commands = app.commands;
  store.setExecutor((id, input) => commands.execute(id, input));
  await store.loadInitialData();
  const seed = async (displayName, extra = {}) => (await commands.execute("contacts.contact.create", { displayName, ...extra })).result.contactId;
  return { fake, store, domain, commands, app, seed, kill: () => { live = false; } };
}
const state = fixture => fixture.commands.read("contacts.state", {}).value;
const code = expected => error => error.code === expected;
const anyCode = (...expected) => error => expected.includes(error.code);

test("contract describes strict bounded commands and states; account management is no command, and reaching a person calls and sends nothing", async () => {
  const { commands } = await build();
  const description = commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["contacts.change.decide", "contacts.contact.copy", "contacts.contact.create", "contacts.contact.delete", "contacts.contact.merge", "contacts.contact.reach", "contacts.contact.read", "contacts.contact.split", "contacts.contact.update", "contacts.duplicates.dismiss", "contacts.duplicates.open", "contacts.duplicates.read",
    "contacts.editor.open", "contacts.favorite.set", "contacts.file.export", "contacts.file.import", "contacts.file.open", "contacts.filter.set", "contacts.list.create", "contacts.list.delete", "contacts.list.membership.set", "contacts.search.set", "contacts.select", "contacts.selection.set", "contacts.source.decide", "contacts.sync.now", "contacts.website.open"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["contacts.list", "contacts.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
  assert.ok(!description.commands.some(item => /account/u.test(item.id)));
  assert.match(description.commands.find(item => item.id === "contacts.contact.reach").description, /Nothing is called or sent/u);
  assert.match(description.commands.find(item => item.id === "contacts.contact.delete").description, /DESTRUCTIVE/u);
});

test("state is bounded and private by default; list pages and detail reads are explicit", async () => {
  const fixture = await build();
  await fixture.seed("Ada Lovelace", { phones: [{ value: "+44 20 7946 0000" }], emails: [{ value: "ada@example.org" }], notes: SECRET_NOTE });
  await fixture.store.refreshContacts(false);
  // numbers are blanked first: a phone is a string, and a timestamp such as refresh.at can contain its digits (1797946910884)
  const textOnly = value => JSON.stringify(value, (key, item) => typeof item === "number" ? 0 : item);
  const json = textOnly(fixture.commands.read("contacts.state", {}));
  assert.ok(!json.includes("Ada") && !json.includes("7946") && !json.includes(SECRET_NOTE) && !json.includes("ada@"), "state carries no contact content");
  const list = fixture.commands.read("contacts.list", {}).value;
  assert.deepEqual([list.total, list.rows[0].displayName, list.rows[0].hasPhone, list.rows[0].hasEmail], [1, "Ada Lovelace", true, true]);
  assert.ok(!textOnly(list).includes(SECRET_NOTE) && !textOnly(list).includes("7946"), "list rows are minimal");
  assert.throws(() => fixture.commands.read("contacts.list", { limit: 51 }), code("INVALID_COMMAND_INPUT"));
  const detail = (await fixture.commands.execute("contacts.contact.read", { contactId: list.rows[0].id })).result;
  assert.equal(detail.notes, SECRET_NOTE);
  assert.equal(detail.phones[0].value, "+44 20 7946 0000");
  assert.equal(state(fixture).sources.length, 2);
});

test("create, update and read verify through the owning RPC with stable ids, and reject malformed fields before any call", async () => {
  const fixture = await build();
  const created = await fixture.commands.execute("contacts.contact.create", { displayName: "  Grace Hopper ", phones: [{ value: "+1 (202) 555-0100", label: "work" }], emails: [{ value: "Grace@Navy.example" }], organization: { name: "Navy", title: "Admiral" }, notes: "COBOL" });
  assert.equal(created.verification.passed, true);
  const id = created.result.contactId;
  assert.equal(fixture.fake.contacts.get(id).displayName, "Grace Hopper");
  const updated = await fixture.commands.execute("contacts.contact.update", { contactId: id, displayName: "Grace B. Hopper", phones: [{ value: "202-555-0199" }] });
  assert.equal(updated.verification.passed, true);
  assert.equal(updated.result.contactId, id, "identity is stable across update");
  assert.equal(fixture.fake.contacts.get(id).emails[0].value, "Grace@Navy.example", "fields not given are untouched");
  const calls = fixture.fake.calls.length;
  for (const [bad, id2] of [[{ displayName: "" }, "create"], [{ displayName: "x\u0000y" }, "create"], [{ displayName: "ok", emails: [{ value: "no-at-sign" }] }, "create"], [{ displayName: "ok", phones: [{ value: "12" }] }, "create"], [{ displayName: "ok", extra: 1 }, "create"]])
    await assert.rejects(fixture.commands.execute("contacts.contact.create", bad), anyCode("INVALID_COMMAND_INPUT"), JSON.stringify(bad).slice(0, 30) + id2);
  await assert.rejects(fixture.commands.execute("contacts.contact.update", { contactId: id }), code("INVALID_COMMAND_INPUT"), "an update that changes nothing is refused");
  await assert.rejects(fixture.commands.execute("contacts.contact.update", { contactId: "ghost", displayName: "x" }), code("TARGET_NOT_FOUND"));
  assert.equal(fixture.fake.calls.slice(calls).filter(([method]) => /create|update/u.test(method)).length, 0, "rejected inputs never reached a mutating RPC");
  await assert.rejects(fixture.commands.execute("contacts.contact.read", { contactId: "ghost" }), code("TARGET_NOT_FOUND"));
});

test("a mutation the service silently dropped fails verification instead of being acknowledged", async () => {
  const fixture = await build();
  const id = await fixture.seed("Alan Turing", { phones: [{ value: "+44 1234 567890" }] });
  const original = fixture.fake.rpc;
  fixture.store.appClient.rpc = async (method, params) => (method === "ContactsRpc.updateContact" ? { id: params.contactId } : original(method, params));
  await assert.rejects(fixture.commands.execute("contacts.contact.update", { contactId: id, displayName: "Alan M. Turing" }), code("VERIFICATION_FAILED"));
});

test("favorite, search and filter are verified against independent RPC counts", async () => {
  const fixture = await build();
  const a = await fixture.seed("Ann Alpha", { phones: [{ value: "+1 555 0100" }] });
  await fixture.seed("Bob Beta", { emails: [{ value: "bob@example.org" }] });
  assert.equal((await fixture.commands.execute("contacts.favorite.set", { contactId: a, starred: true })).verification.passed, true);
  const searched = await fixture.commands.execute("contacts.search.set", { query: "alpha" });
  assert.deepEqual([searched.result.listed, searched.verification.passed], [1, true]);
  await assert.rejects(fixture.commands.execute("contacts.search.set", { query: "a\u0007" }), code("INVALID_COMMAND_INPUT"));
  await fixture.commands.execute("contacts.search.set", { query: "" });
  const starred = await fixture.commands.execute("contacts.filter.set", { starred: true });
  assert.deepEqual([starred.result.listed, starred.verification.passed], [1, true]);
  await fixture.commands.execute("contacts.filter.set", { starred: false, hasEmail: true });
  assert.equal(state(fixture).counts.listed, 1);
  await assert.rejects(fixture.commands.execute("contacts.filter.set", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("contacts.filter.set", { sourceId: "source_ghost" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(fixture.commands.execute("contacts.filter.set", { listId: "list_ghost" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(fixture.commands.execute("contacts.favorite.set", { contactId: "ghost", starred: true }), code("TARGET_NOT_FOUND"));
});

test("the numbers beside All Contacts and Favorites follow every change, down to none", async () => {
  const fixture = await build(), counts = () => { const { all, starred } = state(fixture).counts; return [all, starred]; };
  const ada = await fixture.seed("Ada");
  await fixture.seed("Bob");
  assert.deepEqual(counts(), [2, 0]);
  await fixture.commands.execute("contacts.favorite.set", { contactId: ada, starred: true });
  assert.deepEqual(counts(), [2, 1]);
  await fixture.commands.execute("contacts.filter.set", { starred: true });
  await fixture.commands.execute("contacts.contact.delete", { contactIds: [ada] });
  await fixture.store.refreshContacts(false);
  assert.deepEqual(counts(), [1, 0], "while a filter is on too");
});

test("a failing list RPC is reported, not shown as an empty address book", async () => {
  const fixture = await build({ failList: true });
  assert.equal(state(fixture).refresh.ok, false);
  assert.match(state(fixture).refresh.error, /offline/u);
  await assert.rejects(fixture.commands.execute("contacts.search.set", { query: "x" }), code("CONTROL_NOT_ACTIONABLE"));
});

test("select and multi-select use exact visible ids, allVisible, and reject unknown ids", async () => {
  const fixture = await build();
  const ids = [await fixture.seed("One"), await fixture.seed("Two"), await fixture.seed("Three")];
  await fixture.store.refreshContacts(false);
  assert.equal((await fixture.commands.execute("contacts.select", { contactId: ids[1] })).verification.passed, true);
  assert.equal(state(fixture).selection.contactId, ids[1]);
  await assert.rejects(fixture.commands.execute("contacts.select", { contactId: "ghost" }), code("TARGET_NOT_FOUND"));
  assert.equal((await fixture.commands.execute("contacts.selection.set", { multiSelect: true, contactIds: [ids[0], ids[2]] })).verification.passed, true);
  assert.equal(state(fixture).selection.selectedCount, 2);
  assert.equal((await fixture.commands.execute("contacts.selection.set", { allVisible: true })).result.selectedCount, 3);
  assert.equal((await fixture.commands.execute("contacts.selection.set", { multiSelect: false, allVisible: false })).result.selectedCount, 0);
  await assert.rejects(fixture.commands.execute("contacts.selection.set", { contactIds: ["ghost"] }), code("TARGET_NOT_FOUND"));
  await assert.rejects(fixture.commands.execute("contacts.selection.set", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("contacts.selection.set", { contactIds: [ids[0]], allVisible: true }), code("INVALID_COMMAND_INPUT"));
});

test("people are selected over several searches; the questions name them all, and one can be taken out of a long selection", async () => {
  const fixture = await build();
  const ada = await fixture.seed("Ada"), bob = await fixture.seed("Bob"), run = (id, input) => fixture.commands.execute(id, input);
  await run("contacts.search.set", { query: "Ada" });
  await run("contacts.selection.set", { contactIds: [ada], change: "add" });
  await run("contacts.search.set", { query: "Bob" });
  assert.deepEqual((await run("contacts.selection.set", { contactIds: [bob], change: "add" })).result, { selectedCount: 2, multiSelect: true });
  assert.deepEqual(fixture.store.contactsOf([ada, bob]).map(contact => contact.displayName), ["Ada", "Bob"]);
  assert.equal((await run("contacts.selection.set", { contactIds: [ada], change: "remove" })).verification.passed, true);
  assert.deepEqual([...fixture.store.state.selectedContactIds], [bob]);
  await run("contacts.search.set", { query: "" });
  for (let at = 0; at < 230; at += 1) fixture.fake.contacts.set(`x${at}`, { id: `x${at}`, displayName: `X ${at}`, phones: [], emails: [] });
  await fixture.store.refreshContacts(false);
  await run("contacts.selection.set", { allVisible: true });
  assert.equal((await run("contacts.selection.set", { contactIds: ["x7"], change: "remove" })).result.selectedCount, 231);
  fixture.fake.contacts.delete("x8");
  await fixture.store.refreshContacts(false);
  assert.equal(state(fixture).selection.selectedCount, 230, "who was deleted elsewhere isn't selected any more");
});

test("delete, merge and list membership are confirmed by the service, with exact ids and bounds", async () => {
  const fixture = await build();
  const a = await fixture.seed("Keep Me", { phones: [{ value: "+1 555 0111" }] });
  const b = await fixture.seed("Merge Me", { phones: [{ value: "+1 555 0222" }] });
  const c = await fixture.seed("Delete Me");
  await fixture.store.refreshContacts(false);
  const merged = await fixture.commands.execute("contacts.contact.merge", { targetContactId: a, sourceContactIds: [b] });
  assert.equal(merged.verification.passed, true);
  assert.equal(fixture.fake.contacts.has(b), false);
  await assert.rejects(fixture.commands.execute("contacts.contact.merge", { targetContactId: a, sourceContactIds: [a] }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("contacts.contact.merge", { targetContactId: a, sourceContactIds: ["ghost"] }), code("TARGET_NOT_FOUND"));
  const list = (await fixture.commands.execute("contacts.list.create", { name: "Fixture VIP", color: "#6366f1", icon: "bi bi-star-fill" })).result.listId;
  assert.equal((await fixture.commands.execute("contacts.list.membership.set", { listId: list, contactIds: [a, c], isMember: true })).verification.passed, true);
  assert.equal(fixture.fake.members.get(list).size, 2);
  assert.equal((await fixture.commands.execute("contacts.list.membership.set", { listId: list, contactIds: [c], isMember: false })).verification.passed, true);
  for (const bad of [{ name: "" }, { name: "x".repeat(65) }, { name: "ok", color: "red" }, { name: "ok", icon: "<script>" }]) await assert.rejects(fixture.commands.execute("contacts.list.create", bad), anyCode("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("contacts.list.membership.set", { listId: "ghost", contactIds: [a], isMember: true }), code("TARGET_NOT_FOUND"));
  assert.equal((await fixture.commands.execute("contacts.list.delete", { listId: list })).verification.passed, true);
  const deleted = await fixture.commands.execute("contacts.contact.delete", { contactIds: [c] });
  assert.equal(deleted.verification.passed, true);
  assert.equal(fixture.fake.contacts.has(c), false);
  await assert.rejects(fixture.commands.execute("contacts.contact.delete", { contactIds: ["ghost"] }), code("TARGET_NOT_FOUND"));
  await assert.rejects(fixture.commands.execute("contacts.contact.delete", { contactIds: Array.from({ length: 51 }, (_, i) => `c${i}`) }), code("INVALID_COMMAND_INPUT"));
  assert.ok(fixture.fake.contacts.has(a), "unrelated records were not touched");
});

test("reaching a person opens what the buttons open, with a number the contact has, and calls or sends nothing", async () => {
  const fixture = await build(), opened = [], run = (id, input) => fixture.commands.execute(id, input);
  const inner = fixture.store.rpc.bind(fixture.store);
  fixture.store.rpc = async (method, params) => { if (method !== "DesktopAppRegistryRpc.openUrl") return inner(method, params); opened.push(params.url); return {}; };
  const ada = await fixture.seed("Ada", { phones: [{ value: "+1 555 0100" }, { value: "+1 555 0101" }], emails: [{ value: "ada+tag@example.invalid" }] }), bob = await fixture.seed("Bob");
  fixture.fake.contacts.get(ada).websites = [{ value: "ada.example.invalid" }];
  assert.deepEqual((await run("contacts.contact.reach", { contactId: ada, way: "call" })).result, { contactId: ada, value: "+1 555 0100", opened: true, way: "call", calledOrSent: false });
  await run("contacts.contact.reach", { contactId: ada, way: "whatsapp", value: "+1 555 0101" });
  await run("contacts.contact.reach", { contactId: ada, way: "email" });
  await run("contacts.website.open", { contactId: ada, address: "ada.example.invalid" });
  const all = ["tel:+15550100", "https://wa.me/15550101", "mailto:ada%2Btag%40example.invalid", "https://ada.example.invalid"];
  assert.deepEqual(opened, all);
  await assert.rejects(run("contacts.contact.reach", { contactId: ada, way: "call", value: "+1 555 0199" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run("contacts.website.open", { contactId: ada, address: "other.example.invalid" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run("contacts.contact.reach", { contactId: bob, way: "email" }), code("TARGET_NOT_FOUND"));
  assert.deepEqual(opened, all, "nothing else was opened");
});

test("a contact is copied as Copy Info copies it, or one value of it; the clipboard's refusal is no success", async t => {
  const fixture = await build(), original = Object.getOwnPropertyDescriptor(globalThis, "navigator"), copied = [];
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async value => { copied.push(value); } } } });
  const contactId = await fixture.seed("Ada & Co", { phones: [{ value: "+1 555 0100", label: "home" }] });
  const { result } = await fixture.commands.execute("contacts.contact.copy", { contactId });
  await fixture.commands.execute("contacts.contact.copy", { contactId, value: "+1 555 0100" });
  assert.deepEqual([copied, result], [["Ada & Co\nhome: +1 555 0100", "+1 555 0100"], { contactId, copied: true }]);
  await assert.rejects(fixture.commands.execute("contacts.contact.copy", { contactId, value: "something else" }), code("TARGET_NOT_FOUND"));
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  await assert.rejects(fixture.commands.execute("contacts.contact.copy", { contactId }), code("CLIPBOARD_FAILED"));
});

test("reading a joined contact names its entries, so that one can be taken out", async () => {
  const fixture = await build(), contactId = await fixture.seed("Ada");
  Object.assign(fixture.fake.contacts.get(contactId), { lists: [{ id: "l1", name: "Family" }], sources: [{ rawContactId: "r1", sourceName: "ada@example.org", name: "Ada", takesChanges: true }, { rawContactId: "r2", sourceName: "Local", name: "Bob" }] });
  const { entries, lists } = (await fixture.commands.execute("contacts.contact.read", { contactId })).result;
  assert.deepEqual(entries, [{ rawContactId: "r1", account: "ada@example.org", name: "Ada", takesChanges: true }, { rawContactId: "r2", account: "Local", name: "Bob", takesChanges: false }]);
  assert.deepEqual(lists, [{ id: "l1", name: "Family" }]);
});

test("a delete the service did not perform fails verification", async () => {
  const fixture = await build();
  const id = await fixture.seed("Sticky");
  await fixture.store.refreshContacts(false);
  const original = fixture.fake.rpc;
  fixture.store.appClient.rpc = async (method, params) => (method === "ContactsRpc.batchDeleteContacts" ? { success: true } : original(method, params));
  await assert.rejects(fixture.commands.execute("contacts.contact.delete", { contactIds: [id] }), code("VERIFICATION_FAILED"));
});

test("sync reports local readback and never claims remote freshness", async () => {
  const fixture = await build();
  const outcome = await fixture.commands.execute("contacts.sync.now");
  assert.equal(outcome.verification.passed, true);
  assert.equal(outcome.result.remoteFreshnessProven, false);
  assert.deepEqual(outcome.result.sources.map(s => s.id), ["source_local", "source_remote"]);
  assert.equal(state(fixture).syncing, false);
});

test("a replaced window or unloaded store fails structurally and subscriptions are disposed", async () => {
  const fixture = await build();
  const base = fixture.commands.sequence;
  await fixture.commands.execute("contacts.selection.set", { multiSelect: true });
  assert.ok(fixture.commands.sequence > base, "state subscribers are notified");
  fixture.kill();
  await assert.rejects(fixture.commands.execute("contacts.search.set", { query: "x" }), anyCode("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  assert.equal(state(fixture).ready, false);
  const unloaded = await build();
  unloaded.store.setState({ loaded: false });
  await assert.rejects(unloaded.commands.execute("contacts.search.set", { query: "x" }), anyCode("TARGET_NOT_READY", "CONTROL_NOT_ACTIONABLE"));
  for (let i = 0; i < 50; i++) {
    const store = new ContactsStateStore({ rpc: unloaded.fake.rpc });
    destroyContactsComponent(contactsComponent(store));
    assert.equal(store.subscribers.size, 0);
  }
  destroyContactsComponent(unloaded.app);
  assert.equal(unloaded.store.subscribers.size, 0);
  assert.throws(() => unloaded.commands.read("contacts.state", {}), code("CONTRACT_CLOSED"));
});

test("the store releases its socket listeners and timers", () => {
  const handlers = new Map();
  const socket = { on: (name, fn) => handlers.set(name, fn), off: (name, fn) => { if (handlers.get(name) === fn) handlers.delete(name); } };
  const store = new ContactsStateStore({ socket, rpc: async () => ({}) });
  assert.equal(handlers.size, 2);
  store._searchDebounceTimer = setTimeout(() => {}, 10_000);
  store.dispose();
  assert.equal(handlers.size, 0);
  assert.equal(store.disposed, true);
});

test("human panes run the same commands: every UI-bound command exists and handlers call the executor", async () => {
  const fixture = await build();
  const ids = new Set(fixture.commands.describe().commands.map(item => item.id));
  const sources = ["ContactsListPane.js", "ContactsSidebar.js", "ContactsDetailPane.js", "ContactEditorModal.js", "ContactMergeModal.js", "ContactListModal.js", "OsContactsApp.js"].map(read);
  const bound = new Set(sources.flatMap(source => [...source.matchAll(/(?:run|execute|commandId:)\(?\s*"(contacts\.[a-z.-]+)"/gu)].map(match => match[1])));
  assert.ok(bound.size >= 10, `expected broad coverage, got ${[...bound].join(",")}`);
  for (const id of bound) assert.ok(ids.has(id), `${id} is used by the UI but absent from the contract`);
  for (const [name, source] of [["list", sources[0]], ["sidebar", sources[1]], ["detail", sources[2]]]) {
    assert.ok(!/store\.(setActiveFilter|toggleStar|deleteContact|deleteSelectedContacts|syncNow|setSearchQuery|toggleFilter|toggleFilterOption)\(/u.test(source), `${name} pane still calls a store mutator directly`);
  }
  // the list pane's selection toggle computes an exact id set and runs the command
  const calls = [];
  const pane = Object.create(ContactsListPane.prototype);
  pane.store = { getState: () => ({ selectedContactIds: new Set(["a"]) }), run: (id, input) => { calls.push([id, input]); return Promise.resolve(); } };
  pane.toggleSelected("b");
  pane.toggleSelected("a");
  assert.deepEqual(calls, [["contacts.selection.set", { multiSelect: true, contactIds: ["b"], change: "add" }], ["contacts.selection.set", { multiSelect: true, contactIds: ["a"], change: "remove" }]]);
  // store.run logs and records failures instead of throwing into DOM events
  fixture.store.setExecutor(async () => { throw Object.assign(new Error("denied"), { code: "X" }); });
  assert.equal(await fixture.store.run("contacts.search.set", { query: "q" }), null);
  assert.equal(fixture.store.getState().error, "That didn't work. Try again in a moment.");
});

test("contact data is escaped everywhere it reaches innerHTML, and image sources are allow-listed", () => {
  assert.equal(esc(`<img src=x onerror=alert(1)>"'&\``), "&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&#96;");
  assert.equal(safeImageSrc("javascript:alert(1)"), "");
  assert.equal(safeImageSrc("https://example.org/a.png"), "https://example.org/a.png");
  assert.equal(safeImageSrc("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(safeImageSrc("data:text/html;base64,AAAA"), "");
  const unsafeRoots = /^(c|p|e|a|s|l|contact|organizations\[\d\]|primaryPhone|primaryEmail|initials|subtitle|listName|cleanPhone|avatarSrc|err)\b/u;
  for (const name of ["ContactsListPane.js", "ContactsDetailPane.js", "ContactsSidebar.js", "ContactEditorModal.js", "ContactMergeModal.js", "ContactListModal.js", "QuickContactCard.js"]) {
    const source = read(name);
    for (const match of source.matchAll(/\$\{([^}`]*)\}/gu)) {
      const expression = match[1].trim();
      if (!unsafeRoots.test(expression) || /\?|\.length|\.size|===|count/u.test(expression)) continue;
      assert.ok(expression.startsWith("esc("), `${name}: unescaped data interpolation \${${expression}}`);
    }
  }
});

test("a hostile contact name renders as text in the list pane markup", async () => {
  const fixture = await build();
  const name = `<img src=x onerror="globalThis.__pwned=1">`;
  await fixture.seed(name);
  await fixture.store.refreshContacts(false);
  const source = read("ContactsListPane.js");
  assert.match(source, /\$\{esc\(c\.displayName \|\| this\.t\('Unnamed'\)\)\}/u);
  assert.equal(esc(fixture.store.getState().contacts[0].displayName).includes("<img"), false);
});

test("persisted pane widths are untrusted: corrupt, out-of-range and unavailable storage fall back", async () => {
  const { readPaneWidth, writePaneWidth } = await import("../src/client/paneWidths.js");
  const store = value => ({ getItem: () => value, setItem() {} });
  assert.equal(readPaneWidth(store("280"), "k", 240, 180, 320), 280);
  for (const bad of ["NaN", "-5", "99999", "", "abc", null]) assert.equal(readPaneWidth(store(bad), "k", 240, 180, 320), 240, String(bad));
  assert.equal(readPaneWidth({ getItem() { throw new Error("blocked"); } }, "k", 240, 180, 320), 240);
  assert.equal(readPaneWidth(undefined, "k", 240, 180, 320), 240);
  assert.doesNotThrow(() => writePaneWidth({ setItem() { throw new Error("quota"); } }, "k", 250));
});

const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", async () => {
  const { commands } = await build();
  const controller = realController();
  const disconnect = commands.connectUi(controller);
  const ids = commands.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => commands.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2, "a rejected second connection leaves the first intact");
  disconnect();
  assert.equal(controller.commands.size, 0);
  commands.connectUi(controller);
  commands.destroy();
  assert.equal(controller.commands.size, 0);
});

test("the window uses component helpers and keeps no private feature or registry", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsContactsApp.js", import.meta.url)), "utf8");
  assert.equal([...source.matchAll(/= (?:command|state)\(\{/gu)].length, 29);
  assert.ok(!/ContactsCommandRegistry|ContactsFeature|attachApplicationContract\(/u.test(source));
  assert.ok(!source.includes("registerCommand("), "no direct controller registration");
  assert.ok(!/this\.applicationContract\s*=/u.test(source), "pre-assigning would make the attach a silent no-op");
});

test("live scenario: refuses a user's open Contacts, owns its window, tracks every fixture id before use, evidence only after cleanup", async () => {
  const { startPreflight, CONTROLS, cardSelector } = await import("../../../../../scripts/test/contacts-live-contract.mjs");
  assert.deepEqual(startPreflight({ windows: [], controllers: [] }), { safe: true, problems: [] });
  assert.match(startPreflight({ windows: [{ id: "w" }], controllers: [] }).problems[0], /CONTACTS_OPEN/u);
  assert.match(startPreflight({ windows: [], controllers: [{ appId: "x" }] }).problems[0], /CONTROLLER_CONNECTED/u);
  assert.match(startPreflight({ windows: [], controllers: [], others: [{ appId: "org.appmage.Browser" }] }).problems[0], /OTHER_APP_OPEN/u);
  assert.match(startPreflight({ windows: null, controllers: [] }).problems[0], /UNREADABLE_WINDOWS/u);
  assert.match(cardSelector('a"b'), /data-contact-id="a\\"b"/u);
  const readFile = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const live = readFile("../../../../../scripts/test/contacts-live-contract.mjs");
  assert.ok(!/command\("contacts\.contact\.create", \{ (?!sourceId: "source_local")/u.test(live), "no fixture goes to an online account");
  const wrapper = readFile("../../../../../scripts/just/test-contacts-live.sh");
  const panes = ["ContactsListPane.js", "ContactsDetailPane.js", "ContactsSidebar.js"].map(file => read(file)).join("\n");
  assert.ok(!live.includes("--app-id") && live.includes("windowInstanceId") && live.includes("semanticResult") && live.includes("generation"), "locked to an owned window, generation and the shared result helper");
  assert.ok(live.indexOf("await saveRecovery();   // exists before the first fixture") < live.indexOf('trackContact((await command("contacts.contact.create"'), "the recovery record exists before the first fixture");
  assert.ok(live.includes("const trackContact = async id => { created.contacts.push(id); await saveRecovery();"), "each fixture id is recorded the moment it exists");
  assert.ok(live.indexOf("discard recovery record") > live.indexOf("fixture contact ${contactId} must be gone"), "the record is discarded only after the service confirms every fixture is gone");
  assert.ok(live.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > live.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  assert.ok(live.includes("process.exitCode = 2"), "a user's open Contacts is blocked, never passed");
  assert.ok(!/ContactsRpc\.(deleteContact|batchDeleteContacts)"[^)]*\bquery\b/u.test(live) && live.includes("cleanup may only target known fixture identities"), "only exact fixture ids are ever deleted");
  assert.ok(!/ContactsRpc\.(syncNow|resyncFromStart|setSourceSyncEnabled)/u.test(live), "no remote synchronization is triggered directly");
  for (const selector of Object.values(CONTROLS)) assert.ok(selector.length > 0);
  assert.equal(CONTROLS.search, 'input[data-command="contacts.search.set"]', "the search is the title bar's, addressed by its command id");
  for (const marker of ["btn-toggle-multiselect", "btn-detail-star", "data-nav", "contact-item-card", "data-contact-id"]) assert.ok(panes.includes(marker), `live selector target exists in the panes: ${marker}`);
  assert.ok(wrapper.includes("appmage-live-lib.mjs"), "the wrapper copies the shared helper");
});

test("CT1: human actions that arrive while a sync holds the contract for more than the old 3 s wait their turn, in order", async () => {
  const fixture = await build();
  const original = fixture.store.appClient.rpc;
  // hold the REAL contract busy: the delay is inside the RPC the sync command awaits
  fixture.store.appClient.rpc = async (method, params) => { if (method === "ContactsRpc.syncNow") await new Promise(resolve => setTimeout(resolve, 5500)); return original(method, params); };
  const app = Object.create(OsContactsApp.prototype);
  Object.assign(app, { commands: fixture.commands, destroyed: false });
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { order.push(id); return execute(id, input); };
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const sync = app.executeCommand("contacts.sync.now");
    await flush();
    const search = app.executeCommand("contacts.search.set", { query: "ada" });
    const filter = app.executeCommand("contacts.filter.set", { starred: true });
    for (let elapsed = 0; elapsed < 5000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    assert.deepEqual([...new Set(order)], ["contacts.sync.now"], "nothing else ran while the sync held the contract, and nothing failed yet");
    for (let elapsed = 0; elapsed < 12000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    const [a, b, c] = await Promise.all([sync, search, filter]);
    assert.ok(a && b && c, "all three completed");
    assert.deepEqual([...new Set(order)], ["contacts.sync.now", "contacts.search.set", "contacts.filter.set"]);
  } finally { mock.timers.reset(); }
});

test("CT1: a failing queued action still rejects to its caller without blocking the ones behind it, and a closed window rejects", async () => {
  const fixture = await build();
  const app = Object.create(OsContactsApp.prototype);
  Object.assign(app, { commands: fixture.commands, destroyed: false });
  const failing = app.executeCommand("contacts.select", { contactId: "no-such" });
  const next = app.executeCommand("contacts.search.set", { query: "x" });
  await assert.rejects(failing, anyCode("TARGET_NOT_FOUND"));
  assert.ok(await next);
  app.destroyed = true;
  await assert.rejects(app.executeCommand("contacts.search.set", { query: "y" }), code("STALE_TARGET"));
});

test("Per-source sync outcomes reach the result; a failing source fails the command and names itself, other sources are still re-read", async () => {
  const ok = await build({ sync: { success: true, results: [{ sourceId: "source_google", success: true }, { sourceId: "source_nextcloud", success: true, throttled: true }, { sourceId: "source_imap", success: true, coalesced: true }] } });
  const done = await ok.commands.execute("contacts.sync.now");
  assert.deepEqual(done.result.syncResults.map(item => [item.sourceId, item.success, item.throttled, item.coalesced]), [["source_google", true, false, false], ["source_nextcloud", true, true, false], ["source_imap", true, false, true]], "a throttled or coalesced source is flagged as not having run");
  assert.equal(done.result.remoteFreshnessProven, false);

  const secretish = "401 invalid_grant for user@example.invalid ".repeat(20);
  const partial = await build({ sync: { success: false, results: [{ sourceId: "source_google", success: true }, { sourceId: "source_nextcloud", success: false, error: secretish }] } });
  const before = partial.fake.calls.length;
  await assert.rejects(partial.commands.execute("contacts.sync.now"), error => {
    assert.equal(error.code, "SYNC_FAILED");
    assert.match(error.message, /source_nextcloud: 401 invalid_grant/u);
    assert.ok(!/source_google/u.test(error.message), "only failing sources are named");
    assert.ok(error.message.length <= 300, "the message is bounded");
    return true;
  });
  assert.ok(partial.fake.calls.slice(before).some(([method]) => method === "ContactsRpc.listContacts"), "the local list is re-read even though one source failed");
  assert.equal(state(partial).syncing, false, "the syncing flag is cleared after a failure");
  assert.equal(partial.store.getState().lastSync.results[1].error.length <= 200, true, "stored per-source errors are bounded");
});

test("An unreadable or failing service answer is a failed sync, not a quiet success", async () => {
  const empty = await build({ sync: { success: false, reason: "accounts-unavailable", results: [] } });
  await assert.rejects(empty.commands.execute("contacts.sync.now"), error => error.code === "SYNC_FAILED" && /accounts-unavailable/u.test(error.message));
  const offline = await build({ sync: new Error("service offline") });
  await assert.rejects(offline.commands.execute("contacts.sync.now"), /service offline/u);
  assert.equal(state(offline).syncing, false);
  const nothing = await build({ sync: {} });
  await assert.rejects(nothing.commands.execute("contacts.sync.now"), code("SYNC_FAILED"));
});

test("When the aggregate carries no error text, the failing source's own last error explains the failure and is shown only in the explicit sync result", async () => {
  const fixture = await build({ sync: { success: false, results: [{ sourceId: "source_remote", success: false }] }, remoteError: "401 invalid_grant" });
  await assert.rejects(fixture.commands.execute("contacts.sync.now"), error => error.code === "SYNC_FAILED" && /source_remote: 401 invalid_grant/u.test(error.message));
  const sources = state(fixture).sources;
  assert.equal(sources.find(item => item.id === "source_remote").syncStatus, "error", "the default state shows the status");
  assert.ok(!JSON.stringify(state(fixture)).includes("invalid_grant"), "but never the provider's error text, which can carry account details");
  const healthy = await build({ sync: { success: true, results: [{ sourceId: "source_remote", success: true }] } });
  const done = await healthy.commands.execute("contacts.sync.now");
  assert.equal(done.result.sources.find(item => item.id === "source_remote").lastError, null);
});

test("live modal phase uses only owned fixtures; clipboard coverage is refusal-only behind a restored rejecting stub", async () => {
  const { MODAL, deleteListSelector } = await import("../../../../../scripts/test/contacts-live-contract.mjs");
  const live = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/contacts-live-contract.mjs", import.meta.url)), "utf8");
  const markup = ["ContactEditorModal.js", "ContactListModal.js", "ContactsDetailPane.js", "ContactsSidebar.js"].map(file => read(file)).join("\n");
  for (const selector of Object.values(MODAL)) {
    const token = selector.replace(/^[#.]/u, "");
    assert.ok(markup.includes(token), `live modal selector exists in the markup: ${selector}`);
  }
  assert.match(deleteListSelector('a"b'), /data-list-id="a\\"b"/u);
  assert.ok(markup.includes("btn-delete-list-item"), "the sidebar list delete button exists");
  assert.ok(live.includes('assert.equal(sourceValue, "source_local"') && !live.includes("sourceValue === null"), "the editor target source must equal the local source, null is not accepted");
  assert.ok(live.includes("find a fixture list the UI created but this run had not tracked yet") && live.includes("`Fixture Modal List ${run}`"), "a modal list created before tracking is found by its run-unique name");
  assert.ok(live.includes("the typed organization reached the owning service") && live.includes("the edited notes reached the owning service"), "UI-created organization and notes are asserted through the owning RPC");
  assert.ok(!/btn-channel|btn-send-email/u.test(live.replace(/\/\/.*$/gmu, "")), "communication actions are never triggered");
  assert.match(live, /Object\.defineProperty\(navigator,\s*"clipboard"/u);
  assert.ok(live.includes("Promise.reject(new DOMException('Synthetic clipboard denial'") && live.includes("clipboard-denial-restore"), "the owned-window boundary rejects all writes and is restored");
  assert.ok(live.indexOf('"clipboard-denial-install"') < live.indexOf('"clipboard-denied-click"'));
  assert.ok(live.includes("realClipboardWrite: false") && live.includes("expectedIncarnation: win.nativeIncarnation"));
  assert.ok(live.includes("find fixtures the UI created but this run had not tracked yet") && live.includes('startsWith(`Contract Fixture ${run}`)'), "UI-created fixtures are swept by the run-unique name prefix only");
  assert.ok(live.indexOf('"delete-cancel"') < live.indexOf('"delete-confirm"'), "Cancel is exercised before Confirm");
});

// Spec: docs/usage.md, "Reading the address book". A failed readback is an error, never absence.
test("a failing readback after delete fails the command instead of proving the contact gone; reads use contactId", async () => {
  const fixture = await build();
  const id = await fixture.seed("Readback");
  await fixture.store.refreshContacts(false);
  const original = fixture.fake.rpc;
  let deleted = false;
  const payloads = [];
  fixture.store.appClient.rpc = async (method, params) => {
    if (method === "ContactsRpc.getContact") payloads.push(params);
    if (method === "ContactsRpc.batchDeleteContacts") { deleted = true; return { success: true }; }
    if (method === "ContactsRpc.getContact" && deleted) throw new Error("storage unavailable");
    return original(method, params);
  };
  await assert.rejects(fixture.commands.execute("contacts.contact.delete", { contactIds: [id] }), error => /storage unavailable/u.test(error.message));
  assert.ok(payloads.length > 0 && payloads.every(item => Object.keys(item).join() === "contactId" && item.contactId === id));
});

test("no command that takes an exact id depends on what the window shows", async () => {
  const fixture = await build();
  const doris = await fixture.seed("Doris");
  const ready = () => fixture.commands.describe().commands.map(item => [item.id, item.enabled]);
  await fixture.commands.execute("contacts.search.set", { query: "" });
  const before = ready();
  await fixture.commands.execute("contacts.search.set", { query: "nobody has this name" });
  assert.equal(fixture.store.getState().contacts.length, 0, "the window shows nobody");
  assert.deepEqual(ready(), before);
  await fixture.commands.execute("contacts.contact.delete", { contactIds: [doris] });
  assert.equal(fixture.fake.contacts.has(doris), false);
});

test("every job has a host check and a live check, and the live scripts know it", async () => {
  const { JOBS } = await import("../../../../../scripts/test/contacts-live-contract.mjs");
  const text = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const plan = JSON.parse(text("./qualification.json"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), checks = kind => plan.qualification.checks.filter(check => check.kind === kind);
  const of = kind => [...new Set(checks(kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual([of("host"), of("live")], [jobs, jobs]);
  const jobsOf = id => [...checks("live").find(check => check.id === id).jobs].sort();
  assert.deepEqual(jobsOf("installed"), [...JOBS].sort());
  // This script runs when it is read, so its jobs are taken from its text.
  const everyday = text("./live/everyday.live.mjs");
  const named = [...everyday.matchAll(/\bjob: "([a-z-]+)"/gu)].map(match => match[1]);
  assert.deepEqual([...new Set(named)].sort(), jobsOf("installed-everyday"));
});

test("a website with a port and without https:// is opened as a website", () => {
  assert.deepEqual(["example.org:8080", "example.org:8080/a", "example.org", "http://example.org:1"].map(address => reachUrl("website", address)),
    ["https://example.org:8080", "https://example.org:8080/a", "https://example.org", "http://example.org:1"]);
});
