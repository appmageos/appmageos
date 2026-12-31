// What a person chose when two contacts were merged stays: the name, the picture and the organization of the chosen
// contact come first (docs/usage.md of Contacts), after a sync, a restart and after an entry is taken out again.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ContactsRpc from "../src/server/rpc/ContactsRpc.js";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";
import { ContactsAggregationEngine as Engine } from "../src/server/contacts/ContactsAggregationEngine.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import { ContactsStateStore } from "../../contacts/src/client/ContactsStateStore.js";
import { openContacts } from "./helpers/contactsWithGoogle.js";
import { contactsComponent } from "../../contacts/tests/helpers/contacts-component-fixture.js";

async function open(t, baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-choice-"))) {
  const service = new UnifiedContactsService({ io: { emit() {}, on() {} }, getService: async () => null });
  service.storage = new ContactsStorage({ baseDir });
  await service.initialize();
  const close = async () => { await service.onServerStop().catch(() => {}); await service.storage.sqliteDb?.close?.(); };
  t.after(async () => { await close(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  const make = async (displayName, more = {}) => (await service.createContact({ displayName, sourceId: "source_local", ...more })).id;
  const sync = (...people) => service.ingestProviderSnapshot("acc", "source_acc", people);
  const shown = async (id) => { const contact = await service.getContact(id); return [contact.displayName, contact.photoBlobId, contact.organizations.map(item => item.name)]; };
  return { service, baseDir, close, make, sync, shown };
}
const EMIL = { phones: [{ value: "+1 202 555 0110" }], photoBlobId: "photo-emil", organizations: [{ name: "Bakery" }] };
const EMILIO = { phones: [{ value: "+1 202 555 0111" }], photoBlobId: "photo-emilio", organizations: [{ name: "Library" }] };

for (const [what, order] of [["the older", [0, 1]], ["the newer", [1, 0]]]) {
  test(`${what} of two contacts is chosen: its name, picture and organization come first, also after a sync and a restart`, async (t) => {
    const first = await open(t), ids = [await first.make("Emil", EMIL), await first.make("Emilio", EMILIO)];
    const [chosen, other] = order.map(at => ids[at]), before = await first.shown(chosen), theirs = await first.shown(other);
    const expected = [before[0], before[1], [...before[2], ...theirs[2]]];
    await first.service.mergeContacts(chosen, [other]);
    assert.deepEqual(await first.shown(chosen), expected);
    assert.deepEqual(await first.shown(other), expected, "the other id leads to the same contact");
    await first.sync({ providerContactId: "g1", name: "Zoe", phones: ["+1 202 555 0150"], emails: [] });
    assert.deepEqual(await first.shown(chosen), expected);
    await first.close();
    const second = await open(t, first.baseDir);
    assert.deepEqual(await second.shown(chosen), expected);
  });
}

test("a contact of an account that is chosen keeps its name before one of this computer, and follows its account", async (t) => {
  const { service, make, sync, shown } = await open(t);
  await sync({ providerContactId: "g1", name: "Emil", phones: ["+1 202 555 0110"], emails: [] });
  const chosen = (await service.listContacts()).contacts[0].id;
  await service.mergeContacts(chosen, [await make("Emilio", { phones: EMILIO.phones })]);
  assert.equal((await shown(chosen))[0], "Emil");
  await sync({ providerContactId: "g1", name: "Emil Adam", phones: ["+1 202 555 0110"], emails: [] });
  assert.equal((await shown(chosen))[0], "Emil Adam");
});

test("three contacts merged one after the other keep the last choice", async (t) => {
  const { service, make, shown } = await open(t);
  const [a, b, c] = [await make("Ada"), await make("Bea"), await make("Cleo")];
  await service.mergeContacts(b, [a]);
  assert.equal((await shown(b))[0], "Bea");
  await service.mergeContacts(b, [c]);
  assert.equal((await shown(b))[0], "Bea");
  const d = await make("Dora");
  await service.mergeContacts(d, [b]);
  assert.equal((await shown(d))[0], "Dora");
});

test("a name or picture that is typed after the merge wins over the chosen one, and stays after a restart", async (t) => {
  const first = await open(t), chosen = await first.make("Emil", EMIL);
  await first.service.mergeContacts(chosen, [await first.make("Emilio", EMILIO)]);
  await first.service.updateContact(chosen, { displayName: "Emil Adam" });
  assert.deepEqual((await first.shown(chosen)).slice(0, 2), ["Emil Adam", "photo-emil"]);
  await first.service.updateContact(chosen, { photoBlobId: "photo-new" });
  await first.close();
  const second = await open(t, first.baseDir);
  assert.deepEqual((await second.shown(chosen)).slice(0, 2), ["Emil Adam", "photo-new"]);
});

test("the chosen name stays when the other entry is taken out again, and that one has its own name back", async (t) => {
  const { service, make, shown } = await open(t);
  const chosen = await make("Emil", EMIL), other = await make("Emilio", EMILIO), [entry] = [...service.storage.members.get(other)];
  await service.mergeContacts(chosen, [other]);
  const { separatedId } = await service.splitContact(chosen, entry);
  assert.deepEqual([await shown(chosen), await shown(separatedId)], [["Emil", "photo-emil", ["Bakery"]], ["Emilio", "photo-emilio", ["Library"]]]);
});

test("a contact that an earlier version merged keeps what comes first: name, picture, number, address, organization and note", async (t) => {
  const first = await open(t), { service } = first;
  const person = (name, number) => first.make(name, { phones: [{ value: number }], emails: [{ value: `${name.toLowerCase()}@example.org` }], photoBlobId: `photo-${name}`,
    organizations: [{ name: `${name} & Co` }], notes: [{ text: `Note of ${name}` }] });
  const [a, b, c] = [await person("Ada", "+1 202 555 0111"), await person("Bea", "+1 202 555 0112"), await person("Cleo", "+1 202 555 0113")];
  // One more entry of an account: it came after those of this computer, and still does.
  await first.sync({ providerContactId: "g1", name: "Dora", phones: ["+1 202 555 0114"], emails: [] });
  const dora = (await service.listContacts()).contacts.find(contact => contact.displayName === "Dora").id;
  await service.mergeContacts(a, [b, c, dora]);
  // As the earlier version left it: no choice stored, this computer's last entry first.
  const { storage } = service;
  for (const [key, rule] of [...storage.aggregationRules]) if (rule !== "force_link") storage.aggregationRules.delete(key);
  Object.assign(storage.contacts.get(a), { displayName: "Cleo", photoBlobId: "photo-Cleo" });
  storage.save();
  await first.close();
  const expected = ["Cleo", "photo-Cleo", "+1 202 555 0113", "cleo@example.org", "Cleo & Co", "Note of Cleo"];
  const firsts = async (opened) => { const contact = await opened.service.getContact(a); return [contact.displayName, contact.photoBlobId, contact.phones[0].value, contact.emails[0].value, contact.organizations[0].name, contact.notes[0].text]; };
  const second = await open(t, first.baseDir);
  assert.deepEqual(await firsts(second), expected);
  await second.sync({ providerContactId: "g1", name: "Dora", phones: ["+1 202 555 0114"], emails: [] });
  assert.deepEqual(await firsts(second), expected);
  await second.close();
  assert.deepEqual(await firsts(await open(t, first.baseDir)), expected);
});

test("an error while looking at earlier contacts leaves the work for the next start", async (t) => {
  const { service: { storage }, make } = await open(t);
  await make("Emil", { phones: [{ value: "+1 202 555 0110" }] }); await make("Emil", { phones: [{ value: "+1 202 555 0110" }] });
  const marks = () => [...storage.aggregationRules.values()].filter(rule => rule === "order-kept").length;
  assert.equal(marks(), 1);
  storage.aggregationRules.clear();
  const { passLead } = Engine;
  Engine.passLead = () => { throw new Error("stopped in the middle"); };
  try { assert.throws(() => Engine.keepShown(storage), /stopped in the middle/u); } finally { Engine.passLead = passLead; }
  assert.equal(marks(), 0);
  Engine.keepShown(storage);
  assert.equal(marks(), 1);
});

test("only contacts of earlier versions are looked at: what is joined now shows the same after a restart", async (t) => {
  const first = await open(t);
  const id = await first.make("Emil", { phones: [{ value: "+1 202 555 0110" }], organizations: [{ name: "Bakery" }] });
  await first.make("Emil", { phones: [{ value: "+1 202 555 0110" }], organizations: [{ name: "Library" }] });
  const before = await first.shown(id);
  assert.equal(before[2].length, 2, "joined by the number");
  await first.close();
  assert.deepEqual(await (await open(t, first.baseDir)).shown(id), before);
});

for (const [what, chosenAt] of [["first", 0], ["second", 1]]) {
  test(`what is typed stays first once the account has it: the ${what} of two entries of an account was chosen`, async (t) => {
    const { service, people, find, sync, send } = await openContacts(t);
    for (const [name, number] of [["Emil", "+1 202 555 0110"], ["Emilio", "+1 202 555 0111"]]) people.add({ names: [{ displayName: name }], phoneNumbers: [{ value: number, type: "mobile" }], organizations: [{ name: `${name} & Co` }] });
    await sync();
    const names = ["Emil", "Emilio"], [chosen, other] = [names[chosenAt], names[1 - chosenAt]];
    const id = (await find(chosen)).id;
    await service.mergeContacts(id, [(await find(other)).id]);
    const seen = async () => { const contact = await service.getContact(id); return [contact.displayName, contact.phones.map(item => item.value), contact.organizations.map(item => item.name)]; };
    // The first value is the person's choice; the order of the others is the accounts'.
    const order = ([name, phones, organizations]) => [name, ...[phones, organizations].map(([first, ...rest]) => [first, ...rest.sort()])];
    const everywhere = async (typedNow, step) => {
      const expected = order(typedNow);
      assert.deepEqual(order(await seen()), expected, `${step}: typed`);
      await send(); assert.deepEqual(order(await seen()), expected, `${step}: in the account`);
      await sync(); await sync(); assert.deepEqual(order(await seen()), expected, `${step}: after a sync`);
      assert.equal((await service.getContact(id)).change, undefined);
    };
    // As the window saves it: every field, also the unchanged ones. First the other entry's number, which its account has already.
    const [, numbers, companies] = await seen();
    const typed = (phones, organizations) => service.updateContact(id, { displayName: chosen, phones: phones.map(value => ({ value, label: "mobile" })), organizations: organizations.map(name => ({ name, title: "" })) });
    await typed([...numbers].reverse(), companies);
    await everywhere([chosen, [...numbers].reverse(), companies], "turned round");
    // Then a new number and a new organization before the others.
    await typed(["+1 202 555 0119", ...numbers], ["Harbour", ...companies]);
    await everywhere([chosen, ["+1 202 555 0119", ...numbers], ["Harbour", ...companies]], "new values");
  });
}

test("a chosen contact that is still on its way to the account stays first when it arrives", async (t) => {
  const { service, people, find, sync, send } = await openContacts(t);
  people.add({ names: [{ displayName: "Emil" }], phoneNumbers: [{ value: "+1 202 555 0110", type: "mobile" }], organizations: [{ name: "Bakery" }] });
  await sync();
  const { id } = await service.createContact({ displayName: "Nora", phones: [{ value: "+1 202 555 0120" }], organizations: [{ name: "Harbour" }] });
  await service.mergeContacts(id, [(await find("Emil")).id]);
  await service.updateContact(id, { phones: [{ value: "+1 202 555 0121", label: "mobile" }, { value: "+1 202 555 0110", label: "mobile" }] });
  const firsts = async () => { const contact = await service.getContact(id); return [contact.displayName, contact.phones[0].value, contact.organizations[0].name]; };
  const expected = ["Nora", "+1 202 555 0121", "Harbour"];
  assert.deepEqual(await firsts(), expected);
  await send(); assert.deepEqual(await firsts(), expected);
  await sync(); assert.deepEqual(await firsts(), expected);
});

test("the RPC and the Assistant's command keep the chosen name too", async (t) => {
  const { service, make, shown } = await open(t);
  const endpoint = Object.assign(Object.create(ContactsRpc.prototype), { service: async () => service });
  const [a, b] = [await make("Emil"), await make("Emilio")];
  await endpoint.mergeContacts({ targetContactId: a, sourceContactIds: [b] });
  assert.equal((await shown(a))[0], "Emil");

  const store = new ContactsStateStore({ rpc: async (method, params = {}) => endpoint[method.split(".")[1]](params) });
  const { commands } = contactsComponent(store, () => true);
  store.setExecutor((id, input) => commands.execute(id, input));
  await store.loadInitialData();
  const [c, d] = [await make("Frida"), await make("Friederike")];
  await commands.execute("contacts.contact.merge", { targetContactId: c, sourceContactIds: [d] });
  assert.equal((await shown(c))[0], "Frida");
});
