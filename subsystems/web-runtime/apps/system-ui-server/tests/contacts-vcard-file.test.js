// Contacts usage.md, "Contacts in a file". The real service and files; one Google account in memory, no real one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openContacts } from "./helpers/contactsWithGoogle.js";
import { newContacts, readVcardFile } from "../src/server/contacts/vcardFile.js";
import { ownPath } from "../src/server/helpers/own-path.js";

const PIXEL = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]).toString("base64");
const card = (...lines) => ["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD", ""].join("\r\n");
const ADA = card("FN:Ada Byron", "N:Byron;Ada;;;", "TEL;TYPE=CELL:+44 20 7946 0001", "EMAIL;TYPE=INTERNET,WORK:ada@example.org", "ORG:Engines Ltd;Research", "TITLE:Analyst", "ADR;TYPE=HOME:;;1 Mill Lane;London;;;UK",
  "URL:https://ada.example.org/", "BDAY:1990-05-07", "NOTE:Likes tea\\, and maths\\nand engines", `PHOTO;ENCODING=b;TYPE=PNG:${PIXEL}`);
const GRACE = card("FN:Grace", "TEL:+44 20 7946 0002");
const local = { sourceId: "source_local" };

async function place(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "contacts-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: async (name, content) => { const at = path.join(dir, name); await writeFile(at, content); return at; } };
}
const shown = ({ displayName, phones, emails, organizations, addresses, websites, birthday, notes }) => ({ displayName, phones: phones.map((p) => [p.value, p.label]), emails: emails.map((e) => [e.value, e.label]),
  organizations: organizations.map((o) => [o.name, o.title]), addresses: addresses.map((a) => [a.address, a.label]), websites: websites.map((w) => w.value), birthday, notes: notes.map((n) => n.text) });

test("a file is looked into without a change, then imported whole; the same file again adds nobody", async (t) => {
  const { service, names, find, people } = await openContacts(t), { file } = await place(t);
  const at = await file("a.vcf", ADA + GRACE + GRACE);
  assert.deepEqual(await service.readVcards(at), { found: 3, new: 2, known: 1, unread: 0, names: ["Ada Byron", "Grace"] });
  assert.deepEqual(await names(), []);
  const done = await service.importVcards(at, local);
  assert.deepEqual(done, { added: 2, known: 1, unread: 0, savedIn: { sourceId: "source_local", onlyThisComputer: true, account: null } });
  const ada = await find("Ada Byron");
  assert.deepEqual(shown(ada), { displayName: "Ada Byron", phones: [["+44 20 7946 0001", "mobile"]], emails: [["ada@example.org", "work"]], organizations: [["Engines Ltd", "Analyst"]],
    addresses: [["1 Mill Lane\nLondon\nUK", "home"]], websites: ["https://ada.example.org/"], birthday: "1990-05-07", notes: ["Likes tea, and maths\nand engines"] });
  assert.match(ada.photoUrl, /^\/api\/contacts\/photo\/[0-9a-f]{64}\.png$/u);
  assert.deepEqual([(await service.importVcards(at, local)).added, (await names()).length, people.live().length], [0, 2, 0]);
});

test("a card with something new about a known person isn't dropped, and one joined under another name stays known", async (t) => {
  const { service, all } = await openContacts(t), { file } = await place(t);
  await service.importVcards(await file("a.vcf", GRACE), local);
  const more = await file("b.vcf", card("FN:Grace", "TEL:+44 20 7946 0002", "EMAIL:grace@example.org"));
  assert.equal((await service.importVcards(more, local)).added, 1);
  assert.equal((await all()).filter((contact) => contact.phones.length && contact.emails.some((e) => e.value === "grace@example.org")).length, 1);
  const other = await file("c.vcf", card("FN:G. Hopper", "TEL:+44 20 7946 0002"));
  await service.importVcards(other, local);
  assert.equal((await service.readVcards(other)).new, 0);
});

test("what can't be read is counted and left out; the others come", async (t) => {
  const { service, names, find } = await openContacts(t), { file } = await place(t);
  const at = await file("mixed.vcf", `﻿${card("FN:Family", "KIND:group", "MEMBER:urn:uuid:1")}${card("NOTE:nobody")}${card("FN:Day", "BDAY:2001-02-30")}${GRACE}BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Cut o`);
  assert.deepEqual(await service.readVcards(at), { found: 2, new: 2, known: 0, unread: 3, names: ["Day", "Grace"] });
  assert.deepEqual([(await service.importVcards(at, local)).unread, await names(), (await find("Day")).birthday || null], [3, ["Day", "Grace"], null]);
  assert.equal((await service.readVcards(at)).new, 0);
});

test("files of old phones: vCard 2.1, Latin letters of Windows, and UTF-16", async (t) => {
  const { file } = await place(t);
  const old = "BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen;;;\r\nTEL;CELL:0301234\r\nEND:VCARD\r\n";
  assert.deepEqual((await readVcardFile(await file("old.vcf", old))).contacts.map((c) => [c.displayName, c.phones[0].value, c.phones[0].label]), [["Jürgen Müller", "0301234", "mobile"]]);
  assert.equal((await readVcardFile(await file("win.vcf", Buffer.from(card("FN:José"), "latin1")))).contacts[0].displayName, "José");
  assert.equal((await readVcardFile(await file("u16.vcf", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(card("FN:அகிலா"), "utf16le")])))).contacts[0].displayName, "அகிலா");
});

test("a file without contacts, one too large and a folder are refused with a reason", async (t) => {
  const { service } = await openContacts(t), { dir, file } = await place(t);
  await assert.rejects(service.readVcards(await file("x.vcf", "hello")), { code: "NOT_A_VCARD" });
  await assert.rejects(service.readVcards(dir), { code: "NOT_A_VCARD" });
  await assert.rejects(service.importVcards(await file("many.vcf", "BEGIN:VCARD\nEND:VCARD\n".repeat(20_001)), local), { code: "VCARD_TOO_LARGE" });
  await assert.rejects(service.importVcards(await file("a.vcf", GRACE), { sourceId: "source_other" }), { code: "CONTACT_SOURCE_WRITE_UNSUPPORTED" });
});

test("saved to a file and read on another computer, everything is there, the picture too", async (t) => {
  const here = await openContacts(t), there = await openContacts(t), { dir, file } = await place(t), out = path.join(dir, "out.vcf");
  await here.service.importVcards(await file("a.vcf", ADA + GRACE), local);
  assert.deepEqual(await here.service.exportVcards(out), { count: 2, file: out });
  assert.ok((await readFile(out, "utf8")).split("\r\n").every((line) => Buffer.byteLength(line) <= 75));
  await assert.rejects(here.service.exportVcards(out), { code: "FILE_EXISTS" });
  await there.service.importVcards(out, local);
  assert.deepEqual(shown(await there.find("Ada Byron")), shown(await here.find("Ada Byron")));
  assert.equal((await there.find("Ada Byron")).photoUrl, (await here.find("Ada Byron")).photoUrl);
  assert.equal((await readdir(there.service.storage.photosDir)).length, 1);

  const grace = await here.find("Grace");
  assert.equal((await here.service.exportVcards(out, { contactIds: [grace.id], replace: true })).count, 1);
  assert.deepEqual((await readVcardFile(out)).contacts.map((c) => c.displayName), ["Grace"]);
  const list = await here.service.createList({ name: "Maths" });
  await here.service.setListMembership(list.id, grace.id, true);
  assert.equal((await here.service.exportVcards(out, { listId: list.id, replace: true })).count, 1);
  await assert.rejects(here.service.exportVcards(out, { contactIds: [grace.id, "cnt_gone"], replace: true }), { code: "CONTACT_NOT_FOUND" });
  assert.equal((await readVcardFile(out)).contacts.length, 1, "the file is as it was");
});

test("imported into an account, each contact is made there once", async (t) => {
  const { service, people, send, sync } = await openContacts(t), { file } = await place(t), at = await file("a.vcf", ADA + GRACE);
  const { savedIn } = await service.importVcards(at, {});
  assert.deepEqual([savedIn.sourceId, savedIn.onlyThisComputer], ["source_g", false]);
  await send(); await sync();
  assert.deepEqual(people.live().map((person) => person.names[0].displayName || person.names[0].unstructuredName).sort(), ["Ada Byron", "Grace"]);
  assert.equal((await service.importVcards(at, {})).added, 0);
});

test("two thousand contacts are imported in seconds, not minutes", async (t) => {
  const { service } = await openContacts(t), { file } = await place(t);
  const at = await file("many.vcf", Array.from({ length: 2000 }, (_, n) => card(`FN:Person ${n}`, `TEL:+4420794${String(n).padStart(5, "0")}`)).join("")), begun = Date.now();
  assert.equal((await service.importVcards(at, local)).added, 2000);
  assert.ok(Date.now() - begun < 20_000, `${Date.now() - begun} ms`);
});

test("a file named without its folder is in the person's home", () => {
  assert.deepEqual(["Documents/a.vcf", "~/a.vcf", "/tmp/a.vcf"].map((name) => ownPath("/home/ada", name)), ["/home/ada/Documents/a.vcf", "/home/ada/a.vcf", "/tmp/a.vcf"]);
});

test("contacts are saved to a vCard file only, also behind a link", async (t) => {
  const { service } = await openContacts(t), { dir, file } = await place(t);
  await service.importVcards(await file("a.vcf", GRACE), local);
  const notes = await file("notes.txt", "mine"), link = path.join(dir, "link.vcf");
  await symlink(notes, link);
  for (const out of [notes, link, path.join(dir, "new.txt"), path.join(dir, "vcf")]) await assert.rejects(service.exportVcards(out, { replace: true }), { code: "WRONG_FILE_ENDING" }, out);
  assert.equal(await readFile(notes, "utf8"), "mine");
  assert.deepEqual((await readdir(dir)).sort(), ["a.vcf", "link.vcf", "notes.txt"]);
  for (const name of ["b.VCF", "b.vcard"]) assert.equal((await service.exportVcards(path.join(dir, name))).count, 1);
});

test("a large file of cards with one name is read in seconds, and the session goes on meanwhile", { timeout: 60_000 }, async (t) => {
  const { service } = await openContacts(t), { file } = await place(t), many = 20_000;
  const at = await file("same.vcf", Array.from({ length: many }, (_, n) => card("FN:Front Desk", `TEL:+4420${70_000_000 + n}`, `EMAIL:desk${n}@example.org`)).join(""));
  let longest = 0, last = performance.now();
  const ticks = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  const { contacts } = await readVcardFile(at);
  clearInterval(ticks);
  assert.ok(longest < 1000, `the reading held everything up for ${Math.round(longest)} ms`);
  const started = performance.now();
  assert.equal(newContacts(contacts, contacts.map((contact) => ({ contact, names: ["Front Desk"] }))).length, 0);
  assert.equal(newContacts([...contacts, ...contacts], []).length, many);
  assert.ok(performance.now() - started < 5000, `comparing took ${Math.round(performance.now() - started)} ms`);
  assert.equal((await service.importVcards(at, local)).added, many);
  assert.equal((await service.readVcards(at)).new, 0);
});

test("a card without values is known by its name, and one is new when no single entry has all it says", async () => {
  const one = (displayName, ...phones) => ({ displayName, phones: phones.map((value) => ({ value })) }), left = (contacts, known) => newContacts(contacts, known.map((contact) => ({ contact, names: [] }))).length;
  const known = [one("Jo", "+44 20 7946 0001", "+44 20 7946 0003"), one("Jo", "+44 20 7946 0002", "+44 20 7946 0003")];
  assert.deepEqual([left([one("Jo")], known), left([one("Al")], known), left([one("jo", "+44 20 7946 0003", "+44 20 7946 0002")], known), left([one("Jo", "+44 20 7946 0001", "+44 20 7946 0002")], known), left([one("Jo", "+44 20 7946 0009")], known)], [0, 1, 0, 1, 1]);
});
