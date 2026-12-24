import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

function fixture() {
  const tab = { id: "owned", path: null, title: "Untitled", content: "before", originalContent: "", dirty: true };
  const owner = Object.assign(Object.create(OsAppShellBase.prototype), {
    documentTabs: [tab], activeTabId: tab.id, config: {},
    flushActiveEditorToTab() {}, _renderTabStrip() {}, scheduleSaveTabsState() {},
    _isBinaryFile: () => false, showFileSelectorDialog: async () => "/tmp/owned-save.txt",
    rpc: async () => ({}), t: value => value, _log: { error() {} }, _alert: async () => {}
  });
  return { owner, tab };
}

test("failed Save As restores the original tab identity and unsaved content", async () => {
  const { owner, tab } = fixture();
  owner.saveFile = async () => false;
  assert.equal(await owner.saveActiveFileAs(), false);
  assert.equal(tab.path, null); assert.equal(tab.title, "Untitled");
  assert.equal(tab.content, "before"); assert.equal(tab.dirty, true);
});

test("throwing Save As restores identity and preserves the original error", async () => {
  const { owner, tab } = fixture();
  owner.saveFile = async () => { throw new Error("write denied"); };
  await assert.rejects(owner.saveActiveFileAs(), /write denied/u);
  assert.equal(tab.path, null); assert.equal(tab.title, "Untitled");
});

test("successful Save As keeps its new identity and returns success", async () => {
  const { owner, tab } = fixture();
  assert.equal(await owner.saveActiveFileAs(), true);
  assert.equal(tab.path, "/tmp/owned-save.txt"); assert.equal(tab.title, "owned-save.txt");
  assert.equal(tab.dirty, false);
});

test("changing tabs while the picker is open fails without writing", async () => {
  const { owner, tab } = fixture();
  let writes = 0;
  owner.rpc = async () => { writes++; };
  owner.showFileSelectorDialog = async () => { owner.activeTabId = "other"; return "/tmp/owned-save.txt"; };
  await assert.rejects(owner.saveActiveFileAs(), { code: "STALE_TARGET" });
  assert.equal(writes, 0); assert.equal(tab.path, null);
});

test("edits during an in-flight write remain dirty against the bytes actually written", async () => {
  const { owner, tab } = fixture();
  let written;
  owner.rpc = async (_method, input) => { written = input.content; tab.content = "new unsaved edit"; };
  assert.equal(await owner.saveFile(tab), true);
  assert.equal(written, "before"); assert.equal(tab.originalContent, "before");
  assert.equal(tab.content, "new unsaved edit"); assert.equal(tab.dirty, true);
});

test("picker cancellation does not change identity or write a file", async () => {
  const { owner, tab } = fixture();
  owner.showFileSelectorDialog = async () => null;
  owner.rpc = async () => assert.fail("cancel must not write");
  await owner.saveActiveFileAs();
  assert.equal(tab.path, null); assert.equal(tab.title, "Untitled");
});

// Save in the question about unsaved changes: only a stored document lets its tab or window close.
function closing(tabs, { fail = [], pick = null, choice = "save" } = {}) {
  const files = {}, alerts = [];
  const owner = Object.assign(Object.create(OsAppShellBase.prototype), {
    documentTabs: tabs.map(([id, path, text]) => ({ id, path, title: id, content: text, originalContent: "", dirty: true })),
    activeTabId: tabs[0][0], screen: tabs[0][2], config: { documentMode: true }, t: value => value, _log: { error() {} },
    emit() {}, _renderTabStrip() {}, scheduleSaveTabsState() {}, _isBinaryFile: () => false, newUntitledTab() {},
    _mountEditor(tab) { this.screen = tab.content; }, serializeEditorState() { return this.screen; },
    _alert: async text => { alerts.push(text); }, showFileSelectorDialog: async () => pick, showDialog: async () => choice,
    rpc: async (method, { filePath, content }) => { if (fail.includes(filePath)) throw new Error("disk full"); files[filePath] = content; }
  });
  return { owner, files, alerts, ids: () => owner.documentTabs.map(tab => tab.id) };
}

test("a failed Save keeps the tab, the window and the changes", async () => {
  const { owner, alerts, ids } = closing([["a", "/a.txt", "work"]], { fail: ["/a.txt"] });
  await owner.closeTab("a");
  assert.deepEqual(ids(), ["a"]); assert.equal(owner.documentTabs[0].content, "work"); assert.equal(owner.documentTabs[0].dirty, true);
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.equal(alerts.length, 2);
});

test("a Save the app itself refuses or the person cancels keeps the tab and the window", async () => {
  const { owner, ids } = closing([["a", "/a.txt", "work"]]);
  owner.saveFile = async () => false;   // Office: "Save anyway?" answered with Cancel
  await owner.closeTab("a");
  assert.deepEqual(ids(), ["a"]);
  assert.equal(await owner.handleAppRequestClose(), false);
});

test("Save All keeps the window when the second file fails", async () => {
  const { owner, files } = closing([["a", "/a.txt", "one"], ["b", "/b.txt", "two"]], { fail: ["/b.txt"] });
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.deepEqual(files, { "/a.txt": "one" }); assert.equal(owner.documentTabs[1].dirty, true);
});

test("closing a new tab that is not shown saves its own text, never the visible one's", async () => {
  const { owner, files, ids } = closing([["shown", "/shown.txt", "visible text"], ["new", null, "its own text"]], { pick: "/new.txt" });
  await owner.closeTab("new");
  assert.deepEqual(files, { "/new.txt": "its own text" });
  assert.deepEqual(ids(), ["shown"]); assert.equal(owner.activeTabId, "shown"); assert.equal(owner.screen, "visible text");
});

test("a tab closed meanwhile takes no other tab with it", async () => {
  const { owner, ids } = closing([["a", "/a.txt", "one"], ["b", "/b.txt", "two"], ["c", "/c.txt", "three"]], { choice: "discard" });
  owner.showDialog = async () => { owner.documentTabs.splice(0, 1); return "discard"; };
  await owner.closeTab("b");
  assert.deepEqual(ids(), ["c"]);
});

test("a stored document closes", async () => {
  const { owner, files, ids } = closing([["a", "/a.txt", "work"]]);
  assert.equal(await owner.handleAppRequestClose(), true);
  owner.documentTabs[0].dirty = true; await owner.closeTab("a");
  assert.deepEqual(ids(), []); assert.deepEqual(files, { "/a.txt": "work" });
});
