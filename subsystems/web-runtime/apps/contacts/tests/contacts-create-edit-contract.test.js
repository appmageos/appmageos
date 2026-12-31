import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ContactsStorage } from "../../system-ui-server/src/server/contacts/ContactsStorage.js";
import UnifiedContactsService from "../../system-ui-server/src/server/services/UnifiedContactsService.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const modalUrl = new URL("../src/client/components/ContactEditorModal.js", import.meta.url);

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
  assert.doesNotMatch(source, /saveError\.textContent = err\.message/u, "no raw error text");
  assert.match(source, /querySelector\("#input-notes"\)\.value = existingNotes/u);
});
