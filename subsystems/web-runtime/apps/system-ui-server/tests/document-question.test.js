// A question that can lose or replace a document's work belongs to that document, as it was when it was asked
// (app-shell/DocumentQuestion.js). Every case here lost newer work or acted on another document before.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";
import { UnsavedWorkGuard } from "../src/client/core/UnsavedWorkGuard.js";
import { documentReference, requireDocument } from "../src/client/components/app-shell/DocumentQuestion.js";
import { OsOfficeApp } from "../../office/src/client/components/OsOfficeApp.js";
import { OsPhotosApp } from "../../photos/src/client/components/OsPhotosApp.js";

globalThis.window ||= {};

function windowOf(App = OsAppShellBase) {
  const owner = Object.create(App.prototype);
  const parts = {
    config: { documentMode: true }, activeTabId: "a", told: [], closed: [],
    documentTabs: ["a", "b"].map(id => ({ id, title: `${id}.txt`, path: `/home/u/${id}.txt`, content: `text of ${id}`, dirty: true })),
    t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => vars[name]), log: { warn() {}, error() {}, info() {} },
    async _alert(message) { this.told.push(message); }, flushActiveEditorToTab() {}, _renderTabStrip() {}, scheduleSaveTabsState() {}, keepDraft() {}, forgetUnsavedWork() {}, keepUnsavedWorkAgain() {}, unsavedWorkChanged() {},
    selectTab(id) { this.activeTabId = id; }, newUntitledTab() {}, onDocumentTabClosed(tab) { this.closed.push(tab.id); }, _destroyEditors() {}
  };
  for (const [name, value] of Object.entries(parts)) Object.defineProperty(owner, name, { value, writable: true, configurable: true });
  Object.defineProperty(owner, "_unsavedGuard", { value: new UnsavedWorkGuard(owner), writable: true });
  return owner;
}

const CHANGES = {
  "another tab comes to the front": [owner => owner.selectTab("b"), true],
  "the document is edited": [owner => { owner.documentTabs[0].content += " and more"; }, false],
  "the document gets another file": [owner => { owner.documentTabs[0].path = "/home/u/other.txt"; }, false],
  "the document is closed": [owner => { owner.documentTabs.splice(0, 1); }, false],
  "the tab is closed and one with the same name opened": [owner => { owner.documentTabs[0] = { ...owner.documentTabs[0], content: "new" }; }, false],
  "another document is edited": [owner => { owner.documentTabs[1].content += "!"; }, true]
};

for (const [name, [change, stands]] of Object.entries(CHANGES)) {
  test(`a person's yes while ${name}: ${stands ? "counts for the document it was about" : "does nothing, and the person is told"}`, async () => {
    const owner = windowOf(), tab = owner.documentTabs[0];
    const answer = await owner.askAboutDocument(tab, async () => { change(owner); return "replace"; });
    assert.equal(answer, stands ? "replace" : null);
    assert.equal(owner.told.length, stands ? 0 : 1);
    if (!stands) assert.match(owner.told[0], /a\.txt.*Nothing was done/u);
  });
  test(`the Assistant's command after ${name}: ${stands ? "means that document" : "STALE_TARGET"}`, () => {
    const owner = windowOf(), tab = owner.documentTabs[0], document = documentReference(owner, tab);
    change(owner);
    if (stands) assert.equal(requireDocument(owner, document), tab);
    else assert.throws(() => requireDocument(owner, document), { code: "STALE_TARGET" });
  });
}

test("a no is a no, and nobody is told anything", async () => {
  const owner = windowOf();
  assert.equal(await owner.askAboutDocument(owner.documentTabs[0], async () => { owner.documentTabs[0].content = "x"; return false; }), false);
  assert.deepEqual(owner.told, []);
});

test("Don't Save covers only the work the question was about: newer edits are asked about again", async () => {
  const owner = windowOf(), questions = [];
  owner.askUnsaved = async question => {
    questions.push(question.message);
    if (questions.length === 1) { owner.selectTab("b"); owner.documentTabs[0].content += " and more"; }
    return "discard";
  };
  await owner.closeTab("a");
  assert.equal(questions.length, 2);
  assert.match(questions[1], /There were changes while this question was open/u);
  assert.deepEqual([owner.closed, owner.activeTabId, owner.documentTabs.map(tab => tab.id)], [["a"], "b", ["b"]]);
  // Cancel in the second question: the tab stays
  const kept = windowOf();
  let asked = 0;
  kept.askUnsaved = async () => { asked += 1; kept.documentTabs[0].content += "."; return asked < 2 ? "discard" : "cancel"; };
  assert.equal(await kept.closeTab("a"), false);
  assert.deepEqual([asked, kept.closed], [2, []]);
});

test("a document that changes under every question can still be left: the second Don't Save counts", async () => {
  const owner = windowOf(); let asked = 0;
  owner.askUnsaved = async () => {
    asked += 1;
    for (const tab of owner.documentTabs) tab.content += " a new line of the log";
    if (asked === 2) owner.documentTabs.push({ id: "c", title: "c", path: null, content: "new", dirty: true });
    return "discard";
  };
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(asked, 4, "c came later: it has its own question, and its own second one");
});

test("Office: an edit that ends in a tab that isn't in front counts too", async () => {
  const owner = windowOf(OsOfficeApp), questions = [];
  Object.defineProperty(owner, "_recovery", { value: { changed() {}, forget() {} } });
  owner.selectTab("b");
  owner.askUnsaved = async question => { questions.push(question.message); if (questions.length === 1) { owner.markTabDirty(owner.documentTabs[0], true); return "discard"; } return "cancel"; };
  assert.equal(await owner._unsavedGuard.confirmItem(owner.documentTabs[0]), false);
  assert.equal(questions.length, 2);
});

test("closing the window asks again when any of its documents changed under the question", async () => {
  const owner = windowOf(); let asked = 0;
  owner.askUnsaved = async () => { asked += 1; if (asked === 1) owner.documentTabs[1].content += "!"; return asked === 1 ? "discard" : "cancel"; };
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.equal(asked, 2);
});

for (const [App, edit] of [[OsOfficeApp, (owner, tab) => { owner.markActiveTabDirty(true); return tab; }], [OsPhotosApp, (_owner, tab) => { tab.edits = (tab.edits || 0) + 1; }]]) {
  test(`${App.name} keeps its work outside the tab's text: an edit counts, putting the tab away does not`, () => {
    const owner = windowOf(App), tab = owner.documentTabs[0];
    Object.defineProperty(owner, "recovery", { value: { changed() {} } });
    const before = documentReference(owner, tab);
    tab.content = null;   // what a flush leaves behind
    assert.equal(requireDocument(owner, before), tab);
    edit(owner, tab);
    assert.throws(() => requireDocument(owner, before), { code: "STALE_TARGET" });
  });
}
