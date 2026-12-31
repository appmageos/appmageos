// docs/usage.md, "Changes reach the account": only what the person changed in the editor is saved.
import test from "node:test";
import assert from "node:assert/strict";
import { ContactEditorModal } from "../src/client/components/ContactEditorModal.js";
import { ContactsModel } from "../src/client/ContactsModel.js";

const long = "n".repeat(30_000);
const contact = { id: "c1", displayName: "Ada", phones: Array.from({ length: 60 }, (_, at) => ({ value: `+1 555 01${at + 10}`, label: "a label an account made up" })), notes: [{ text: long }], organizations: [{ name: "Engines", title: "Lead" }], sources: [] };

/** The form as the browser has it: fields by their id, and the rows of numbers. */
function editor(saved) {
  const parts = {}, part = id => parts[id] ||= { value: "", style: {}, dataset: {}, addEventListener(type, run) { this[type] = run; } };
  const rows = contact.phones.map(phone => ({ querySelector: name => (name === ".phone-val-input" ? phone : { value: phone.label }) }));
  const modal = Object.create(ContactEditorModal.prototype);
  modal.container = { innerHTML: "", style: {}, querySelector: part, querySelectorAll: name => (name === ".dynamic-row-phone" ? rows : []) };
  Object.assign(part("#input-display-name"), { value: "Ada" }); part("#input-org-name").value = "Engines"; part("#input-org-title").value = "Lead";
  const closed = [];
  modal.store = { log: { error() {} }, dialog: 1, closeModal(dialog = this.dialog) { if (dialog === this.dialog) closed.push("closed"); }, run: async () => {}, getState: () => ({}), execute: async (...call) => { saved.push(call); return { result: { contactId: "c1" } }; } };
  modal.render({ activeModal: "editor", modalData: contact, sources: [], lists: [] });
  return { modal, part, closed, submit: () => part("#contact-editor-form").submit({ preventDefault() {} }) };
}

test("a new title sends the company, not the long notes and the many numbers that weren't touched", async () => {
  const saved = [], { part, submit, closed } = editor(saved);
  part("#input-org-title").value = "Head";
  await submit();
  assert.deepEqual(saved, [["contacts.contact.update", { contactId: "c1", organization: { name: "Engines", title: "Head" } }]]);
  assert.deepEqual(closed, ["closed"]);
});

test("saving without a change changes nothing, and a dialog opened meanwhile stays", async () => {
  const saved = [], { modal, part, submit, closed } = editor(saved);
  await submit();
  assert.deepEqual([saved, closed], [[], ["closed"]]);
  part("#input-notes").value = "short";
  modal.store.execute = async () => { modal.store.dialog = 2; return { result: { contactId: "c1" } }; };
  await submit();
  assert.deepEqual(closed, ["closed"]);
});

test("the Assistant is told when the notes go on, so it doesn't write a cut text back", () => {
  const model = Object.create(ContactsModel.prototype);
  const { notes, notesCut, phones } = model.summary(contact);
  assert.deepEqual([notes.length, notesCut, phones.length, phones[0].label], [8192, true, 50, "a label an account made up"]);
  assert.equal("notesCut" in model.summary({ ...contact, notes: "short" }), false);
});
