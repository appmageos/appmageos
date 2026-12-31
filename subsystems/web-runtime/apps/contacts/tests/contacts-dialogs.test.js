// docs/usage.md, "Errors from actions and dialogs": a dialog keeps what is typed, a failure says why, and nothing takes a dialog away.
import test from "node:test";
import assert from "node:assert/strict";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { ContactListModal } from "../src/client/components/ContactListModal.js";
import { ContactMergeModal } from "../src/client/components/ContactMergeModal.js";
import { contactsComponent } from "./helpers/contacts-component-fixture.js";

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const button = () => ({ disabled: false, addEventListener(_type, run) { this.click = run; } });

async function shown(Modal, answers = {}) {
  const store = new ContactsStateStore({ t: words, rpc: async (method, params) => {
    const answer = answers[method.split(".")[1]];
    if (answer) return answer(params);
    return method === "ContactsRpc.listContacts" ? { contacts: [{ id: "c1", displayName: "Ada" }, { id: "c2", displayName: "Bob" }], total: 2 } : method === "ContactsRpc.findDuplicates" ? { total: 0, groups: [] } : [];
  } });
  store._log = { warn() {}, error() {}, info() {} };
  const app = contactsComponent(store);
  store.setExecutor((id, input) => app.commands.execute(id, input));
  await store.loadInitialData();
  const parts = {}, drawn = [], modal = Object.create(Modal.prototype);
  const container = { style: {}, get innerHTML() { return drawn.at(-1) || ""; }, set innerHTML(html) { drawn.push(html); for (const id of Object.keys(parts)) delete parts[id]; },
    querySelector: id => (container.innerHTML.includes(`id="${id.slice(1)}"`) ? parts[id] ||= button() : null), querySelectorAll: () => [] };
  Object.assign(modal, { store, container });
  store.subscribe(state => modal.render(state));
  return { store, app, container, press: id => container.querySelector(id).click() };
}

test("a sync in the background leaves a new list's name, a question and the chosen name of a merge alone", async () => {
  for (const [Modal, open] of [[ContactListModal, store => store.openListModal(null)], [ContactListModal, store => store.openConfirmModal({ title: "Delete?" })], [ContactMergeModal, store => store.openMergeModal(["c1", "c2"])]]) {
    const { store, container } = await shown(Modal);
    open(store);
    container.innerHTML = "typed";
    await Promise.all([store.refreshContacts(false), store.refreshLists()]);
    assert.equal(container.innerHTML, "typed");
    store.closeModal();
    open(store);
    assert.notEqual(container.innerHTML, "typed", "opening it again starts anew");
  }
});

test("a confirmed action that fails keeps its question, says so in plain words and can be tried again", async () => {
  const { store, container, press } = await shown(ContactListModal);
  let fail = true, runs = 0;
  store.openConfirmModal({ title: "Delete?", onConfirm: async () => { runs += 1; if (fail) throw Object.assign(new Error("ENOENT /var/x"), { code: "TARGET_NOT_FOUND" }); } });
  const first = press("#btn-action-confirm");
  await press("#btn-action-confirm");
  await first;
  assert.equal(runs, 1, "a second press while it runs does nothing");
  assert.equal(store.state.activeModal, "confirm");
  assert.equal(store.state.error, "This contact or list isn't there any more.");
  assert.ok(Number.isFinite(store.state.errorAt), "the window shows it");
  fail = false;
  assert.equal(container.querySelector("#btn-action-confirm").disabled, false);
  await press("#btn-action-confirm");
  assert.equal(store.state.activeModal, null);
});

test("a failed synchronization names the account as the sidebar does, not its id or the technical reason", async () => {
  const { store } = await shown(ContactListModal, { listSources: () => [{ id: "source_7", displayName: "ada@example.org" }], syncNow: () => ({ success: false, results: [{ sourceId: "source_7", success: false, error: "401 invalid_grant" }] }) });
  await store.run("contacts.sync.now");
  assert.equal(store.state.error, "The contacts of ada@example.org couldn't be synchronized. Look at the account in Settings.");
});

test("no command takes away a dialog the person is typing in, and the reason is told", async () => {
  const read = [];
  const { store, app } = await shown(ContactListModal, { readVcardFile: params => { read.push(params); return { new: 1, known: 0, unread: 0, names: ["Eve"] }; }, exportVcardFile: ({ filePath }) => ({ count: 2, file: filePath }) });
  const open = error => error.code === "DIALOG_OPEN";
  await app.commands.execute("contacts.editor.open", {});
  for (const [id, input] of [["contacts.editor.open", {}], ["contacts.duplicates.open", {}], ["contacts.file.open", { file: "/home/ada/a.vcf" }]]) await assert.rejects(app.commands.execute(id, input), open, id);
  assert.deepEqual([store.state.activeModal, read], ["editor", []]);
  app.executeCommand = (id, input) => app.commands.execute(id, input);
  await app.openFile("/home/ada/a.vcf");
  assert.equal(store.state.error, "Finish or close the open dialog first.");
  store.closeModal();
  await app.openFile("/home/ada/a.vcf");
  assert.equal(store.state.activeModal, "vcard");
});

test("a dialog closed while it is saving doesn't close the one opened after it", async () => {
  const cases = [
    [ContactMergeModal, store => store.openMergeModal(["c1", "c2"]), "#btn-confirm-merge"],
    [ContactListModal, store => store.openListModal(null), "#create-list-form"],
    [ContactListModal, store => store.openListModal(null), ".btn-select-existing-list"],
    [ContactListModal, store => store.openConfirmModal({ title: "Delete?", onConfirm: () => store.execute("contacts.contact.delete") }), "#btn-action-confirm"],
  ];
  for (const [Modal, open, pressed] of cases) for (const closedMeanwhile of [true, false]) {
    let end;
    const held = new Promise(resolve => { end = () => resolve({ result: { listId: "l1" } }); });
    const { store, container } = await shown(Modal);
    store.setExecutor(() => held);
    const existing = Object.assign(button(), { dataset: { listId: "l1" } }), find = container.querySelector;
    container.querySelectorAll = selector => (selector === ".btn-select-existing-list" ? [existing] : []);
    container.querySelector = id => (id === "#input-list-name" ? { value: "Friends" } : id === "input[name='primary-contact-target']:checked" ? { value: "c1" } : id.startsWith("#select-") ? null : find(id));
    store.setState({ selectedContactIds: new Set(["c1"]) });
    open(store);
    const saving = (pressed.startsWith(".") ? existing : container.querySelector(pressed)).click({ preventDefault() {} });
    if (closedMeanwhile) { store.closeModal(); store.openEditorModal({ id: "c2" }); }
    end();
    await saving;
    assert.equal(store.state.activeModal, closedMeanwhile ? "editor" : null, `${pressed}, ${closedMeanwhile ? "closed meanwhile" : "left open"}`);
  }
});
