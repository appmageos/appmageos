// docs/usage.md, "Contacts in a file": the window's part. The real commands, store and dialog; the service and the page are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { ContactFileModal } from "../src/client/components/ContactFileModal.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { contactsComponent } from "./helpers/contacts-component-fixture.js";

const HOSTILE = `<img src=x onerror="alert(1)">`;
const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const button = (extra = {}) => ({ disabled: false, addEventListener(_type, run) { this.click = run; }, ...extra });

async function open(answers = {}) {
  const calls = [], rpc = async (method, params = {}) => {
    calls.push([method, params]);
    const answer = answers[method.split(".")[1]];
    if (answer) return answer(params);
    return method === "ContactsRpc.listContacts" ? { contacts: [{ id: "c1", displayName: "Ada" }], total: 1 } : method === "ContactsRpc.listSources" ? [{ id: "source_g", writable: true, isDefault: true, displayName: "ada@example.org" }] : [];
  };
  const store = new ContactsStateStore({ rpc, t: words }), app = contactsComponent(store);
  store.setExecutor((id, input) => app.commands.execute(id, input));
  await store.loadInitialData();
  const parts = { "[data-close]": button(), "[data-import]": button(), "[data-place]": { value: "source_local" } };
  const modal = Object.create(ContactFileModal.prototype);
  Object.assign(modal, { store, t: words, container: { innerHTML: "", querySelector: (id) => (modal.container.innerHTML.includes(id.slice(1, -1)) ? parts[id] : null) } });
  store.subscribe((state) => modal.render(state));
  return { store, app, calls, parts, html: () => modal.container.innerHTML, sent: (name) => calls.filter(([method]) => method === `ContactsRpc.${name}`).map(([, params]) => params) };
}

test("opening a file says what is in it and where it goes, and adds nobody until the person says so", async () => {
  let left = 2;
  const { store, app, parts, html, sent } = await open({ readVcardFile: () => ({ found: 3, new: left, known: 1, unread: 1, names: left ? [HOSTILE, "Grace"] : [] }), importVcardFile: () => { left = 0; return { added: 2, known: 1, unread: 1, savedIn: { sourceId: "source_local" } }; } });
  const { result } = await app.commands.execute("contacts.file.open", { file: "/home/ada/a.vcf" });
  assert.deepEqual([result.new, result.imported, sent("importVcardFile")], [2, false, []]);
  assert.match(html(), /New contacts in this file: 2.*Already in Contacts: 1.*can(?:'|&#0?39;)t be read: 1/su);
  assert.doesNotMatch(html(), /<img/u);
  assert.match(html(), /value="source_g" selected data-i18n-skip>ada@example\.org/u);
  parts["[data-import]"].click();
  assert.equal(parts["[data-import]"].disabled, true);
  for (let turn = 0; turn < 200 && !store.getState().modalData.result; turn += 1) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(sent("importVcardFile"), [{ filePath: "/home/ada/a.vcf", sourceId: "source_local" }]);
  assert.match(html(), /Contacts added: 2/u);
  assert.doesNotMatch(html(), /data-import/u);
});

test("why a file can't be used is said in plain words, in the dialog and to the caller", async () => {
  const fail = (code) => () => { throw Object.assign(new Error("ENOENT: no such file, open '/x'"), { code }); };
  for (const [code, said] of [["NOT_A_VCARD", "There are no contacts in this file."], ["ENOENT", "The file couldn't be read."]]) {
    const { app, html } = await open({ readVcardFile: fail(code) });
    await assert.rejects(app.commands.execute("contacts.file.open", { file: "/x" }), (error) => error.message.includes(said));
    assert.ok(html().includes(said.replace("'", "&#39;")) || html().includes(said), html());
    assert.doesNotMatch(html(), /ENOENT|data-import/u);
  }
  const { app, html, sent } = await open();
  await assert.rejects(app.commands.execute("contacts.file.import", { file: "/x", sourceId: "source_read_only" }));
  assert.deepEqual(sent("importVcardFile"), []);
  assert.match(html(), /can(?:'|&#39;|&#039;)t be saved there/u);
});

test("the menu saves the selected contacts, or all; a dismissed file picker does nothing", async () => {
  const { store, app, html, sent } = await open({ exportVcardFile: ({ filePath, contactIds }) => ({ count: contactIds?.length || 9, file: filePath }), readVcardFile: () => ({ found: store.getState().selectedContactIds.size || 9, new: 0, known: 0, unread: 0, names: [] }) });
  app.executeCommand = (id, input) => app.commands.execute(id, input);
  app.t = words;
  app.showFileSelectorDialog = async (mode) => (mode === "save-file" ? "/home/ada/out.vcf" : null);
  await app.chooseExport();
  store.setSelected(["c1"], true);
  await app.chooseExport();
  assert.deepEqual(sent("exportVcardFile"), [{ filePath: "/home/ada/out.vcf", replace: true }, { filePath: "/home/ada/out.vcf", contactIds: ["c1"], replace: true }]);
  assert.match(html(), /Contacts saved: 1.*out\.vcf/su);
  const before = sent("readVcardFile").length;
  await app.chooseImport();
  assert.equal(sent("readVcardFile").length, before);
});
