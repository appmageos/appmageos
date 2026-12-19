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
