// docs/usage.md: the list holds everybody, moves with the arrow keys, and a wrong merge can be undone.
import test from "node:test";
import assert from "node:assert/strict";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { ContactsListPane } from "../src/client/components/ContactsListPane.js";
import { ContactsDetailPane } from "../src/client/components/ContactsDetailPane.js";
import { ContactsModel } from "../src/client/ContactsModel.js";
import { deleteQuestion } from "../src/client/contactDeletion.js";

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const people = Array.from({ length: 1203 }, (_item, at) => ({ id: `c${at}`, displayName: `Person ${at}` }));
const listed = ({ offset = 0, limit = 500, search } = {}) => { const all = search ? people.slice(0, 1) : people; return { total: all.length, contacts: all.slice(offset, offset + limit) }; };

test("everybody is in the list, not only the first page", async () => {
  const store = new ContactsStateStore({ rpc: async (_method, options) => listed(options) });
  await store.refreshContacts(true);
  assert.deepEqual([store.state.contacts.length, store.state.totalCount, store.state.contacts.at(-1).id], [1203, 1203, "c1202"]);
});

test("a slow answer to an earlier search doesn't replace a later one", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const store = new ContactsStateStore({ rpc: async (_method, options) => { if (!options.search) await slow; return listed(options); } });
  const first = store.refreshContacts(true);
  store.state.searchQuery = "Person 0";
  await store.refreshContacts(true);
  release();
  await first;
  assert.equal(store.state.contacts.length, 1);
});

test("the arrow keys move through the people, also past what is drawn", async () => {
  const chosen = [];
  const state = { contacts: people, selectedContactId: "c0", selectedContactIds: new Set(), isMultiSelectMode: false };
  const pane = Object.assign(Object.create(ContactsListPane.prototype), { renderedChunkLimit: 60, container: { querySelector: () => null },
    store: { getState: () => state, run: async (_id, { contactId }) => { chosen.push(contactId); state.selectedContactId = contactId; } } });
  const press = key => pane._onListKey({ key, target: {}, preventDefault() {} });
  await press("ArrowDown"); await press("ArrowUp"); await press("ArrowUp"); await press("End");
  assert.deepEqual(chosen, ["c1", "c0", "c1202"]);
  assert.ok(pane.renderedChunkLimit > 1202);
});

test("a joined contact offers to separate each entry, and says what it does first", async () => {
  const ran = [], buttons = [];
  const contact = { id: "c1", displayName: "Ada", sources: [{ rawContactId: "r1", sourceName: "ada@example.org", providerType: "google", name: "Ada" }, { rawContactId: "r2", providerType: "local", name: "Bob" }] };
  const pane = Object.create(ContactsDetailPane.prototype);
  let question;
  pane.store = { appClient: { t: words }, openConfirmModal: options => { question = options; }, execute: async (...call) => { ran.push(call); } };
  pane.container = { innerHTML: "", querySelector: () => null, querySelectorAll: selector => { if (selector !== ".btn-split-entry") return []; const button = { dataset: { rawId: "r2" }, addEventListener: (_type, run) => { button.press = run; } }; buttons.push(button); return [button]; } };
  pane.render({ selectedContact: contact, lists: [], sources: [] });
  assert.equal(pane.container.innerHTML.match(/btn-split-entry/gu).length, 2);
  assert.match(pane.container.innerHTML, /This computer · Bob/u);
  buttons[0].press();
  assert.match(question.message, /Nothing is deleted/u);
  await question.onConfirm();
  assert.deepEqual(ran, [["contacts.contact.split", { contactId: "c1", rawContactId: "r2" }]]);
  pane.render({ selectedContact: { ...contact, sources: contact.sources.slice(0, 1) }, lists: [], sources: [] });
  assert.doesNotMatch(pane.container.innerHTML, /btn-split-entry/u);
});

test("deleting several contacts says how many entries with other names go with them", () => {
  const joined = { displayName: "Ada", sources: [{ sourceName: "ada@example.org", providerType: "google", takesChanges: true, name: "Ada" }, { sourceName: "ada@example.org", providerType: "google", takesChanges: true, name: "Bob" }] };
  assert.match(deleteQuestion([joined, { displayName: "Eve", sources: [] }], words).message, /1 of those are deleted there too/u);
});

test("a contact shows the lists it is in, and a button takes it out of one", async () => {
  const ran = [], button = { dataset: { listId: "l2" }, addEventListener: (_type, run) => { button.press = run; } };
  const pane = Object.create(ContactsDetailPane.prototype);
  pane.store = { appClient: { t: words }, run: async (...call) => { ran.push(call); } };
  pane.container = { innerHTML: "", querySelector: () => null, querySelectorAll: selector => (selector === ".btn-leave-list" ? [button] : []) };
  const contact = { id: "c1", displayName: "Ada", sources: [], lists: [{ id: "l1", name: "Family" }, { id: "l2", name: "<b>Team</b>" }] };
  pane.render({ selectedContact: contact, lists: [], sources: [] });
  assert.equal(pane.container.innerHTML.match(/btn-leave-list/gu).length, 2);
  assert.match(pane.container.innerHTML, /Family/u);
  assert.doesNotMatch(pane.container.innerHTML, /<b>Team/u);
  button.press();
  assert.deepEqual(ran, [["contacts.list.membership.set", { listId: "l2", contactIds: ["c1"], isMember: false }]]);
  pane.render({ selectedContact: { ...contact, lists: [] }, lists: [], sources: [] });
  assert.doesNotMatch(pane.container.innerHTML, /btn-leave-list/u);
});
