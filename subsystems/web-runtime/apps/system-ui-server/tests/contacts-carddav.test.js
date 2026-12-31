// Contacts usage.md, "CardDAV and Nextcloud", "Changes reach the account" and "Deleted in the account". Real service, storage and provider;
// the server is one on this computer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";
import { ContactsAggregationEngine } from "../src/server/contacts/ContactsAggregationEngine.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { VcardDocument } from "../src/server/accounts/contacts/vcardDocument.js";
import { DavClient } from "../src/server/accounts/dav/DavClient.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import { carddavServer, vcard } from "./helpers/carddav-server.js";

const ada = vcard("UID:ada", "FN:Dr. Ada Lovelace", "N:Lovelace;Ada;;Dr.;", "item1.TEL;TYPE=CELL,VOICE:+44 20 7946 0001", "item1.X-ABLabel:Boat", "TEL;TYPE=HOME;TYPE=FAX:+44 20 7946 0002", "EMAIL;TYPE=INTERNET,HOME:ada@example.org", "ORG:Engines;Mills", "TITLE:Countess", "BDAY:1815-12-10", "X-OWN;X-PARAM=\"a;b\":kept", "NOTE:One\\, two\\nthree");
const values = (list) => (list || []).map((item) => item.value ?? item.text ?? item.name);

async function open(t, { providerId = "caldav-carddav", dav = null, baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-dav-")), ...options } = {}) {
  const own = dav || await carddavServer(options);
  const account = { id: "d", providerId, label: "me", health: "connected", services: {} }, services = {
    UserAccountService: { getAccount: (id) => (id === "d" ? account : null), listAccounts: () => [account], getCredentials: async () => own.credentials, storeCredentials: async () => {} },
    OSNotificationService: { addNotification: async () => {} } };
  const service = new UnifiedContactsService({ io: { emit() {} }, getService: async (name) => services[name] || null });
  service.storage = new ContactsStorage({ baseDir });
  await service.storage.init();
  ContactsAggregationEngine.reaggregate(service.storage); // as initialize() does
  t.after(async () => { await service.onServerStop().catch(() => {}); await own.close(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  const all = async () => (await service.listContacts()).contacts;
  return { service, dav: own, baseDir, all, names: async () => (await all()).map((contact) => contact.displayName).sort(), find: async (name) => (await all()).find((contact) => contact.displayName === name),
    sync: async () => { const result = await service.syncSource("d", { force: true }); assert.equal(result.success, true, result.error); }, send: () => service.outbox.flush({ now: true }) };
}

for (const lists of [true, false]) test(`contacts come, change and go with the server, ${lists ? "by its list of changes" : "by comparing versions"}`, async (t) => {
  const { dav, names, find, sync } = await open(t, { lists });
  dav.put("ada", ada); dav.put("bob", vcard("UID:bob", "N:Builder;Bob;;;", "FN:")); dav.put("friends", vcard("UID:f", "FN:Friends", "N:Friends;;;;", "X-ADDRESSBOOKSERVER-KIND:group"));
  dav.put(`${dav.shared}eve@home.vcf`, vcard("UID:eve", "FN:Eve", "N:Eve;;;;"));
  await sync();
  assert.deepEqual(await names(), ["Bob Builder", "Dr. Ada Lovelace", "Eve"]);
  const { phones, emails, organizations, notes } = await find("Dr. Ada Lovelace");
  assert.deepEqual([phones.map((item) => [item.value, item.label]), emails.map((item) => item.label), organizations.map((item) => [item.name, item.title]), values(notes)],
    [[["+44 20 7946 0001", "Boat"], ["+44 20 7946 0002", "homeFax"]], ["personal"], [["Engines", "Countess"]], ["One, two\nthree"]]);
  dav.put("bob", null); dav.put("ada", ada.replace("0001", "0009")); dav.put("cid", vcard("UID:cid", "FN:Cid", "N:;Cid;;;"));
  dav.requests.length = 0;
  await sync();
  assert.deepEqual([await names(), values((await find("Dr. Ada Lovelace")).phones)[0]], [["Cid", "Dr. Ada Lovelace", "Eve"], "+44 20 7946 0009"]);
  assert.ok(!dav.requests.some((item) => /\/eve/u.test(item.text)), "what didn't change isn't read again");
});

test("an address book whose list of changes never ends doesn't stop the others, and keeps what is here", async (t) => {
  const { dav, names, sync, service } = await open(t);
  const eve = dav.put(`${dav.shared}eve.vcf`, vcard("UID:eve", "FN:Eve", "N:Eve;;;;")); await sync();
  let page = 0;
  const endless = (only) => ({ path: place, text }) => (text.includes("sync-collection") && (!only || place === only) ? { status: 207, type: "application/xml",
    body: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${place}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response><d:sync-token>t/${page += 1}</d:sync-token></d:multistatus>` } : null);
  dav.answer = endless(dav.shared);
  dav.put(eve, null); dav.put("ada", ada); await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace", "Eve"]);
  dav.answer = endless(); assert.equal((await service.syncSource("d", { force: true })).success, false, "with none left to read, the account says so");
  dav.answer = null; await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
});

test("a forgotten sync mark reads everything again, and what was deleted meanwhile goes", async (t) => {
  const { dav, names, sync } = await open(t);
  dav.put("ada", ada); dav.put("bob", vcard("UID:bob", "FN:Bob", "N:;Bob;;;"));
  await sync();
  dav.put("bob", null); dav.oldest = Infinity;
  await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
});

test("a change made here keeps everything else on the card, and what others changed meanwhile", async (t) => {
  const { service, dav, find, sync, send } = await open(t);
  dav.put("ada", ada); await sync();
  const contact = await find("Dr. Ada Lovelace");
  dav.put("ada", ada.replace("BDAY:", "URL:https://example.org\r\nBDAY:"));
  let raced = 0;
  dav.answer = ({ method }) => { if (method === "PUT" && !raced++) dav.put("ada", dav.text("ada").replace("Mills", "Mills;Cards")); };
  await service.updateContact(contact.id, { displayName: "Dr. Ada King Lovelace", phones: [{ value: "+44 20 7946 0001", label: "work" }, { value: "+44 20 7946 0003", label: "Ferry" }], emails: [{ value: "ada@example.org", label: "work" }], organizations: [{ name: "Engines", title: "Boss" }], notes: ["One, two\nthree"] });
  await send();
  const text = dav.text("ada"), has = (line) => assert.ok(text.includes(`\r\n${line}\r\n`), `${line} in ${text}`);
  for (const line of ["UID:ada", "FN:Dr. Ada King Lovelace", "N:Lovelace;Ada King;;Dr.;", "ORG:Engines;Mills;Cards", "TITLE:Boss", "BDAY:1815-12-10", "URL:https://example.org", "X-OWN;X-PARAM=\"a;b\":kept", "NOTE:One\\, two\\nthree"]) has(line);
  assert.ok(!text.includes("0002") && !text.includes("Boat"), text);
  await sync();
  const now = await find("Dr. Ada King Lovelace");
  assert.deepEqual([now.phones.map((item) => [item.value, item.label]), now.emails[0].label, now.change, now.id], [[["+44 20 7946 0001", "work"], ["+44 20 7946 0003", "Ferry"]], "work", undefined, contact.id]);
  assert.equal([...service.storage.rawContacts.values()].filter((raw) => raw.sourceId === "source_local").length, 0, "nothing is left over here");
});

for (const renames of [false, true]) test(`a contact made here is at the server once, also when the answer was lost${renames ? ", and the server gives names of its own" : ""}`, async (t) => {
  const { service, dav, names, sync, send } = await open(t);
  dav.renames = renames;
  let lost = 0;
  dav.answer = ({ method }) => (method === "PUT" && !lost++ ? "lose" : null);
  await service.createContact({ sourceId: "source_d", displayName: "Grace Hopper", phones: [{ value: "+1 555 0100", label: "work" }], emails: ["g@example.org"], organizations: [{ name: "Navy; Yard", title: "" }], notes: ["Met in May"] });
  await send();
  assert.equal(dav.cards.size, 1);
  await send(); await sync(); await sync();
  assert.deepEqual([await names(), dav.cards.size, service.storage.changes.size], [["Grace Hopper"], 1, 0]);
  for (const line of ["VERSION:3.0", "N:Hopper;Grace;;;", "TEL;TYPE=WORK:+1 555 0100", "ORG:Navy\\; Yard", "NOTE:Met in May"]) assert.ok([...dav.cards.values()][0].text.includes(`\r\n${line}\r\n`), line);
});

test("offline, changes wait, also over a restart; deleted here is deleted there", async (t) => {
  const { service, dav, baseDir, find, sync, send } = await open(t);
  dav.put("ada", ada); dav.put("bob", vcard("UID:bob", "FN:Bob", "N:;Bob;;;")); await sync();
  await dav.down();
  await service.updateContact((await find("Bob")).id, { displayName: "Bobby" });
  await service.deleteContact((await find("Dr. Ada Lovelace")).id);
  await send();
  assert.equal(service.storage.changes.size, 2);
  await service.onServerStop();
  await dav.back();
  const again = await open(t, { dav, baseDir });
  assert.deepEqual(await again.names(), ["Bobby"]);
  await again.send(); await again.sync();
  assert.deepEqual([await again.names(), dav.cards.size, again.service.storage.changes.size], [["Bobby"], 1, 0]);
  assert.match(dav.text("bob"), /\r\nFN:Bobby\r\n/u);
});

test("deleted there and changed here: the person is asked, and it can be put back", async (t) => {
  const { service, dav, names, find, sync, send } = await open(t);
  dav.put("ada", ada); await sync();
  await service.updateContact((await find("Dr. Ada Lovelace")).id, { displayName: "Ada" });
  dav.put("ada", null);
  await send();
  const [change] = service.storage.changes.values();
  assert.equal(change.code, "DELETED_THERE");
  service.outbox.decide(change, "restore");
  await send(); await sync();
  assert.deepEqual([await names(), dav.cards.size], [["Ada"], 1]);
});

test("an address book that may only be read takes no changes; when it may be written, or is gone, the contacts follow", async (t) => {
  const { service, dav, all, names, sync } = await open(t);
  const provider = accountProviderRegistry.getProvider("caldav-carddav");
  for (const name of ["Ann", "Ben", "Cid"]) dav.put(name, vcard(`UID:${name}`, `FN:${name}`, `N:;${name};;;`));
  dav.put(`${dav.shared}eve.vcf`, vcard("UID:eve", "FN:Eve", "N:;Eve;;;")); await sync();
  const id = () => [...service.storage.rawContacts.values()].find((raw) => !raw.deletedAt && raw.providerContactId.includes("eve")).providerContactId;
  assert.equal(provider.canWriteContact(id()), false);
  dav.answer = ({ path: place, method }) => (place === dav.shared && method === "REPORT" ? { status: 403 } : null);
  await sync();
  assert.deepEqual(await names(), ["Ann", "Ben", "Cid", "Eve"], "not readable for a while takes nothing away");
  dav.answer = null; dav.sharedMay = ["read", "write"]; await sync();
  assert.deepEqual([provider.canWriteContact(id()), (await all()).length], [true, 4]);
  dav.hidden = true; await sync();
  assert.deepEqual(await names(), ["Ann", "Ben", "Cid", "Eve"], "left out of the list, but still there");
  dav.answer = ({ path: place }) => (place.startsWith(dav.shared) ? { status: 403 } : null); await sync();
  assert.deepEqual(await names(), ["Ann", "Ben", "Cid"]);
});

test("a card or an answer that isn't whole, and a server that lists nothing, delete nothing", async (t) => {
  const { service, dav, names, sync } = await open(t, { lists: false }), all = ["Ann", "Ben", "Cid", "Dr. Ada Lovelace"];
  for (const name of all.slice(0, 3)) dav.put(name, vcard(`UID:${name}`, `FN:${name}`, `N:;${name};;;`));
  dav.put("ada", ada); await sync();
  dav.put("ada", ada.slice(0, 60)); await sync();
  assert.deepEqual(await names(), all, "a card cut off at the server");
  dav.answer = ({ path: place, method }) => (method === "PROPFIND" && place === dav.own ? { status: 207, type: "application/xml", body: "<d:multistatus xmlns:d=\"DAV:\"><d:response>" } : null);
  assert.equal((await service.syncSource("d", { force: true })).success, false);
  dav.answer = ({ path: place, method }) => (method === "PROPFIND" && place === dav.own ? { status: 207, type: "application/xml", body: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${dav.own}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>` } : null);
  await sync();
  assert.deepEqual(await names(), all, "asked for each one, the server still has them");
  dav.answer = null; dav.cards.clear(); await sync();
  assert.deepEqual([await names(), (await service.listSources()).flatMap((source) => (source.questions || []).map((item) => [item.kind, item.count]))], [all, [["gone-there", 4]]]);
});

test("another person's sign-in at the same server takes nothing away", async (t) => {
  const { service, dav, names } = await open(t);
  dav.put("ada", ada); assert.equal((await service.syncSource("d", { force: true })).success, true);
  dav.answer = ({ path: place }) => (place === "/dav/" ? { status: 207, type: "application/xml", body: "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/dav/principals/you/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>" } : null);
  dav.login = dav.credentials.username = "you"; dav.put("ada", null);
  await service.syncSource("d", { force: true });
  assert.deepEqual([await names(), (await service.listSources()).flatMap((source) => (source.questions || []).map((item) => item.kind))], [["Dr. Ada Lovelace"], ["other-account"]]);
});

test("a refusal and a wrong password are told apart; an address without contacts says so", async (t) => {
  const { service, dav, find, sync, send } = await open(t);
  dav.put("ada", ada); await sync();
  await service.updateContact((await find("Dr. Ada Lovelace")).id, { displayName: "Ada" });
  const change = () => [...service.storage.changes.values()][0].code;
  for (const [status, code] of [[401, "SIGN_IN"], [503, "TEMPORARY"], [403, "NOT_ALLOWED"]]) { dav.answer = ({ method }) => (method === "PUT" ? { status } : null); await send(); assert.equal(change(), code); }
  dav.answer = ({ method }) => (method === "PROPFIND" ? { status: 404 } : null);
  const checked = await accountProviderRegistry.getProvider("caldav-carddav").verifyConnection({ services: { calendar: { enabled: false } } }, dav.credentials);
  assert.deepEqual([checked.services.contacts.healthy, checked.services.contacts.error], [false, "No contacts were found at this address"]);
  assert.equal((await service.syncSource("d", { force: true })).success, false);
});

test("a server that takes no plain password", async (t) => {
  const { service, dav, names, sync, send, find } = await open(t, { digest: true });
  dav.put("ada", ada); await sync();
  await service.updateContact((await find("Dr. Ada Lovelace")).id, { displayName: "Ada" });
  await send(); await sync();
  assert.deepEqual([await names(), service.storage.changes.size], [["Ada"], 0]);
  assert.match(dav.text("ada"), /\r\nFN:Ada\r\n/u);
  dav.credentials.password = "wrong";
  assert.equal((await service.syncSource("d", { force: true })).success, false);
});

test("Nextcloud's contacts are found below its address", async (t) => {
  const { dav, sync } = await open(t, { providerId: "nextcloud" });
  dav.answer = ({ path: place }) => (place === "/remote.php/dav/" ? { status: 301, headers: { Location: "/dav/" } } : null);
  await sync();
  assert.ok(dav.requests.some((item) => item.path === dav.own));
});

test("cards of other programs: 4.0, 2.1, pictures, companies in groups", () => {
  const read = (...lines) => VcardDocument.parse(vcard(...lines)).toContact("/x.vcf", null);
  const four = read("VERSION:4.0", "UID:urn:uuid:4f", "FN:Jo", "TEL;VALUE=uri;TYPE=\"voice,home\":tel:+1-555-0101;ext=5", "TEL;PREF=1;TYPE=cell:+1 555 0102", "PHOTO:data:image/png;base64,iVBORw0KGgo=", "a.ORG:One", "b.ORG:Two", "b.TITLE:Second");
  assert.deepEqual([four.clientId, four.phones, four.photoUrl, four.organizations], ["4f", [{ value: "+1 555 0102", label: "mobile" }, { value: "+1-555-0101", label: "home" }], "data:image/png;base64,iVBORw0KGgo=", [{ name: "One", title: "" }, { name: "Two", title: "Second" }]]);
  const old = read("VERSION:2.1", "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=\r\n=B6rg;;;", "TEL;WORK;VOICE:0301", "PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ");
  assert.deepEqual([old.name, old.phones, old.photoUrl], ["Jörg Müller", [{ value: "0301", label: "work" }], "data:image/jpeg;base64,/9j/4AAQ"]);
  assert.equal(read("VERSION:2.1", "N;CHARSET=ISO-8859-1;ENCODING=QUOTED-PRINTABLE:M=FCller;J=F6rg").name, "Jörg Müller");
  assert.equal(read("N:Doe\\; Jr;Jo\\\\;;;").name, "Jo\\ Doe; Jr");
  assert.equal(read("FN:X", "PHOTO;VALUE=uri:http://example.org/x.png").photoUrl, null, "a picture isn't asked for without encryption");
  assert.equal(VcardDocument.parse("nonsense"), null);
});

test("one card that can't be read stops neither the others nor the account, and is asked for again", async (t) => {
  const { dav, names, sync, find } = await open(t), bad = vcard("VERSION:4.0", "UID:bad", "FN:Cid", "TEL;VALUE=uri:tel:%zz-1");
  dav.put("ann", vcard("UID:ann", "FN:Ann", "N:;Ann;;;")); dav.put("bad", bad); dav.put("ben", vcard("UID:ben", "FN:Ben", "N:;Ben;;;"));
  await sync();
  assert.deepEqual([await names(), values((await find("Cid")).phones)], [["Ann", "Ben", "Cid"], ["%zz-1"]]);
  dav.put("bad", ada.slice(0, 60)); await sync();
  assert.deepEqual(await names(), ["Ann", "Ben", "Cid"]);
  dav.cards.get(`${dav.own}bad.vcf`).text = vcard("UID:bad", "FN:Cid Two", "N:Two;Cid;;;"); // whole again, and the server's list of changes doesn't say so
  await sync();
  assert.deepEqual(await names(), ["Ann", "Ben", "Cid Two"]);
  dav.requests.length = 0; await sync();
  assert.ok(!dav.requests.some((item) => item.text.includes("addressbook-multiget")), "what was read isn't asked for again");
});

test("a list of changes without an end fails, and deletes nothing", async (t) => {
  const { service, dav, names, sync } = await open(t);
  dav.put("ada", ada); await sync();
  let mark = 0;
  dav.answer = ({ path: place, text }) => (text.includes("sync-collection") ? { status: 207, type: "application/xml", body: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${place}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response><d:sync-token>m${mark += 1}</d:sync-token></d:multistatus>` } : null);
  assert.equal((await service.syncSource("d", { force: true })).success, false);
  assert.deepEqual([await names(), mark], [["Dr. Ada Lovelace"], 2000], "each of the two address books up to the limit");
});

for (const when of ["before it is deleted here", "between the reading and the deleting"]) test(`changed there ${when}: it is not deleted unasked`, async (t) => {
  const { service, dav, names, find, sync, send } = await open(t);
  dav.put("ada", ada); await sync();
  const change = () => dav.put("ada", dav.text("ada").replace("0001", "0009"));
  let raced = 0;
  if (when.startsWith("before")) change(); else dav.answer = ({ method }) => { if (method === "DELETE" && !raced++) change(); };
  await service.deleteContact((await find("Dr. Ada Lovelace")).id);
  await send();
  const [asked] = service.storage.changes.values();
  assert.deepEqual([asked?.code, dav.cards.size, await names(), values((await find("Dr. Ada Lovelace"))?.phones)[0]], ["CHANGED_THERE", 1, ["Dr. Ada Lovelace"], "+44 20 7946 0009"]);
  await service.decideChange((await find("Dr. Ada Lovelace")).id, "delete");
  await send();
  assert.deepEqual([dav.cards.size, await names(), service.storage.changes.size], [0, [], 0]);
});

test("changed there in something Contacts doesn't show: it is deleted as asked", async (t) => {
  const { service, dav, names, find, sync, send } = await open(t);
  dav.put("ada", ada); await sync();
  let raced = 0;
  dav.answer = ({ method }) => { if (method === "DELETE" && !raced++) dav.put("ada", dav.text("ada").replace("kept", "other")); };
  await service.deleteContact((await find("Dr. Ada Lovelace")).id);
  await send();
  assert.deepEqual([dav.cards.size, await names(), service.storage.changes.size, raced], [0, [], 0, 2]);
});

test("address, website and birthday come from the card and go to it", async (t) => {
  const { service, dav, find, sync, send } = await open(t);
  dav.put("ada", vcard("UID:ada", "FN:Ada", "N:;Ada;;;", "item1.ADR;TYPE=HOME:;;1 Mill Lane;London;;N1;UK", "item1.X-ABADR:gb", "ADR;TYPE=WORK:;;2 Works Road;Leeds;;;", "URL:https://ada.example.org/a", "BDAY;X-APPLE-OMIT-YEAR=1604:1604-05-07")); await sync();
  const contact = await find("Ada"), places = (item) => item.addresses.map(({ address, label }) => [address, label]);
  assert.deepEqual([places(contact), values(contact.websites), contact.birthday], [[["1 Mill Lane\nLondon\nN1\nUK", "home"], ["2 Works Road\nLeeds", "work"]], ["https://ada.example.org/a"], "--05-07"]);
  await service.updateContact(contact.id, { addresses: [{ address: "2 Works Road, Leeds", label: "work" }, { address: "3 New; Road\nYork", label: "home" }], websites: [{ value: "https://new.example.org/x,y", label: "work" }], birthday: "1990-05-08" });
  await send();
  const text = dav.text("ada");
  for (const line of ["ADR;TYPE=WORK:;;2 Works Road;Leeds;;;", "ADR;TYPE=HOME:;;3 New\\; Road\\nYork;;;;", "URL;TYPE=WORK:https://new.example.org/x,y", "BDAY:1990-05-08"]) assert.ok(text.includes(`\r\n${line}\r\n`), `${line} in ${text}`);
  assert.ok(!/Mill|ada\.example|ABADR/u.test(text), text);
  await sync();
  const now = await find("Ada");
  assert.deepEqual([places(now).map(([address]) => address).sort(), values(now.websites), now.birthday, now.change], [["2 Works Road\nLeeds", "3 New; Road\nYork"], ["https://new.example.org/x,y"], "1990-05-08", undefined]);
  assert.equal([...service.storage.rawContacts.values()].filter((raw) => raw.sourceId === "source_local").length, 0, "nothing is left over here");
  await service.updateContact(now.id, { addresses: [], websites: [], birthday: "" });
  await send();
  assert.ok(!/ADR|URL|BDAY/u.test(dav.text("ada")), dav.text("ada"));
});

test("birthdays as other programs write them", () => {
  const born = (...lines) => VcardDocument.parse(vcard(...lines, "FN:X")).toContact("/x.vcf", null).birthday;
  assert.deepEqual([born("BDAY:18151210"), born("BDAY:1815-12-10T00:00:00Z"), born("VERSION:4.0", "BDAY:--1210"), born("VERSION:4.0", "BDAY;VALUE=text:circa 1800"), born("BDAY:1815-13-10")], ["1815-12-10", "1815-12-10", "--12-10", null, null]);
  const written = (version, value) => { const card = VcardDocument.parse(vcard(`VERSION:${version}`, "UID:x", "FN:X", "N:X;;;;")); card.apply({ set: { birthday: [{ value }] } }); return /BDAY.*/u.exec(card.toString())[0]; };
  assert.deepEqual([written("4.0", "--12-10"), written("4.0", "1815-12-10"), written("3.0", "--12-10")], ["BDAY:--1210", "BDAY:18151210", "BDAY;X-APPLE-OMIT-YEAR=1604:1604-12-10"]);
});

test("a picture at an address is asked for from the account's own server only", async (t) => {
  const { dav, find, sync } = await open(t), own = dav.credentials.serverUrl.replace("http:", "https:");
  dav.put("ann", vcard("UID:ann", "FN:Ann", "N:;Ann;;;", "PHOTO;VALUE=uri:https://elsewhere.example.org/seen.png")); dav.put("ben", vcard("UID:ben", "FN:Ben", "N:;Ben;;;", `PHOTO;VALUE=uri:${own}/ben.png`));
  await sync();
  assert.deepEqual([(await find("Ann")).photoUrl, (await find("Ben")).photoUrl], [null, `${own}/ben.png`]);
});

/** How many requests carried the account's password as it is. */
const plainSent = (dav) => dav.requests.filter((item) => Buffer.from((item.headers.authorization || "").replace(/^Basic /u, ""), "base64").toString().includes(dav.credentials.password)).length;

test("without encryption the password isn't sent to a server that takes it another way", async (t) => {
  const { dav, names, sync } = await open(t, { digest: true });
  dav.put("ada", ada); await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
  assert.equal(plainSent(dav), 0);
});

for (const [what, first] of [["sends the first address on", { status: 301, headers: { Location: "/dav/" } }], ["has nothing at the first address", { status: 404 }], ["answers the first address without a sign-in", { status: 207, type: "application/xml", body: "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>" }]]) {
  test(`without encryption no plain password leaves when the server ${what}`, async (t) => {
    const { dav, names, sync } = await open(t, { digest: true });
    let planned = 0;
    dav.toAnybody = true;
    dav.answer = () => ((planned += 1) === 1 ? first : null);
    dav.put("ada", ada); await sync();
    assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
    assert.equal(plainSent(dav), 0);
  });
}

test("a server that takes a plain password is asked once, then gets it", async (t) => {
  const { dav, names, sync } = await open(t);
  dav.put("ada", ada); await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
  assert.equal(dav.requests[0].headers.authorization, undefined);
  assert.ok(dav.requests.filter((item) => !item.headers.authorization).length <= 2, "one question for each client");
});

const REFUSES = { "403": () => ({ status: 403 }), "404": () => ({ status: 404 }), "a shortened list": ({ method, path: place, multi, book }) => {
  if (method !== "PROPFIND" || place.includes("addressbooks/me/team") || place.includes("addressbooks/me/contacts")) return multi();
  if (place === "/dav/addressbooks/me/") return multi(book("/dav/addressbooks/me/team/", ["read"]));
  return multi(`<d:response><d:href>${place}</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/dav/principals/me/</d:href></d:current-user-principal><card:addressbook-home-set><d:href>/dav/addressbooks/me/</d:href></card:addressbook-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
} };
for (const digest of [false, true]) for (const [what, stranger] of Object.entries(REFUSES)) {
  test(`without encryption a server that gives a stranger ${what} is signed in to (${digest ? "digest" : "plain"})`, async (t) => {
    const { dav, names, sync } = await open(t, { digest });
    dav.stranger = stranger;
    dav.put("ada", ada); await sync();
    assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
    if (digest) assert.equal(plainSent(dav), 0);
  });
}

test("without encryption a list for strangers is never taken as the whole one while the server is overloaded", async (t) => {
  const { service, dav, names, sync } = await open(t);
  dav.put("ada", ada); await sync();
  dav.stranger = REFUSES["a shortened list"];
  for (const status of [503, 429]) {
    dav.answer = ({ headers }) => (Buffer.from((headers.authorization || "").slice(6), "base64").toString().startsWith("anonymous:") ? { status } : null);
    assert.equal((await service.syncSource("d", { force: true })).success, false, String(status));
    assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
  }
  dav.answer = null; await sync();
  assert.deepEqual(await names(), ["Dr. Ada Lovelace"]);
});

test("without encryption several requests at once in one folder all wait for the server's question, and one that failed is asked again", async (t) => {
  const { dav } = await open(t), whole = { status: 207, type: "application/xml", body: "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>" };
  dav.stranger = () => whole;
  let busy = 1;
  dav.answer = ({ headers }) => (busy-- > 0 && headers.authorization ? { status: 503 } : null);
  const client = new DavClient(dav.credentials), ask = (path) => client.request("PROPFIND", path, { headers: { Depth: "1" } });
  await assert.rejects(ask("/dav/addressbooks/me/"), { status: 503 });
  const answers = await Promise.all([ask("/dav/addressbooks/me/"), ask("/dav/addressbooks/me/contacts"), ask("/dav/addressbooks/me/team")].map((one) => one.catch((error) => error)));
  assert.match(answers[0].text, /contacts/u);
  const anonymous = dav.requests.filter((item) => item.path !== "/dav/addressbooks/me/" && !item.headers.authorization).length;
  const signedIn = dav.requests.filter((item) => item.path !== "/dav/addressbooks/me/" && plainSent({ requests: [item], credentials: dav.credentials })).length;
  assert.deepEqual([anonymous, signedIn], [2, 2]);
});

test("without encryption a server that never asks for a sign-in, or asks for one this computer doesn't know, gets no password", async (t) => {
  for (const reply of [{ status: 403 }, { status: 404 }, { status: 401 }, { status: 401, headers: { "WWW-Authenticate": "Negotiate" } }]) {
    const { service, dav } = await open(t);
    dav.toAnybody = true; dav.answer = () => reply;
    assert.equal((await service.syncSource("d", { force: true })).success, false);
    assert.ok(dav.requests.length > 0);
    assert.equal(plainSent(dav), 0, JSON.stringify(reply));
  }
});
