// Contacts usage.md: addresses, websites, birthday and picture in the window, and "Find duplicates".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ContactEditorModal } from "../src/client/components/ContactEditorModal.js";
import { ContactDuplicatesModal } from "../src/client/components/ContactDuplicatesModal.js";
import { ContactsDetailPane } from "../src/client/components/ContactsDetailPane.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { birthdayParts, birthdayText, birthdayWords } from "../src/client/birthday.js";
import { contactsComponent } from "./helpers/contacts-component-fixture.js";

const HOSTILE = `<img src=x onerror="alert(1)">`;
const button = (dataset = {}) => { const el = { dataset, disabled: false, addEventListener: (_type, run) => { el.click = run; } }; return el; };

test("a birthday is read and written with and without a year, and only when it is a day", () => {
  assert.deepEqual([birthdayText({ year: "1990", month: "5", day: "7" }), birthdayText({ year: "", month: "2", day: "29" }), birthdayText({ year: "", month: "", day: "" })], ["1990-05-07", "--02-29", ""]);
  for (const wrong of [{ year: "2001", month: "2", day: "29" }, { year: "", month: "", day: "3" }, { year: "1990", month: "", day: "" }, { year: "x", month: "1", day: "1" }, { year: "", month: "4", day: "31" }]) assert.equal(birthdayText(wrong), null);
  assert.deepEqual(birthdayParts("--02-29"), { year: "", month: 2, day: 29 });
  assert.deepEqual([birthdayWords("1990-05-07", "en"), birthdayWords("--05-07", "es")], ["May 7, 1990", "7 de mayo"]);
});

test("the editor and the contact show the new fields as text", () => {
  const modal = Object.create(ContactEditorModal.prototype);
  modal.container = { innerHTML: "", style: {}, querySelector: () => ({ addEventListener() {} }), querySelectorAll: () => [] };
  modal.store = { closeModal() {}, getState: () => ({}) };
  modal.render({ activeModal: "editor", sources: [], modalData: { id: "c1", displayName: "Ada", birthday: "--05-07", photoUrl: "/api/contacts/photo/a.jpg", addresses: [{ address: `</textarea>${HOSTILE}`, label: "home" }], websites: [{ value: HOSTILE, label: HOSTILE }] } });
  const html = modal.container.innerHTML;
  assert.doesNotMatch(html, /<img src=x/u);
  assert.match(html, /<textarea class="address-val-input"[^>]*>&lt;\/textarea&gt;/u);
  assert.match(html, /<option value="5" selected/u);
  assert.match(html, /id="btn-remove-picture"\s+style/u, "a picture chosen here can be taken out");

  const pane = Object.create(ContactsDetailPane.prototype), opened = [], link = button({ url: "example.org/a" });
  pane.container = { innerHTML: "", querySelector: () => null, querySelectorAll: (selector) => (selector === ".btn-open-website" ? [link] : []) };
  pane.store = { appClient: {}, rpc: async (method, params) => { opened.push([method, params.url]); } };
  pane.render({ selectedContact: { id: "c1", displayName: "Ada", birthday: "1990-05-07", addresses: [{ address: `1 Mill Lane\n${HOSTILE}`, label: "home" }], websites: [{ value: "example.org/a", label: "other" }] }, lists: [], sources: [] });
  assert.match(pane.container.innerHTML, /1 Mill Lane\n&lt;img/u);
  assert.match(pane.container.innerHTML, /id="contact-birthday"[^>]*>[^<]*1990/u);
  link.click();
  assert.deepEqual(opened, [["DesktopAppRegistryRpc.openUrl", "https://example.org/a"]]);
});

test("the commands write the new fields, make the picture small, and say when a file is no picture", async () => {
  const contacts = new Map(), calls = [];
  const rpc = async (method, params = {}) => {
    calls.push([method, params]);
    if (method === "ContactsRpc.createContact") { contacts.set("c1", { id: "c1", phones: [], emails: [], ...params }); return contacts.get("c1"); }
    if (method === "ContactsRpc.updateContact") return Object.assign(contacts.get("c1"), params);
    if (method === "ContactsRpc.getContact") return contacts.get(params.contactId) || null;
    if (method === "ContactsRpc.listContacts") return { contacts: [...contacts.values()], total: contacts.size };
    if (method === "ContactsRpc.findDuplicates") return { total: 1, groups: [{ reason: "name", contacts: [{ id: "c1", displayName: "Ada" }, { id: "c2", displayName: "Ada" }] }] };
    return [];
  };
  const store = new ContactsStateStore({ rpc }), app = contactsComponent(store);
  store.setExecutor((id, input) => app.commands.execute(id, input));
  await store.loadInitialData();
  app.model.readPicture = async (path) => { if (!path.endsWith(".png")) throw new Error("no picture"); return "data:image/jpeg;base64,AAAA"; };
  const made = await app.commands.execute("contacts.contact.create", { displayName: "Ada", addresses: [{ value: "1 Mill Lane\nLondon" }], websites: [{ value: "example.org" }], birthday: "--05-07", picture: "/home/ada/a.png" });
  assert.equal(made.result.contactId, "c1");
  const sent = calls.find(([method]) => method === "ContactsRpc.createContact")[1];
  assert.deepEqual([sent.addresses[0].address, sent.websites[0].value, sent.birthday, sent.photo], ["1 Mill Lane\nLondon", "example.org", "--05-07", "data:image/jpeg;base64,AAAA"]);
  await assert.rejects(app.commands.execute("contacts.contact.update", { contactId: "c1", picture: "/home/ada/notes.txt" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(app.commands.execute("contacts.contact.update", { contactId: "c1", birthday: "7 May" }), { code: "INVALID_COMMAND_INPUT" });
  await app.commands.execute("contacts.contact.update", { contactId: "c1", picture: "" });
  assert.equal(calls.filter(([method]) => method === "ContactsRpc.updateContact").at(-1)[1].photo, "");

  await app.commands.execute("contacts.duplicates.open");
  assert.equal(store.getState().activeModal, "duplicates");
  assert.equal((await app.commands.execute("contacts.duplicates.read")).result.groups[0].contacts.length, 2);
  await assert.rejects(app.commands.execute("contacts.duplicates.dismiss", { contactIds: ["c1"] }), { code: "INVALID_COMMAND_INPUT" });
});

test("duplicates are shown as text, and only a person's press joins or parts them", async () => {
  const merge = button({ merge: "0" }), apart = button({ apart: "0" }), done = [];
  const modal = Object.create(ContactDuplicatesModal.prototype);
  modal.t = (key) => key;
  modal.container = { innerHTML: "", querySelector: () => button(), querySelectorAll: (selector) => (selector === "[data-merge]" ? [merge] : [apart]) };
  modal.store = { closeModal() {}, openMergeModal: (...args) => done.push(args), run: async (...args) => { done.push(args); } };
  const contacts = [{ id: "c1", displayName: HOSTILE, phones: [{ value: HOSTILE }] }, { id: "c2", displayName: "Ada" }];
  modal.render({ activeModal: "duplicates", modalData: { groups: [{ reason: "phone", contacts }] } });
  assert.doesNotMatch(modal.container.innerHTML, /<img/u);
  assert.match(modal.container.innerHTML, /The same phone number/u);
  assert.deepEqual(done, []);
  merge.click(); await apart.click();
  assert.deepEqual(done, [[["c1", "c2"], { candidates: contacts, thenDuplicates: true }], ["contacts.duplicates.dismiss", { contactIds: ["c1", "c2"] }]]);
  modal.render({ activeModal: "duplicates", modalData: { groups: [] } });
  assert.match(modal.container.innerHTML, /No duplicates were found\./u);
});

test("the commands that take a picture say that they read that file, so the file rules apply to it", async () => {
  const { apps } = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).sources;
  const { commands } = apps.apps.find(({ id }) => id === "org.appmage.Contacts");
  for (const id of ["contacts.contact.create", "contacts.contact.update"]) assert.deepEqual(commands.find(command => command.id === id).paths, { picture: "read" }, id);
});
