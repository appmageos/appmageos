import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { ContactsStorage } from "../../system-ui-server/src/server/contacts/ContactsStorage.js";
import UnifiedContactsService from "../../system-ui-server/src/server/services/UnifiedContactsService.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const modalUrl = new URL("../src/client/components/ContactEditorModal.js", import.meta.url);

test("Contacts editor selects typed create/update, normalizes notes and refuses unsupported source", async () => {
  const calls = [];
  const store = new ContactsStateStore({ rpc: async (method, payload) => {
    calls.push({ method, payload });
    return { id: payload.contactId || "contact-new" };
  } });
  store._log = { error: () => {} };
  store.refreshContacts = async () => {};
  store.selectContact = id => { store.selectedId = id; };
  store.closeModal = () => {};
  const common = { sourceId: "source_local", displayName: "Ada Lovelace",
    phones: [{ value: "+44 20 0000 0000", label: "work" }], emails: [],
    organizations: [{ name: "Analytical Engine", title: "Mathematician" }], notes: "Project notes" };
  assert.equal((await store.saveContact(common)).id, "contact-new");
  assert.equal((await store.saveContact({ ...common, id: "contact-existing", notes: "" })).id, "contact-existing");
  assert.deepEqual(calls.map(call => call.method), ["ContactsRpc.createContact", "ContactsRpc.updateContact"]);
  assert.deepEqual(calls[0].payload.notes, ["Project notes"]);
  assert.deepEqual(calls[1].payload.notes, []);
  assert.equal(calls[1].payload.contactId, "contact-existing");
  assert.deepEqual(calls[1].payload.organizations, common.organizations);
  await assert.rejects(store.saveContact({ ...common, sourceId: "source_google" }), { code: "CONTACT_SOURCE_WRITE_UNSUPPORTED" });
  assert.equal(calls.length, 2, "unsupported source must not produce a local mutation");
  assert.equal(store.selectedId, "contact-existing");
});

test("local contact organization survives create and typed update in the aggregate model", async () => {
  const storage = new ContactsStorage();
  storage.save = () => {};
  storage.sources.set("source_local", { id: "source_local", providerType: "local", displayName: "Local" });
  const service = new UnifiedContactsService({ io: { emit: () => {} } });
  service.storage = storage;
  const created = await service.createContact({ displayName: "Ada Lovelace",
    phones: [{ value: "+44 20 0000 0000", label: "work" }], emails: [{ value: "ada@example.org", label: "work" }],
    organizations: [{ name: "Analytical Engine", title: "Mathematician" }], notes: ["Original"] });
  assert.ok(created.id);
  assert.equal(created.organizations[0].name, "Analytical Engine");
  const updated = await service.updateContact(created.id, { displayName: "Ada Lovelace",
    phones: [{ value: "+44 20 0000 0000", label: "work" }], emails: [{ value: "ada@example.org", label: "work" }],
    organizations: [{ name: "Babbage Institute", title: "Researcher" }], notes: ["Updated"] });
  assert.equal(updated?.id, created.id);
  assert.equal(updated.organizations[0].name, "Babbage Institute");
  assert.equal(updated.organizations[0].title, "Researcher");
  assert.equal(updated.notes[0].text, "Updated");
  assert.equal([...storage.contactData.values()].some(item => item.kind === "organization" && item.valueText === "Analytical Engine"), false,
    "old local organization row should be replaced, not retained alongside the edit");
  const partial = await service.updateContact(created.id, { displayName: "Ada Byron", phones: undefined });
  assert.equal(partial.displayName, "Ada Byron");
  assert.equal(partial.phones[0].value, "+44 20 0000 0000");
  assert.equal(partial.emails[0].value, "ada@example.org");
  assert.equal(partial.organizations[0].name, "Babbage Institute");
  assert.equal(partial.notes[0].text, "Updated");
  const cleared = await service.updateContact(created.id, { notes: [] });
  assert.equal(cleared.notes.length, 0, "explicit empty array clears only its field");
  assert.equal(cleared.organizations[0].name, "Babbage Institute");
});

test("generated Contacts update schema and editor error presentation match the repaired contract", async () => {
  const methods = (await agentSource("rpc")).methods;
  const update = methods.find(method => method.id === "ContactsRpc.updateContact");
  assert.match(update.schemaExpression, /organizations/u);
  assert.match(update.schemaExpression, /notes/u);
  const source = await readFile(modalUrl, "utf8");
  assert.match(source, /id="contact-save-error" role="alert"/u);
  assert.match(source, /saveError\.textContent = err\.message/u);
  assert.match(source, /querySelector\("#input-notes"\)\.value = existingNotes/u);
  assert.match(source, /Connected address books can be viewed here; this editor saves local contacts only/u);
  assert.match(source, /querySelector\("#select-target-source"\)\?\.value \|\| "source_local"/u);
  assert.doesNotMatch(source, /sources\.filter\(s => s\.id !== "source_local"\)/u,
    "the editor must not offer unsupported cloud write destinations");
});
