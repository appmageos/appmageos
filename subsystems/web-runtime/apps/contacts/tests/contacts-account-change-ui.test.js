// What the person sees of a change on its way to an account: where a contact is saved, what still waits, and the choices.
import test from "node:test";
import assert from "node:assert/strict";
import { ContactEditorModal } from "../src/client/components/ContactEditorModal.js";
import { ContactsDetailPane } from "../src/client/components/ContactsDetailPane.js";
import { ContactsQuestions } from "../src/client/components/ContactsQuestions.js";
import { ContactsModel } from "../src/client/ContactsModel.js";

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);

function node() {
  const listeners = {};
  const el = { innerHTML: "", value: "", style: {}, dataset: {}, isConnected: true, disabled: false, addEventListener(type, run) { listeners[type] = run; }, setAttribute() {}, removeAttribute() {}, focus() {}, append() {}, appendChild() {}, click: () => listeners.click?.({ currentTarget: el, target: el, preventDefault() {}, stopPropagation() {} }) };
  return el;
}

function editor(contact, sources) {
  const modal = Object.create(ContactEditorModal.prototype);
  modal.container = { ...node(), querySelector: () => node(), querySelectorAll: () => [] };
  modal.store = { closeModal() {}, getState: () => ({}) };
  const state = { activeModal: "editor", modalData: contact, sources, lists: [] };
  modal.render(state);
  return { modal, state, html: () => modal.container.innerHTML };
}

const LOCAL = { id: "source_local", providerType: "local", displayName: "Local", writable: true };
const GOOGLE = { id: "source_g", providerType: "google", displayName: "ada@example.org", writable: true, isDefault: true };
const CHAT = { id: "source_w", providerType: "whatsapp", displayName: "WhatsApp", writable: false };

test("a new contact is offered only the places that take it, with the default chosen", () => {
  const html = editor({}, [LOCAL, GOOGLE, CHAT]).html();
  assert.match(html, /<option value="source_g" selected data-i18n-skip>ada@example\.org<\/option>/u);
  assert.match(html, /<option value="source_local" /u);
  assert.doesNotMatch(html, /source_w/u);
  assert.match(editor({}, [LOCAL, CHAT]).html(), /<option value="source_local" selected/u);
});

test("a new contact says where it is saved before it is saved, and can stay on this computer", () => {
  const before = globalThis.translationManager;
  globalThis.translationManager = { t: words };
  try {
    assert.match(editor({}, [LOCAL, GOOGLE]).html(), /This contact is saved in ada@example\.org and on this computer\./u);
    assert.match(editor({}, [LOCAL, GOOGLE]).html(), /<option value="source_local" +>Only on this computer<\/option>/u);
    assert.match(editor({}, [LOCAL, CHAT]).html(), /This contact is saved only on this computer\./u);
  } finally { globalThis.translationManager = before; }
});

test("an existing contact says where its changes go, and keeps a label the list doesn't know", () => {
  const before = globalThis.translationManager;
  globalThis.translationManager = { t: words };
  try {
    const synced = editor({ id: "c1", displayName: "Ada", phones: [{ value: "1", label: "homeFax" }], sources: [{ sourceId: "source_g", sourceName: "ada@example.org", takesChanges: true }] }, [LOCAL, GOOGLE]).html();
    assert.match(synced, /Changes are saved in ada@example\.org too\./u);
    assert.match(synced, /<option value="homeFax" selected>homeFax<\/option>/u);
    assert.match(editor({ id: "c2", displayName: "Bob", sources: [{ sourceId: "source_w", sourceName: "WhatsApp", takesChanges: false }] }, [LOCAL]).html(), /Changes are kept on this computer\./u);
  } finally { globalThis.translationManager = before; }
});

test("a sync in the background leaves what is being typed alone", () => {
  const { modal, state } = editor({}, [LOCAL]);
  modal.container.innerHTML = "typed";
  modal.render({ ...state, sources: [LOCAL, GOOGLE] });
  assert.equal(modal.container.innerHTML, "typed");
  modal.render({ ...state, activeModal: null });
  modal.render({ ...state, modalData: {} });
  assert.notEqual(modal.container.innerHTML, "typed", "opening it again starts anew");
});

test("the card says what its account doesn't have yet, with the choices as buttons", async () => {
  const buttons = [], runs = [];
  const pane = Object.create(ContactsDetailPane.prototype);
  pane._log = { warn() {}, error() {}, info() {} };
  pane.store = { rpc: async () => ({}), appClient: null, run: async (id, input) => { runs.push([id, input]); } };
  pane.t = words;
  pane.container = { innerHTML: "", querySelector: () => null, querySelectorAll(selector) {
    if (selector !== ".btn-change-choice") return [];
    for (const [, choice] of this.innerHTML.matchAll(/data-choice="(\w+)"/gu)) buttons.push(Object.assign(node(), { dataset: { choice } }));
    return buttons;
  } };
  const contact = { id: "c1", displayName: "Ada", phones: [], emails: [], organizations: [], addresses: [], notes: [], sources: [],
    change: { status: "ask", account: "ada@example.org", text: "This contact was deleted in {account}, and you changed it here.", choices: ["restore", "keep", "delete"] } };
  pane.render({ selectedContact: contact, lists: [], sources: [] });
  assert.match(pane.container.innerHTML, /deleted in ada@example\.org, and you changed it here/u);
  assert.match(pane.container.innerHTML, /Put Back into ada@example\.org/u);
  buttons.find(button => button.dataset.choice === "restore").click();
  await new Promise(setImmediate);
  assert.deepEqual(runs, [["contacts.change.decide", { contactId: "c1", choice: "restore" }]]);
  pane.render({ selectedContact: { ...contact, change: null }, lists: [], sources: [] });
  assert.doesNotMatch(pane.container.innerHTML, /contact-account-change/u);
});

test("a choice that isn't offered is refused, and the Assistant reads the same words", async () => {
  const sent = [], model = Object.create(ContactsModel.prototype);
  const contact = { id: "c1", change: { status: "refused", account: "ada@example.org", text: "{account} did not accept this change.", choices: ["retry", "keep"] } };
  Object.assign(model, { store: {}, live: () => ({ refreshContacts: async () => {} }), requireContact: async () => contact });
  Object.defineProperty(model, "rpc", { value: async (...call) => { sent.push(call); return {}; } });
  await assert.rejects(model.decideChange({ contactId: "c1", choice: "delete" }), error => error.code === "CONTROL_NOT_ACTIONABLE");
  await model.decideChange({ contactId: "c1", choice: "retry" });
  assert.deepEqual(sent, [["ContactsRpc.decideChange", { contactId: "c1", choice: "retry" }]]);
  assert.deepEqual(model.changeOf(contact), { accountChange: { status: "refused", choices: ["retry", "keep"], text: "ada@example.org did not accept this change." } });
});

test("a question about many contacts names the account and the number, and its buttons answer it", async () => {
  const buttons = [], runs = [], document = globalThis.document;
  globalThis.document = { createElement: () => ({ ...node(), querySelectorAll() {
    buttons.length = 0;
    for (const [, sourceId, choice] of this.innerHTML.matchAll(/data-source="([^"]+)" data-choice="([^"]+)"/gu)) buttons.push(Object.assign(node(), { dataset: { source: sourceId, choice } }));
    return buttons;
  } }) };
  try {
    const question = { kind: "deleted-here", count: 30, text: "You deleted {count} contacts here. {account} still has them.", choices: ["restore", "keep-there", "delete-there"] };
    let render;
    const store = { subscribe(run) { render = run; return () => {}; }, getState: () => ({ sources: [LOCAL, { ...GOOGLE, displayName: "<b>ada", questions: [question] }] }), run: async (...call) => { runs.push(call); } };
    const bar = new ContactsQuestions(store, words);
    assert.match(bar.container.innerHTML, /You deleted 30 contacts here\. &lt;b&gt;ada still has them\./u);
    assert.match(bar.container.innerHTML, /Delete Them in &lt;b&gt;ada Too/u);
    buttons.find(button => button.dataset.choice === "restore").click();
    await new Promise(setImmediate);
    assert.deepEqual(runs, [["contacts.source.decide", { sourceId: "source_g", choice: "restore" }]]);
    render({ sources: [LOCAL, GOOGLE] });
    assert.equal(bar.container.innerHTML, "");
  } finally { globalThis.document = document; }
});

test("the Assistant reads the same question, and an answer that isn't offered is refused", async () => {
  const sent = [], model = Object.create(ContactsModel.prototype);
  const sources = [{ ...GOOGLE, questions: [{ kind: "gone-there", count: 12, text: "{account} no longer has {count} of the contacts you have here. Nothing was deleted here.", choices: ["keep-here", "delete-here"] }] }];
  const store = { getState: () => ({ sources }), refreshSources: async () => {}, refreshContacts: async () => {} };
  Object.assign(model, { store, live: () => store });
  Object.defineProperty(model, "rpc", { value: async (...call) => { sent.push(call); return { count: 12 }; } });
  assert.deepEqual(model.questionsOf("source_g"), [{ count: 12, choices: ["keep-here", "delete-here"], text: "ada@example.org no longer has 12 of the contacts you have here. Nothing was deleted here." }]);
  await assert.rejects(model.decideSource({ sourceId: "source_g", choice: "restore" }), error => error.code === "CONTROL_NOT_ACTIONABLE");
  assert.equal((await model.decideSource({ sourceId: "source_g", choice: "keep-here" })).count, 12);
  assert.deepEqual(sent, [["ContactsRpc.decideSource", { sourceId: "source_g", choice: "keep-here" }]]);
});
