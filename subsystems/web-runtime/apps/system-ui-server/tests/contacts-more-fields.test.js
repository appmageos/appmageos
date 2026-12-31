// Contacts usage.md: "Changes reach the account", "Find duplicates". A People API in memory; no real account.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openContacts as open } from "./helpers/contactsWithGoogle.js";
import { renamed } from "../src/server/contacts/googlePerson.js";
import { ContactPhotos } from "../src/server/contacts/ContactPhotos.js";
import { OwnFiles } from "../../user-session-server/src/session/OwnFiles.js";
import { OWN_FILES_HEADER, OWN_FILES_PATH } from "../../user-session-server/src/shared/own-files.js";

const ada = { displayName: "Dr. Ada M. Byron", honorificPrefix: "Dr.", givenName: "Ada", middleName: "M.", familyName: "Byron", phoneticGivenName: "AY-da", phoneticFamilyName: "BY-ron" };
const PIXEL = `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]).toString("base64")}`;

test("a new name changes only the part of the name that was changed", () => {
  const { displayName: _shown, ...parts } = ada;
  const cases = [
    ["Dr. Ada M. Lovelace", { familyName: "Lovelace" }], ["Dr. Ada M. King Byron", null], ["Dr. Grace M. Byron", { givenName: "Grace" }],
    ["Dr. Ada Byron", { middleName: undefined }], ["Ada M. Byron", { honorificPrefix: undefined }], ["Dr. Ada M. de la Cruz", { familyName: "de la Cruz" }],
    ["Prof. Eva K. Byron", { honorificPrefix: "Prof.", givenName: "Eva", middleName: "K." }]
  ];
  for (const [line, change] of cases) {
    const expected = change && JSON.parse(JSON.stringify({ ...parts, ...change }));
    if (expected) assert.deepEqual(renamed(ada, line), expected, line);
  }
  assert.equal(renamed(ada, "Dr. Ada M. King Byron").phoneticFamilyName, "BY-ron", "how it is spoken stays");
  assert.deepEqual(renamed({ displayName: "Ada", givenName: "Ada" }, "Ada Byron"), { givenName: "Ada", familyName: "Byron" });
  assert.deepEqual(renamed({ displayName: "Ada Byron", givenName: "Ada", familyName: "Byron" }, "Ada King Byron"), { givenName: "Ada", middleName: "King", familyName: "Byron" });
  assert.deepEqual(renamed(undefined, "Grace Hopper"), { unstructuredName: "Grace Hopper" });
  assert.deepEqual(renamed({ displayName: "இனியா", givenName: "இனியா" }, "இனியா குமார்"), { givenName: "இனியா", familyName: "குமார்" });
  assert.deepEqual(renamed(ada, "Somebody Else Entirely Now"), { unstructuredName: "Somebody Else Entirely Now", phoneticGivenName: "AY-da", phoneticFamilyName: "BY-ron" });
});

test("a part of a name that holds no word never takes the place of the new name", () => {
  assert.deepEqual(renamed({ displayName: "Ada ,", givenName: "Ada", familyName: "," }, "Grace"), { givenName: "Grace" });
  assert.deepEqual(renamed({ displayName: "Ada , Byron", givenName: "Ada", middleName: ",", familyName: "Byron" }, "Grace Byron"), { givenName: "Grace", familyName: "Byron" });
  assert.deepEqual(renamed({ displayName: ", Byron", givenName: ",", familyName: "Byron" }, "Lovelace"), { familyName: "Lovelace" });
  assert.deepEqual(renamed({ displayName: ",", familyName: "," }, "Grace"), { unstructuredName: "Grace" });
});

test("pictures stay when the service starts with an empty list, and one that is not used goes otherwise", async (t) => {
  for (const empty of [true, false]) {
    const { service } = await open(t);
    const { photoUrl } = await service.createContact({ displayName: "Ada", photo: PIXEL });
    const file = path.join(service.storage.photosDir, path.basename(photoUrl)), old = new Date(Date.now() - 7_200_000);
    fs.utimesSync(file, old, old);
    if (empty) service.storage.contacts.clear();
    service.storage.contactData.clear();
    await service.onServerStart();
    for (let at = 0; at < 100 && fs.existsSync(file); at += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(fs.existsSync(file), empty);
  }
});

test("renamed here, the account keeps title, middle name and pronunciation", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  const { resourceName } = people.add({ names: [ada] });
  await sync();
  await service.updateContact((await find("Dr. Ada M. Byron")).id, { displayName: "Dr. Ada M. Lovelace" });
  await send();
  const [name] = people.people.get(resourceName).names;
  assert.deepEqual([name.honorificPrefix, name.givenName, name.middleName, name.familyName, name.phoneticGivenName], ["Dr.", "Ada", "M.", "Lovelace", "AY-da"]);
  assert.equal((await find("Dr. Ada M. Lovelace")).change, undefined);
});

test("address, website and birthday come from the account and go there", async (t) => {
  const { service, people, find, sync, send } = await open(t);
  const { resourceName } = people.add({ names: [{ displayName: "Ada" }], addresses: [{ streetAddress: "1 Mill Lane", city: "London", type: "home" }, { formattedValue: "2 Works Road", type: "work" }],
    urls: [{ value: "https://ada.example.org/", type: "blog" }], birthdays: [{ date: { year: 1990, month: 5, day: 7 } }] });
  await sync();
  let contact = await find("Ada");
  assert.deepEqual(contact.addresses.map(({ address, label }) => [address, label]), [["1 Mill Lane\nLondon", "home"], ["2 Works Road", "work"]]);
  assert.deepEqual([contact.websites[0].value, contact.websites[0].label, contact.birthday], ["https://ada.example.org/", "blog", "1990-05-07"]);

  await service.updateContact(contact.id, { addresses: [{ address: "1 Mill Lane, London", label: "home" }, { address: "3 New Road\nLeeds", label: "work" }], websites: [], birthday: "--05-08" });
  assert.equal((await find("Ada")).birthday, "--05-08", "shown at once");
  await send();
  const there = people.people.get(resourceName);
  assert.equal(there.addresses[0].streetAddress, "1 Mill Lane", "an address that was not changed keeps its parts");
  assert.deepEqual([there.addresses.length, there.addresses[1].formattedValue, there.urls, there.birthdays], [2, "3 New Road\nLeeds", [], [{ date: { month: 5, day: 8 } }]]);
  assert.equal([...service.storage.rawContacts.values()].filter((raw) => raw.sourceId === "source_local").length, 0, "nothing is left behind here");
  await sync();
  contact = await find("Ada");
  assert.deepEqual([contact.birthday, contact.websites.length], ["--05-08", 0]);
  await service.updateContact(contact.id, { birthday: "" });
  await send();
  assert.deepEqual(people.people.get(resourceName).birthdays, []);
  await assert.rejects(service.updateContact(contact.id, { birthday: "2001-02-30" }), { code: "INVALID_COMMAND_INPUT" });
  await service.createContact({ displayName: "Grace", addresses: ["9 Hill"], websites: ["example.org"], birthday: "1906-12-09" });
  await send();
  const grace = people.named("Grace");
  assert.deepEqual([grace.addresses[0].formattedValue, grace.urls[0].value, grace.birthdays[0].date], ["9 Hill", "example.org", { year: 1906, month: 12, day: 9 }]);
});

test("a contact changed in the account meanwhile is not deleted there without a question", async (t) => {
  for (const answer of ["keep", "delete"]) {
    const { service, people, names, find, sync, send } = await open(t);
    const { resourceName } = people.add({ names: [{ displayName: "Ada" }], phoneNumbers: [{ value: "+44 20 7946 0001" }] });
    const same = people.add({ names: [{ displayName: "Bob" }] });
    await sync();
    people.change(resourceName, { phoneNumbers: [{ value: "+44 20 7946 0999" }] });
    people.change(same.resourceName, { etc: "something Contacts doesn't show" });
    await service.batchDeleteContacts([(await find("Ada")).id, (await find("Bob")).id]);
    await send();
    assert.deepEqual([await names(), people.live().length], [["Ada"], 1], "only the changed one is asked about");
    const contact = await find("Ada");
    assert.deepEqual([contact.change.code, contact.change.choices, contact.phones[0].value], ["CHANGED_THERE", ["keep", "delete"], "+44 20 7946 0999"]);
    await service.decideChange(contact.id, answer);
    await send();
    await sync();
    assert.deepEqual([(await names()).length, people.live().length], answer === "keep" ? [1, 1] : [0, 0], answer);
    assert.equal(service.storage.changes.size, 0);
  }
});

test("a change made here and then the deletion of the same contact ask nothing", async (t) => {
  const { service, people, find, names, sync, send } = await open(t);
  people.add({ names: [{ displayName: "Ada" }] });
  await sync();
  await service.updateContact((await find("Ada")).id, { notes: ["Here"] });
  await send();
  await service.deleteContact((await find("Ada")).id);
  await send();
  assert.deepEqual([await names(), people.live().length], [[], 0]);
});

test("a picture chosen here is a file of ours, reaches the page as data, and never the account", async (t) => {
  const { service, people, find, sync, send, baseDir } = await open(t);
  people.add({ names: [{ displayName: "Ada" }] });
  await sync();
  const { id } = await find("Ada");
  const { photoUrl } = await service.updateContact(id, { photo: PIXEL });
  assert.match(photoUrl, /^\/api\/contacts\/photo\/[0-9a-f]{64}\.png$/u);
  await send();
  assert.equal(people.log.some((line) => line.startsWith("PATCH")), false);

  const dataHome = fs.mkdtempSync(path.join(baseDir, "data-"));
  fs.mkdirSync(path.join(dataHome, "appmage"));
  fs.cpSync(service.storage.sqliteDb.blobsDir, path.join(dataHome, "appmage", "contacts", "blobs"), { recursive: true });
  const files = new OwnFiles({ dataHome });
  const ask = (name, headers = { [OWN_FILES_HEADER]: "1" }) => files.handle(new Request(`http://appmage.local${OWN_FILES_PATH}/contact-photos/${name}`, { headers }));
  const answer = await ask(path.basename(photoUrl));
  assert.deepEqual([answer.status, answer.headers.get("content-type")], [200, "image/png"]);
  await answer.arrayBuffer(); // closes the file
  assert.equal((await ask("..%2F..%2Fcontacts.db")).status, 404);
  assert.equal((await ask(path.basename(photoUrl), {})).status, 403);

  assert.equal((await service.updateContact(id, { photo: "" })).photoUrl, null);
  for (const wrong of ["data:image/svg+xml;base64,PHN2Zz4=", "/etc/hostname", `data:image/png;base64,${Buffer.from("<html>not a picture").toString("base64")}`]) {
    await assert.rejects(service.updateContact(id, { photo: wrong }), { code: "INVALID_COMMAND_INPUT" });
  }
  const photos = new ContactPhotos(service.storage.photosDir), later = Date.now() + 2 * 60 * 60_000;
  await photos.sweep([photoUrl], later);
  assert.equal(fs.readdirSync(service.storage.photosDir).length, 1);
  await photos.sweep([], Date.now());
  assert.equal(fs.readdirSync(service.storage.photosDir).length, 1, "a new one may not be saved with its contact yet");
  await photos.sweep([], later);
  assert.deepEqual(fs.readdirSync(service.storage.photosDir), []);
});

test("duplicates: the same name or one number under names that go together, never two kept apart", async (t) => {
  const { service, people, sync } = await open(t);
  for (const [displayName, value] of [["Ada Byron", "+44 20 7946 0001"], ["Byron, Ada", "+44 20 7946 0002"], ["Grace", "+44 20 7946 0003"], ["Grace Hopper", "+44 20 7946 0003"], ["Mum", "+44 20 7946 0004"], ["Dad", "+44 20 7946 0004"], ["அகிலா குமார்", "+44 20 7946 0005"], ["குமார் அகிலா", "+44 20 7946 0006"]]) {
    people.add({ names: [{ displayName }], phoneNumbers: [{ value }] });
  }
  await sync();
  const found = async () => (await service.findDuplicates()).groups.map(({ reason, contacts }) => [reason, ...contacts.map((contact) => contact.displayName).sort()]);
  assert.deepEqual(await found(), [["name", "Ada Byron", "Byron, Ada"], ["name", "அகிலா குமார்", "குமார் அகிலா"], ["phone", "Grace", "Grace Hopper"]]);
  const { groups } = await service.findDuplicates();
  await service.keepApart(groups[0].contacts.map((contact) => contact.id));
  await service.mergeContacts(groups[2].contacts[0].id, groups[2].contacts[1].id);
  await sync();
  assert.deepEqual(await found(), [["name", "அகிலா குமார்", "குமார் அகிலா"]]);
  assert.equal(service.storage.contacts.size, 7);
});
