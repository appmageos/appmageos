// Contacts usage.md, "Changes reach the account" and "Deleted in the account". A People API in memory; no real account.
import test from "node:test";
import assert from "node:assert/strict";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import MicrosoftProvider from "../src/server/accounts/providers/MicrosoftProvider.js";
import { fakeMicrosoft } from "./helpers/fake-microsoft.js";
import { openContacts as open } from "./helpers/contactsWithGoogle.js";

const google = accountProviderRegistry.getProvider("google");
const offline = () => Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
const ada = { names: [{ displayName: "Ada" }], phoneNumbers: [{ value: "+44 20 7946 0001", type: "mobile" }, { value: "+44 20 7946 0002", type: "homeFax" }], organizations: [{ name: "Engines", department: "Mills" }] };
const values = (list) => (list || []).map((item) => item.value ?? item.text ?? item.name);

test("a contact added here is in the account, once, and stays one contact after a sync", async (t) => {
  const { service, people, names, find, sync, send } = await open(t);
  const made = await service.createContact({ displayName: "Grace", phones: [{ value: "+1 555 0100", label: "work" }], emails: ["g@example.org"], organizations: [{ name: "Navy", title: "" }], notes: ["Met in May"] });
  assert.equal(made.change.op, "create");
  await send();
  const there = people.named("Grace");
  assert.deepEqual([values(there.phoneNumbers), there.phoneNumbers[0].type, values(there.emailAddresses), there.organizations[0].title, there.biographies[0].value], [["+1 555 0100"], "work", ["g@example.org"], "", "Met in May"]);
  assert.equal((await find("Grace")).change, undefined);
  await sync(); await sync();
  assert.deepEqual(await names(), ["Grace"]);
  assert.equal((await find("Grace")).id, made.id);
  assert.equal(people.live().length, 1);
});

test("a change keeps what the phone changed meanwhile, and leaves nothing behind here", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  const { resourceName } = people.add(ada);
  await sync();
  const contact = await find("Ada");
  assert.equal(contact.organizations[0].title, "", "no made-up job title");
  // On the phone: another number and an address. Here: the first number corrected, a new name.
  people.change(resourceName, { phoneNumbers: [...ada.phoneNumbers, { value: "+44 20 7946 0003", type: "work" }], emailAddresses: [{ value: "ada@example.org", type: "home" }] });
  await service.updateContact(contact.id, { displayName: "Ada L", phones: [{ value: "+44 20 7946 0999", label: "mobile" }, { value: "+44 20 7946 0002", label: "homeFax" }], organizations: [{ name: "Engines", title: "" }] });
  await send();
  const there = people.people.get(resourceName);
  assert.equal(there.names[0].displayName, "Ada L");
  assert.deepEqual(values(there.phoneNumbers).sort(), ["+44 20 7946 0002", "+44 20 7946 0003", "+44 20 7946 0999"]);
  assert.equal(there.organizations[0].department, "Mills", "what is not shown here is kept");
  assert.deepEqual(values(there.emailAddresses), ["ada@example.org"]);
  assert.equal([...service.storage.rawContacts.values()].filter((raw) => raw.sourceId === "source_local").length, 0);
  // From now on the account's changes arrive.
  people.change(resourceName, { phoneNumbers: [{ value: "+44 20 7946 0111", type: "mobile" }] });
  await sync();
  assert.deepEqual(values((await find("Ada L")).phones), ["+44 20 7946 0111"]);
});

test("a contact changed between reading and writing is read again", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  const { resourceName } = people.add(ada);
  await sync();
  await service.updateContact((await find("Ada")).id, { notes: ["Here"] });
  await send();
  let raced = 0;
  people.fail = (method) => { if (method === "PATCH" && !raced++) people.change(resourceName, { emailAddresses: [{ value: "new@example.org", type: "work" }] }); };
  await service.updateContact((await find("Ada")).id, { displayName: "Ada B" });
  await send();
  assert.deepEqual([people.people.get(resourceName).names[0].displayName, values(people.people.get(resourceName).emailAddresses)], ["Ada B", ["new@example.org"]]);
});

test("offline, changes wait, also over a restart, and are sent once there is a connection", async (t) => {
  const first = await open(t);
  first.people.add(ada); first.people.add({ names: [{ displayName: "Bob" }] });
  await first.sync();
  first.people.fail = () => offline();
  await first.service.updateContact((await first.find("Ada")).id, { displayName: "Ada L" });
  await first.service.createContact({ displayName: "Grace" });
  await first.service.deleteContact((await first.find("Bob")).id);
  await first.send();
  assert.deepEqual(await first.names(), ["Ada L", "Grace"]);
  assert.equal((await first.find("Ada L")).change.code, "OFFLINE");
  await first.service.onServerStop();

  const second = await open(t, { people: first.people, baseDir: first.baseDir });
  assert.deepEqual(await second.names(), ["Ada L", "Grace"]);
  first.people.fail = null;
  await second.send();
  await second.sync();
  assert.deepEqual(first.people.live().map((person) => person.names[0].displayName).sort(), ["Ada L", "Grace"]);
  assert.deepEqual(await second.names(), ["Ada L", "Grace"]);
  assert.equal(second.service.storage.changes.size, 0);
});

test("a contact whose answer was lost is found again, not made twice", async (t) => {
  for (const by of ["retry", "sync"]) {
    const { service, people, names, sync, send, find } = await open(t);
    people.fail = (method) => (method === "POST" ? { lost: true } : null);
    await service.createContact({ displayName: "Grace", phones: ["+1 555 0100"] });
    await send();
    assert.equal(people.live().length, 1);
    // Changed here before it is known: the change must arrive as well.
    await service.updateContact((await find("Grace")).id, { displayName: "Grace H", phones: ["+1 555 0200"] });
    people.fail = null;
    if (by === "sync") for (const change of service.storage.changes.values()) change.nextAt = Date.now() + 60_000;
    if (by === "sync") await sync();
    await send();
    await sync();
    assert.deepEqual([people.live().length, people.live()[0].names[0].displayName, values(people.live()[0].phoneNumbers)], [1, "Grace H", ["+1 555 0200"]], by);
    assert.deepEqual(await names(), ["Grace H"]);
    assert.equal(service.storage.changes.size, 0);
  }
});

test("changed again while the first change is being sent: the last one counts", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  const { resourceName } = people.add(ada);
  await sync();
  const { id } = await find("Ada");
  let again;
  people.fail = (method) => {
    if (method === "PATCH" && !again) again = service.updateContact(id, { displayName: "Ada", phones: [{ value: "+44 20 7946 0001", label: "mobile" }] });
  };
  await service.updateContact(id, { displayName: "Wrong", phones: [{ value: "+44 20 7946 0555", label: "mobile" }] });
  await send(); await again; await send();
  assert.deepEqual([people.people.get(resourceName).names[0].displayName, values(people.people.get(resourceName).phoneNumbers)], ["Ada", ["+44 20 7946 0001"]]);
  assert.deepEqual(values((await find("Ada")).phones), ["+44 20 7946 0001"]);
});

test("deleted here is deleted in the account; a refused deletion shows the contact again and says so", async (t) => {
  const { service, people, names, find, sync, send, notices } = await open(t);
  people.add(ada); people.add({ names: [{ displayName: "Bob" }] });
  await sync();
  await service.deleteContact((await find("Bob")).id);
  await send(); await sync();
  assert.deepEqual([await names(), people.live().length, service.storage.rawContacts.size], [["Ada"], 1, 1]);

  people.fail = (method) => (method === "DELETE" ? Object.assign(new Error("no"), { status: 400 }) : null);
  await service.deleteContact((await find("Ada")).id);
  assert.deepEqual(await names(), []);
  await send();
  const back = await find("Ada");
  assert.deepEqual([values(back.phones).length, back.change.status, back.change.code, back.change.choices], [2, "refused", "DELETE_REFUSED", ["retry", "keep"]]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(notices[0].text, /ada@example\.org did not delete/u);
  await assert.rejects(service.decideChange(back.id, "restore"), { code: "INVALID_COMMAND_INPUT" });
  people.fail = null;
  await service.decideChange(back.id, "retry");
  await send();
  assert.equal(people.live().length, 0);
});

test("a refused change is said and kept here; a new contact that is refused can stay on this computer", async (t) => {
  const { service, people, find, sync, send, names } = await open(t);
  people.fail = (method) => (method === "POST" ? Object.assign(new Error("denied"), { status: 403 }) : null);
  await service.createContact({ displayName: "Grace" });
  await send();
  const grace = await find("Grace");
  assert.deepEqual([grace.change.status, grace.change.code], ["refused", "NOT_ALLOWED"]);
  await service.decideChange(grace.id, "keep");
  await sync();
  assert.deepEqual([await names(), (await find("Grace")).sources[0].sourceId, (await find("Grace")).change], [["Grace"], "source_local", undefined]);
});

test("a sign-in that no longer works: the change waits and says it", async (t) => {
  const { service, send, find } = await open(t, { token: "old" });
  await service.createContact({ displayName: "Grace" });
  await send();
  assert.deepEqual([(await find("Grace")).change.status, (await find("Grace")).change.code], ["waiting", "SIGN_IN"]);
});

test("deleted in the account is gone here, by a sync of changes and by a full one; every page is read", async (t) => {
  const { service, people, names, sync } = await open(t);
  const made = ["Ada", "Bob", "Cy", "Di", "Eve"].map((name) => people.add({ names: [{ displayName: name }] }).resourceName);
  people.others = ["Once", "Twice"].map((name, at) => ({ resourceName: `otherContacts/o${at}`, names: [{ displayName: name }], metadata: {} }));
  await sync();
  assert.deepEqual(await names(), ["Ada", "Bob", "Cy", "Di", "Eve", "Once", "Twice"]);
  const [list] = [...service.storage.contacts.values()].filter((contact) => contact.displayName === "Bob");
  const { id: listId } = await service.createList({ name: "Friends" });
  await service.setListMembership(listId, list.id, true);
  people.remove(made[1]);
  await sync();
  assert.deepEqual(await names(), ["Ada", "Cy", "Di", "Eve", "Once", "Twice"]);
  await service.storage.flushNow();   // a list that still named the contact must not stop the store from writing
  people.remove(made[0]);
  people.minVersion = Infinity;       // the token is too old: everything is read again
  people.others = people.others.slice(1);
  await sync();
  assert.deepEqual(await names(), ["Cy", "Di", "Eve", "Twice"]);
});

test("deleted in the account and changed here: the person is asked, and either answer works", async (t) => {
  for (const choice of ["restore", "delete"]) {
    const { service, people, names, find, sync, send } = await open(t);
    const { resourceName } = people.add(ada);
    await sync();
    people.fail = () => offline();
    await service.updateContact((await find("Ada")).id, { displayName: "Ada L", phones: [{ value: "+44 20 7946 0999", label: "mobile" }] });
    await send();
    people.fail = null;
    people.remove(resourceName);
    await sync(); await sync();
    const asked = await find("Ada L");
    assert.deepEqual([asked.change.status, asked.change.choices], ["ask", ["restore", "delete"]]);
    assert.equal(people.live().length, 0, "nothing is put back without the person");
    await service.decideChange(asked.id, choice);
    await send(); await sync();
    assert.deepEqual(await names(), choice === "restore" ? ["Ada L"] : []);
    assert.deepEqual(people.live().map((person) => values(person.phoneNumbers)), choice === "restore" ? [["+44 20 7946 0999"]] : []);
  }
});

test("a list that does not show a new or changed contact yet undoes nothing", async (t) => {
  const { service, people, names, find, sync, send } = await open(t);
  people.add(ada);
  await sync();
  people.listedUpTo = people.version;
  await service.createContact({ displayName: "Grace" });
  await send();
  people.minVersion = Infinity;
  await sync();
  assert.deepEqual(await names(), ["Ada", "Grace"]);
  assert.equal((await find("Grace")).change, undefined);
});

test("changes made before this version stay on this computer, and the account's other kinds of contact too", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  people.add(ada);
  people.others = [{ resourceName: "otherContacts/o1", names: [{ displayName: "Once" }], metadata: {} }];
  await sync();
  const local = service.outbox.localRecord();
  const raw = [...service.storage.rawContacts.values()].find((item) => item.providerContactId.startsWith("people/"));
  service.outbox.addRow(local.id, { kind: "name", valueText: "Mine" });
  service.storage.aggregationRules.set([local.id, raw.id].sort().join("::"), "force_link");
  await sync();
  assert.ok(await find("Mine"));
  await service.updateContact((await find("Once")).id, { displayName: "Once here" });
  await send();
  assert.deepEqual(people.log.filter((line) => !line.startsWith("GET")), []);
});

test("an account that is taken away leaves a contact that never reached it", async (t) => {
  const { service, people, names } = await open(t);
  people.fail = () => offline();
  await service.createContact({ displayName: "Grace" });
  await service.removeSource("source_g");
  await service.storage.flushNow();
  assert.deepEqual([await names(), service.storage.changes.size], [["Grace"], 0]);
});

test("Microsoft's contacts are read to the last page, with their names", async (t) => {
  const ms = await fakeMicrosoft(), microsoft = ms.connect(new MicrosoftProvider());
  t.after(() => ms.close());
  ms.route("GET", /^me\/contacts$/u, ({ url }) => ({ json: url.searchParams.get("page") ? { value: [{ id: "m2", displayName: "Bob" }] } : { value: [{ id: "m1", displayName: "Ada" }], "@odata.nextLink": `${ms.origin}/v1.0/me/contacts?page=2` } }));
  const { contacts, completeFor } = await microsoft.fetchContacts(ms.credentials());
  assert.deepEqual([contacts.map((contact) => contact.name), completeFor], [["Ada", "Bob"], [""]]);
});

test("every write is told which account it is for: a server's address may be kept there, not in the sign-in", async (t) => {
  const { service, account, find, send } = await open(t);
  const told = [];
  for (const [name, at] of [["createContact", 4], ["updateContact", 4], ["deleteContact", 3]]) {
    const real = google[name].bind(google);
    t.mock.method(google, name, (...args) => { told.push([name, args[at]?.id]); return real(...args); });
  }
  const { id } = await service.createContact({ displayName: "Grace" });
  await send();
  await service.updateContact(id, { displayName: "Grace H" });
  await send();
  await service.deleteContact((await find("Grace H")).id);
  await send();
  assert.deepEqual(told, [["createContact", account.id], ["updateContact", account.id], ["deleteContact", account.id]]);
});

const home = "+44 20 7946 0100";
const family = (people) => ["Mum", "Dad"].map((name) => people.add({ names: [{ displayName: name }], phoneNumbers: [{ value: home, type: "home" }] }).resourceName);

test("two people with one number in one account stay two: renaming or deleting one leaves the other alone", async (t) => {
  const { service, people, names, find, sync, send } = await open(t);
  family(people);
  people.others = [{ resourceName: "otherContacts/o1", names: [{ displayName: "Home" }], phoneNumbers: [{ value: home }], metadata: {} }];
  await sync();
  assert.deepEqual((await names()).filter((name) => name !== "Home"), ["Dad", "Mum"]);
  await service.updateContact((await find("Mum")).id, { displayName: "Mother" });
  await send(); await sync();
  assert.deepEqual(people.live().map((person) => person.names[0].displayName).sort(), ["Dad", "Mother"]);
  await service.deleteContact((await find("Mother")).id);
  await send(); await sync();
  assert.deepEqual([people.live().map((person) => person.names[0].displayName), Boolean(await find("Dad"))], [["Dad"], true]);
});

test("two that were one contact here come apart whole, and the person can still join them", async (t) => {
  const { service, people, all, names, find, sync } = await open(t);
  family(people);
  await sync();
  const [dad, mum] = [await find("Dad"), await find("Mum")];
  service.storage.members = new Map([[dad.id, new Set([...service.storage.members.get(dad.id), ...service.storage.members.get(mum.id)])]]);
  service.storage.contacts.delete(mum.id);   // as an earlier version left it
  await sync();
  assert.deepEqual(await names(), ["Dad", "Mum"]);
  assert.equal(new Set((await all()).map((contact) => contact.id)).size, 2);
  const joined = await service.mergeContacts((await find("Dad")).id, (await find("Mum")).id);
  await sync();
  assert.equal((await all()).length, 1);
  assert.deepEqual(joined.sources.map((source) => source.name).sort(), ["Dad", "Mum"], "the question before deleting can name both");
});

test("a refused deletion brings the contact back as it was, with its lists and favorite mark", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  people.add(ada);
  await sync();
  const { id } = await find("Ada"), { id: listId } = await service.createList({ name: "Friends" });
  await service.setListMembership(listId, id, true);
  await service.setFavorite(id, true);
  people.fail = (method) => (method === "DELETE" ? Object.assign(new Error("no"), { status: 400 }) : null);
  await service.deleteContact(id);
  await send();
  const back = await find("Ada");
  assert.deepEqual([back.id, Boolean(back.starred), (await service.listContacts({ listId })).total], [id, true, 1]);
});

test("a contact whose creation is in doubt is not made again while the account's list may lag", async (t) => {
  const { service, people, sync, send } = await open(t);
  people.add(ada);
  await sync();
  people.listedUpTo = people.version;
  people.fail = (method) => (method === "POST" ? { lost: true } : null);
  await service.createContact({ displayName: "Grace" });
  await send();
  people.fail = null;
  await send();
  assert.equal(people.live().length, 2, "looked for, not made again");
  people.listedUpTo = Infinity;
  await send();
  assert.deepEqual([people.live().length, service.storage.changes.size], [2, 0]);
});

test("the answer to a new contact says where it went, and it can stay on this computer", async (t) => {
  const { CONTACTS_CLI } = await import("../src/server/ai/commands/cli/contacts.js");
  const { service, people, send } = await open(t);
  const params = (args) => CONTACTS_CLI.commands.create.params(args);
  assert.deepEqual((await service.createContact(params({ displayName: "Ada" }))).savedIn, { sourceId: "source_g", onlyThisComputer: false, account: "ada@example.org" });
  assert.deepEqual((await service.createContact(params({ displayName: "Bob", saveTo: "source_local" }))).savedIn, { sourceId: "source_local", onlyThisComputer: true, account: null });
  await send();
  assert.deepEqual(people.live().map((person) => person.names[0].displayName), ["Ada"]);
});

test("a wrong merge is undone: the entry is its own contact again, and a sync doesn't join them", async (t) => {
  const { service, people, names, find, sync } = await open(t);
  people.add(ada);
  people.add({ names: [{ displayName: "Bob" }], phoneNumbers: [{ value: "+44 20 7946 0555", type: "mobile" }] });
  await sync();
  const [first, second] = [await find("Ada"), await find("Bob")];
  const merged = await service.mergeContacts(first.id, second.id);
  assert.equal((await names()).length, 1);
  const bob = merged.sources.find((source) => source.name === "Bob");
  const { contactId, separatedId } = await service.splitContact(merged.id, bob.rawContactId);
  assert.equal(contactId, first.id);
  assert.notEqual(separatedId, first.id);
  await sync();
  assert.deepEqual((await names()).sort(), ["Ada", "Bob"]);
  await assert.rejects(service.splitContact(contactId, "raw-none"), { code: "TARGET_NOT_FOUND" });
  const [only] = (await service.getContact(contactId)).sources;
  await assert.rejects(service.splitContact(contactId, only.rawContactId), { code: "NOTHING_TO_SEPARATE" });
});

test("in a contact joined from two people's entries, a new number goes to the one with the shown name", async (t) => {
  // Entries get random ids; the choice must not depend on them.
  for (const order of Array.from({ length: 8 }, (_, at) => (at % 2 ? ["Ada", "Bob"] : ["Bob", "Ada"]))) {
    const { service, people, find, sync } = await open(t);
    order.forEach((name, at) => people.add({ names: [{ displayName: name }], phoneNumbers: [{ value: `+44 20 7946 011${at}`, type: "mobile" }] }));
    await sync();
    const merged = await service.mergeContacts((await find("Ada")).id, (await find("Bob")).id);
    const shown = merged.displayName, other = shown === "Ada" ? "Bob" : "Ada";
    await service.updateContact(merged.id, { phones: [...merged.phones.map(({ value, label }) => ({ value, label })), { value: "+44 20 7946 0999", label: "home" }] });
    const rows = [...service.outbox.changes.values()].map((change) => [service.outbox._rows([change.rawId]).find((item) => item.kind === "name").valueText, service.outbox.payload(change).set.phone?.some((item) => item.value.endsWith("0999")) || false]);
    assert.deepEqual(rows.filter(([, added]) => added), [[shown, true]], `not to ${other}`);
  }
});

test("a change that can never be sent is said, and one of unknown fault waits; neither holds up the others", async (t) => {
  const { service, people, find, send } = await open(t);
  const make = google.createContact;
  t.after(() => { google.createContact = make; });
  google.createContact = async function (creds, contact, ...rest) {
    if (JSON.stringify(contact).includes("Broken")) throw new TypeError("Cannot read properties of null (reading 'value')");
    if (JSON.stringify(contact).includes("Odd")) throw new Error("something odd");
    return make.call(this, creds, contact, ...rest);
  };
  for (const displayName of ["Broken", "Odd", "Grace"]) await service.createContact({ displayName });
  await send();
  assert.ok(people.named("Grace"), "the last one is in the account");
  assert.deepEqual([(await find("Broken")).change.status, (await find("Broken")).change.code], ["refused", "NOT_SENT"]);
  assert.equal((await find("Odd")).change.status, "waiting");
});

test("a fault nobody knows is said after eight tries; a sign-in page instead of an answer lets the account wait", async (t) => {
  const { service, people, find, send } = await open(t);
  const make = google.createContact;
  t.after(() => { google.createContact = make; });
  let fault = new SyntaxError("Unexpected token '<'"), asked = 0;
  google.createContact = async () => { asked += 1; throw fault; };
  for (const displayName of ["Odd", "Grace"]) await service.createContact({ displayName });
  for (let i = 0; i < 3; i++) await send();
  const before = asked;
  await send();
  assert.equal(asked, before + 1, "the second change isn't even tried");
  fault = new Error("something odd");
  for (let i = 0; i < 7; i++) await send();
  assert.equal((await find("Odd")).change.status, "waiting", "the tries before didn't count");
  await send();
  assert.deepEqual([(await find("Odd")).change.status, (await find("Odd")).change.code], ["refused", "NOT_SENT"]);
  assert.equal(people.named("Odd"), undefined);
});
