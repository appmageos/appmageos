import test from "node:test";
import assert from "node:assert/strict";
import { deleteContacts, deleteQuestion } from "../src/client/contactDeletion.js";
import { addToList } from "../src/client/components/ContactListModal.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { ContactsModel } from "../src/client/ContactsModel.js";

const t = (key, params = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => params[name]);

test("the question says which accounts lose the contact and which keep it", () => {
  const local = { sourceId: "source_local", providerType: "local", sourceName: "Local" };
  const google = { displayName: "Ada", sources: [local, { sourceId: "source_g", providerType: "google", sourceName: "ada@example.org", takesChanges: true }] };
  const chat = { displayName: "Cy", sources: [{ sourceId: "source_w", providerType: "whatsapp", sourceName: "WhatsApp", takesChanges: false }] };
  const here = { displayName: "Bob", sources: [local] };
  assert.equal(deleteQuestion([google], t).message, "Delete \"Ada\"? It is deleted in ada@example.org too.");
  assert.match(deleteQuestion([chat], t).message, /^Delete "Cy"\? It stays in WhatsApp and is only hidden here\./u);
  const family = { displayName: "Mum", sources: ["Mum", "Dad"].map(name => ({ ...google.sources[1], name })) };
  assert.match(deleteQuestion([family], t).message, /These entries are deleted there: Mum, Dad\./u);
  assert.match(deleteQuestion(Array(11).fill(google), t).message, /If that is a large part of the account, you are asked first\./u);
  assert.equal(deleteQuestion([here], t).message, "Delete \"Bob\"? This can't be undone.");
  assert.match(deleteQuestion([google, chat, here], t).message, /^Delete 3 contacts\? They are deleted in ada@example\.org too\. Contacts of WhatsApp stay there/u);
});

test("all selected contacts are deleted, not only the first 50", async () => {
  const asked = [];
  await deleteContacts({ execute: async (id, input) => { asked.push(input.contactIds.length); } }, Array.from({ length: 120 }, (_, i) => `c${i}`));
  assert.deepEqual(asked, [50, 50, 20]);
});

test("all selected contacts go into a list, not only the first 50", async () => {
  const asked = [];
  await addToList({ execute: async (id, input) => { asked.push([id, input.listId, input.isMember, input.contactIds.length]); } }, "l1", Array.from({ length: 120 }, (_, i) => `c${i}`));
  assert.deepEqual(asked, [50, 50, 20].map(count => ["contacts.list.membership.set", "l1", true, count]));
});

test("a member of a long list is found on a later page too", async () => {
  const members = Array.from({ length: 1203 }, (_, i) => ({ id: `c${i}` }));
  const store = new ContactsStateStore({ rpc: async (_method, { offset = 0, limit = 500 }) => ({ total: members.length, contacts: members.slice(offset, offset + limit) }) });
  assert.deepEqual(await new ContactsModel({ store }).memberIds("l1", ["c1", "c1202", "x"]), ["c1", "c1202"]);
});

test("editing one organization keeps the contact's others", async () => {
  const sent = [];
  const model = Object.create(ContactsModel.prototype);
  Object.assign(model, { live: () => ({ refreshContacts: async () => {} }), requireContact: async () => ({ organizations: [{ name: "Engines", title: "Lead", id: "1" }, { name: "Society", title: "Fellow", id: "2" }] }) });
  Object.defineProperty(model, "rpc", { value: async (_method, payload) => { sent.push(payload); return { id: "c" }; } });
  await model.updateContact({ contactId: "c", organization: { name: "Institute", title: "Head" } });
  assert.deepEqual(sent[0].organizations, [{ name: "Institute", title: "Head" }, { name: "Society", title: "Fellow" }]);
});
