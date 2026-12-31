import test from "node:test";
import assert from "node:assert/strict";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";

// Exercise production lifecycle methods, not a reimplementation in a mock base.
// Rendering, persistence scheduling and native consent are isolated seams.
function fixture() {
  const app = Object.create(OsTextEditorApp.prototype);
  Object.assign(app, { config: { documentMode: true, defaultTabTitle: "Untitled" }, documentTabs: [], tabs: [],
    activeTabId: null, destroyed: false, t: value => value, log: { error() {}, warn() {} },
    emit() {}, renderTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, mountEditor() {},
    serializeEditorState: tab => tab.content });
  app.newUntitledTab();
  return app;
}

test("Text Editor production tab creation and code-change dirty tracking", () => {
  const app = fixture();
  assert.equal(app.documentTabs.length, 1); assert.equal(app.currentTab.dirty, false);
  assert.equal(app.currentTab.title, "Untitled");
  app._onCodeChanged("hello world");
  assert.equal(app.currentTab.content, "hello world"); assert.equal(app.currentTab.dirty, true);
  app._onCodeChanged(""); assert.equal(app.currentTab.dirty, false);
});

test("Text Editor production clean last-tab close creates a distinct clean tab without consent", async () => {
  const app = fixture(); const before = app.currentTab.id;
  app._showUnsavedDialog = () => { throw new Error("clean close must not prompt"); };
  await app.closeTab(before);
  assert.equal(app.documentTabs.length, 1); assert.notEqual(app.currentTab.id, before);
  assert.equal(app.currentTab.dirty, false);
});

test("Text Editor production dirty discard closes without saving", async () => {
  const app = fixture(); const before = app.currentTab.id; app._onCodeChanged("owned text");
  app._showUnsavedDialog = async () => "discard";
  app.saveFile = () => { throw new Error("discard must not write"); };
  await app.closeTab(before);
  assert.equal(app.documentTabs.length, 1); assert.notEqual(app.currentTab.id, before);
  assert.equal(app.currentTab.dirty, false);
});

test("Text Editor production dirty cancel preserves exact record and buffer", async () => {
  const app = fixture(); const before = app.currentTab; app._onCodeChanged("owned text");
  app._showUnsavedDialog = async () => "cancel";
  await app.closeTab(before.id);
  assert.equal(app.currentTab, before); assert.equal(before.dirty, true); assert.equal(before.content, "owned text");
});

test("Text Editor production path-bound Save then close uses the exact dirty record", async () => {
  const app = fixture(); const before = app.currentTab;
  before.path = "/owned/test.txt"; app._onCodeChanged("owned text"); let saved = null;
  app._showUnsavedDialog = async () => "save";
  app.saveFile = async tab => { saved = tab; tab.dirty = false; return true; };
  // Save on close is the app's own Save (the same command as Ctrl+S).
  Object.assign(app, { runCommand: async (id, { filePath }) => { assert.deepEqual([id, filePath], ["document.save", before.path]); return app.saveFile(app.currentTab); } });
  await app.closeTab(before.id);
  assert.equal(saved, before); assert.equal(app.documentTabs.includes(before), false);
  assert.equal(app.currentTab.dirty, false);
});

test("Text Editor production window close permits a clean exit without consent", async () => {
  const app = fixture(); app._showUnsavedDialog = () => { throw new Error("clean exit must not prompt"); };
  assert.equal(await app.handleAppRequestClose(), true);
});

test("Text Editor production window close cancel preserves dirty data", async () => {
  const app = fixture(); app._onCodeChanged("owned text"); app._showUnsavedDialog = async () => "cancel";
  assert.equal(await app.handleAppRequestClose(), false); assert.equal(app.currentTab.content, "owned text");
});

test("Text Editor production window close allows explicitly approved discard", async () => {
  const app = fixture(); app._onCodeChanged("owned text"); app._showUnsavedDialog = async () => "discard";
  assert.equal(await app.handleAppRequestClose(), true);
});
