// Contacts, the jobs that everyday.live.mjs leaves out: filters, lists, several at once, duplicates, taking a joined
// contact apart, .vcf files, copying, and what a contact opens elsewhere. Every contact and list carries the word of
// this run and is taken away again. Nobody is called or written to: the call window and the mail are closed unsent.
// Run: just test-apps-live --instance <n> --app org.appmage.Contacts
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Contacts", name: "Contacts" });
const word = `Live${Date.now().toString(36)}`, named = (first) => `${first} ${word}`;
const card = (id) => `.contact-item-card[data-contact-id=${JSON.stringify(id)}]`, box = (id) => `.contact-item-checkbox[data-id=${JSON.stringify(id)}]`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-contacts-more-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name);
const file = async (name, text) => { await writeFile(at(name), text); await chown(at(name), owner.uid, owner.gid); return at(name); };

const all = async () => (await app.rpc("ContactsRpc.listContacts", { search: word, limit: 200 })).contacts;
const stored = async (name) => (await all()).find((item) => item.displayName === name);
const make = async (first, more = {}) => (await app.rpc("ContactsRpc.createContact", { displayName: named(first), sourceId: "source_local", ...more })).id;
/** The button that takes the entry of one name out of a joined contact: another contact with the same number may be joined in too. */
const entry = async (joined, first) => `.btn-split-entry[data-raw-id=${JSON.stringify((await stored(named(joined))).sources.find((item) => item.name === named(first)).rawContactId)}]`;
const lists = async () => (await app.rpc("ContactsRpc.listLists", {})).filter((item) => item.name.includes(word));
const members = async (listId) => (await app.rpc("ContactsRpc.listContacts", { listId, limit: 200 })).contacts.map((item) => item.displayName).sort();
app.cleanup(async () => { for (const list of await lists()) await app.rpc("ContactsRpc.deleteList", { listId: list.id }); });
app.cleanup(async () => { const left = (await all()).map((item) => item.id); if (left.length) await app.rpc("ContactsRpc.batchDeleteContacts", { contactIds: left }); });

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const read = async (id, input) => { const now = await app.assistant("app.state.read", input ? { id, input } : { id }); return now.value ?? now; };
const state = () => read("contacts.state");
const shown = async () => (await ev('return [...document.querySelectorAll(".contact-item-card")].map((item) => item.dataset.contactId);')).sort();
const search = (text, first) => app.person([{ action: "key", selector: "body", key: "f", ctrl: true }, type(".oas-tb-search-input", text), ...(first ? [wait(card(first))] : [{ action: "sleep", ms: 1000 }])]);
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
const only = (want, what) => app.until(async () => JSON.stringify(await shown()) === JSON.stringify([...want].sort()), what);
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const clipboard = async () => (await app.rpc("ClipboardRpc.read"))?.text ?? "";
/** Windows of another app that opened after `act`; they are closed again without doing anything there. */
const opens = async (appId, act, check = async () => {}) => {
  const now = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === appId), before = new Set((await now()).map((item) => item.id));
  await act();
  const window = await app.until(async () => (await now()).find((item) => !before.has(item.id)), `${appId} did not open`);
  await check(window);
  await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
  await app.until(async () => (await now()).length === before.size, `${appId} did not close`, 15_000).catch(async (error) => { await app.overlay([click('.oud-actions [data-action="discard"]')]).catch(() => { throw error; }); });
};
const people = {}, LIST = `${word} team`, PHONE = "+1 202 555 0143", MAIL = `ida.${word.toLowerCase()}@example.test`, SITE = "https://example.org/";

/** One contact at a time again, should several be markable. */
const single = async () => { if ((await state()).selection.multiSelect) await app.person([click("#btn-toggle-multiselect")]); };
try {
  people.ida = await make("Ida", { phones: [{ value: PHONE }], emails: [{ value: MAIL }], websites: [{ value: SITE }] });
  people.jon = await make("Jon", { phones: [{ value: "+1 202 555 0144" }] });
  people.kim = await make("Kim", { emails: [{ value: `kim.${word.toLowerCase()}@example.test` }] });
  const three = [people.ida, people.jon, people.kim];

  await app.test("The list shows everybody, and a click shows one of them whole", { job: ["list-contacts", "select-contact", "read-contact", "read-state"], way: "person" }, async () => {
    await app.openFromLauncher();
    await search(word, people.ida);
    await only(three, "Not exactly the three are shown");
    await app.person([click(card(people.ida)), wait("#btn-detail-edit"), wait(".btn-open-website")]);
    const page = await ev("return document.body.innerText;");
    for (const part of [named("Ida"), MAIL, "example.org"]) assert.ok(page.includes(part), `${part} is not shown`);
    assert.equal((await state()).selection.contactId, people.ida);
  });
  await app.test("Only people with a number, with an address, favourites, everybody", { job: "filter", way: "person" }, async () => {
    const quick = (name) => app.person([click("#btn-popover-quick"), click(`#dropdown-filter-quick [data-toggle-filter="${name}"]`)]);
    await quick("hasPhone");
    await only([people.ida, people.jon], "Not the two with a number");
    await quick("hasEmail");
    await only([people.ida], "Not the one with both");
    await menu("Filter: All");
    await only(three, "Not everybody is shown again");
    await app.person([click('[data-nav="starred"]')]);
    await app.until(async () => (await state()).filter?.starred ?? (await shown()).length === 0, "Favourites are not chosen");
    await only([], "Somebody without a star is among the favourites");
    await app.person([click('[data-nav="all"]')]);
    await only(three, "Not everybody is shown again");
  });
  await app.test("Mark several, also over two searches", { job: "select-several", way: "person" }, async () => {
    await app.person([click("#btn-toggle-multiselect")]);
    await search(named("Ida"), people.ida);
    await app.person([click(box(people.ida))]);
    await search(named("Jon"), people.jon);
    await app.person([click(box(people.jon))]);
    await app.until(async () => (await state()).selection.selectedCount === 2, "Not two are marked");
    await search(word, people.ida);
    await app.person([click("#checkbox-select-all")]);
    await app.until(async () => (await state()).selection.selectedCount === 3, "Not all three are marked");
    await app.person([click(box(people.kim))]);
    await app.until(async () => (await state()).selection.selectedCount === 2, "Kim is still marked");
  });
  await app.test("Make a list, put the marked people in, take one out, delete the list", { job: ["create-list", "list-membership", "delete-list"], way: "person" }, async () => {
    await app.person([click("#btn-sidebar-add-list"), type("#input-list-name", LIST), click("#create-list-form [type=submit]")]);
    const list = await app.until(async () => (await lists()).find((item) => item.name === LIST), "The list was not made");
    if (!(await members(list.id)).length) await app.person([click("#btn-batch-list"), click(`.btn-select-existing-list[data-list-id="${list.id}"]`)]);
    await app.until(async () => (await members(list.id)).join() === [named("Ida"), named("Jon")].join(), "The two are not in the list");
    await single();
    await app.person([click(card(people.jon)), click(`.btn-leave-list[data-list-id="${list.id}"]`)]);
    await app.until(async () => (await members(list.id)).join() === named("Ida"), "Jon is still in the list");
    await app.person([click(`.btn-delete-list-item[data-list-id="${list.id}"]`), click("#btn-cancel-confirm")]);
    assert.equal((await lists()).length, 1, "the list went although the answer was no");
    await app.person([click(`.btn-delete-list-item[data-list-id="${list.id}"]`), click("#btn-action-confirm")]);
    await app.until(async () => !(await lists()).length, "The list is still there");
    assert.ok(await stored(named("Ida")), "a person of the list was deleted");
  });
  await app.test("Open the form for a new contact with the button", { job: "open-editor", way: "person" }, async () => {
    await app.person([click('[data-command="contacts.editor.open"]'), wait("#contact-editor-form"), click("#btn-cancel-editor"), wait("#contact-editor-form", "absent")]);
  });
  await app.test("Copy a number and a whole contact", { job: "copy", way: "person" }, async () => {
    await search(word, people.ida);
    await app.person([click(card(people.ida)), wait(".btn-open-website"), click(`.btn-copy-val[data-val*="0143"]`)]);
    await app.until(async () => (await clipboard()).replace(/\D/gu, "").endsWith("2025550143"), "The number is not on the clipboard", 10_000);
    await app.person([click("#btn-channel-copy-card")]);
    await app.until(async () => { const text = await clipboard(); return text.includes(named("Ida")) && text.includes(MAIL); }, "The contact is not on the clipboard", 10_000);
  });
  await app.test("Open a website, a call and a mail", { job: ["open-website", "reach"], way: "person" }, async () => {
    await opens("org.appmage.Browser", () => app.person([click(".btn-open-website")]));
    await opens("org.appmage.Phone", () => app.person([click(".contact-tel-link")]));
    await opens("org.appmage.Mail", () => app.person([click("#btn-channel-email")]));
  });
  await app.test("Find two entries of one person, say that they are two people", { job: ["find-duplicates", "open-duplicates", "dismiss-duplicates"], way: "person" }, async () => {
    const twins = [await make("Lea", { phones: [{ value: "+1 202 555 0150" }] }), await make("Lea", { phones: [{ value: "+1 202 555 0151" }] })];
    const pair = async () => JSON.stringify(await app.assistant("contacts.duplicates.read", {})).includes(twins[0]);
    await app.until(pair, "The two are not found");
    await menu("Find Duplicates");
    await app.until(async () => (await ev("return document.body.innerText;")).includes(named("Lea")), "The two are not shown");
    const index = await ev(`return [...document.querySelectorAll("[data-apart]")].find((button) => { let e = button; while (e && !e.textContent.includes(${JSON.stringify(named("Lea"))})) e = e.parentElement; return e && e.querySelectorAll("[data-apart]").length === 1; })?.dataset.apart;`);
    await app.person([click(`[data-apart="${index}"]`)]);
    await app.until(async () => !(await pair()), "They are found again");
    await app.person([click("[data-close]")]);
  });
  await app.test("Take a joined contact apart", { job: "split", way: "person" }, async () => {
    const one = await make("Mia", { phones: [{ value: "+1 202 555 0161" }] }), two = await make("Mira", { phones: [{ value: "+1 202 555 0162" }] });
    await app.assistant("contacts.contact.merge", { targetContactId: one, sourceContactIds: [two] });
    await search(named("Mia"), one);
    await app.person([click(card(one)), click(await entry("Mia", "Mira")), click("#btn-action-confirm")]);
    await app.until(async () => (await stored(named("Mia"))) && (await stored(named("Mira"))), "There are not two again");
  });
  await app.test("Save contacts to a file, and look into a file", { job: ["export-file", "open-file"], way: "person" }, async () => {
    await search(word, people.ida);
    await app.person([click("#btn-toggle-multiselect"), click(box(people.ida))]);
    await menu("Export Contacts...");
    await app.saveFile(at("ida.vcf"));
    const text = await app.until(async () => { const now = await readFile(at("ida.vcf"), "utf8"); return now.includes("END:VCARD") && now; }, "There is no file");
    assert.equal(text.match(/BEGIN:VCARD/gu).length, 1, "only the marked contact goes into the file");
    assert.ok(text.includes(named("Ida")) && text.includes(MAIL));
    await app.person([click("[data-close]")]);
    await single();
    await file("new.vcf", ["BEGIN:VCARD", "VERSION:3.0", `UID:${word}-n`, `FN:${named("Nils")}`, "END:VCARD", ""].join("\r\n"));
    await menu("Import Contacts...");
    await app.chooseFile(at("new.vcf"));
    await app.person([wait("[data-import]")]);
    assert.ok((await ev("return document.body.innerText;")).includes("1"), "how many it would add is not said");
    assert.equal(await stored(named("Nils")), undefined, "it was added without a yes");
    await app.person([click("[data-close]")]);
    assert.equal(await stored(named("Nils")), undefined);
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["read-state", "list-contacts", "filter", "select-contact", "select-several", "read-contact", "open-editor", "split", "find-duplicates", "dismiss-duplicates", "create-list", "delete-list", "list-membership", "open-file", "export-file", "reach", "open-website", "copy"], way: "failure" }, async () => {
    const before = JSON.stringify([await all(), await lists()]), none = `contact_${word}`;
    await assert.rejects(app.assistant("app.state.read", { id: "contacts.state", input: { more: 1 } }));
    await assert.rejects(app.assistant("app.state.read", { id: "contacts.list", input: { limit: -4 } }));
    for (const [command, input] of [["contacts.filter.set", { listId: "none" }], ["contacts.select", { contactId: none }], ["contacts.selection.set", { multiSelect: true, contactIds: [none], change: "swap" }], ["contacts.contact.read", { contactId: none }],
      ["contacts.editor.open", { more: 1 }], ["contacts.contact.split", { contactId: people.ida, rawContactId: "none" }], ["contacts.duplicates.read", { more: 1 }], ["contacts.duplicates.dismiss", { contactIds: [none, people.ida] }],
      ["contacts.list.create", { name: "  " }], ["contacts.list.delete", { listId: "none" }], ["contacts.list.membership.set", { listId: "none", contactIds: [people.ida], isMember: true }], ["contacts.file.open", { file: at("gone.vcf") }],
      ["contacts.file.export", { file: path.join(at("ida.vcf"), "inside.vcf"), contactIds: [people.ida] }], ["contacts.contact.reach", { contactId: people.kim, way: "call" }], ["contacts.website.open", { contactId: people.jon, address: SITE }], ["contacts.contact.copy", { contactId: people.jon, value: "not his" }]]) await refused(command, input);
    assert.equal(JSON.stringify([await all(), await lists()]), before);
  });

  await app.test("Closed and opened again, everything is there and works", { job: ["read-state", "list-contacts", "filter", "select-contact", "select-several", "read-contact", "open-editor", "create-list", "list-membership", "delete-list", "copy", "open-website", "reach", "find-duplicates", "open-duplicates", "dismiss-duplicates"], way: "reopen" }, async () => {
    const { listId } = await app.assistant("contacts.list.create", { name: LIST });
    await app.assistant("contacts.list.membership.set", { listId, contactIds: [people.ida], isMember: true });
    await app.close();
    await app.openFromLauncher();
    await search(word, people.ida);
    await app.person([click("#btn-popover-list"), click(`#dropdown-filter-list [data-list-id="${listId}"]`)]);
    await only([people.ida], "Not exactly the people of the list are shown");
    await app.person([click(card(people.ida)), wait(`.btn-leave-list[data-list-id="${listId}"]`), click("#btn-channel-copy-card")]);
    await app.until(async () => (await clipboard()).includes(named("Ida")), "The contact is not on the clipboard", 10_000);
    await opens("org.appmage.Browser", () => app.person([click(".btn-open-website")]));
    await opens("org.appmage.Phone", () => app.person([click(".contact-tel-link")]));
    await app.person([click(`.btn-delete-list-item[data-list-id="${listId}"]`), click("#btn-action-confirm")]);
    await app.until(async () => !(await lists()).length, "The list is still there");
    await app.person([click('[data-nav="all"]'), click("#btn-toggle-multiselect"), click(box(people.jon)), click("#btn-toggle-multiselect"), click('[data-command="contacts.editor.open"]'), wait("#contact-editor-form"), click("#btn-cancel-editor")]);
    await menu("Find Duplicates");
    assert.ok(!(await ev("return document.body.innerText;")).includes("data-apart"));
    assert.ok(!JSON.stringify(await app.assistant("contacts.duplicates.read", {})).includes((await stored(named("Lea"))).id), "what was decided is asked again");
    await app.person([click("[data-close]")]);
  });
  await app.test("Opened again: files, and taking apart", { job: ["export-file", "open-file", "split"], way: "reopen" }, async () => {
    await app.assistant("contacts.file.export", { file: at("all.vcf"), contactIds: [people.ida, people.jon] });
    assert.equal((await readFile(at("all.vcf"), "utf8")).match(/BEGIN:VCARD/gu).length, 2);
    await app.person([click("[data-close]")]);
    await menu("Import Contacts...");
    await app.chooseFile(at("all.vcf"));
    await app.person([wait('[role="dialog"] [data-close]')]);
    assert.ok((await ev("return document.querySelector('[role=\"dialog\"]').textContent;")).includes("Already in Contacts: 2"), "who is there already is not said");
    await app.person([click("[data-close]")]);
    const one = (await stored(named("Mia"))).id, two = (await stored(named("Mira"))).id;
    await app.assistant("contacts.contact.merge", { targetContactId: one, sourceContactIds: [two] });
    await search(named("Mia"), one);
    await app.person([click(card(one)), click(await entry("Mia", "Mira")), click("#btn-action-confirm")]);
    await app.until(async () => (await stored(named("Mia"))) && (await stored(named("Mira"))), "There are not two again");
  });
} finally { await app.finish(); }
