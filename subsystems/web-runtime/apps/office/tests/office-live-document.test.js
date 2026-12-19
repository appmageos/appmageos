import test from "node:test";
import assert from "node:assert/strict";
import { createOfficeFixture } from "./office-fixture.mjs";

// EDITOR-live: a document open in Office follows its file. A clean tab reopens the new bytes in place; a tab with
// unsaved changes keeps them and asks (Reload / Keep Mine); Office's own saves are not mistaken for outside changes.

function setup(t) {
  const app = createOfficeFixture(t);
  const handlers = new Map();
  const socket = { on: (name, fn) => handlers.set(name, fn), off: name => handlers.delete(name) };
  const disk = { "/home/u/report.csv": "a,b\n1,2\n" };
  const opened = [];
  const bar = { shown: null, show(message, actions) { this.shown = { message, actions: actions.map(a => a.id), run: Object.fromEntries(actions.map(a => [a.id, a.run])) }; }, hide() { this.shown = null; } };
  Object.assign(app, {
    appClient: { rpcClient: { socket } }, t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => vars[key] ?? ""),
    rpc: async () => ({ success: true }), readDocumentFile: async p => disk[p], changeBar: bar, setWindowTitle() {},
    mountEditor() { const tab = this.currentTab; opened.push(tab.content); this._refreshChangeBar(); }
  });
  const tab = { id: "doc-1", path: "/home/u/report.csv", title: "report.csv", content: null, docType: "sheets", mode: "office", dirty: false };
  app.documentTabs = [tab];
  app.activeTabId = tab.id;
  app._diskBaseline.set(tab.path, disk[tab.path]);   // what the mount read
  app._startLiveDocuments();
  app.liveDocs.sync([tab.path]);
  const change = async content => {
    disk[tab.path] = content;
    handlers.get("directory-changed")({ event: "change", itemPath: tab.path });
    await new Promise(resolve => setTimeout(resolve, 100));
    await app.liveDocs.queues.get(tab.path);
  };
  return { app, tab, bar, opened, change, disk };
}

test("a clean Office tab reopens the changed file in place", async t => {
  const { app, tab, opened, change } = setup(t);
  await change("a,b\n1,2\n3,4\n");
  assert.deepEqual(opened, ["a,b\n1,2\n3,4\n"]);
  assert.equal(tab.dirty, false);
  await change("a,b\n1,2\n3,4\n");
  assert.equal(opened.length, 1, "the same bytes again (e.g. Office's own save) do not reload");
  app.liveDocs.dispose();
});

test("an Office tab with unsaved changes keeps them and asks; Reload takes the file", async t => {
  const { app, tab, bar, opened, change } = setup(t);
  tab.dirty = true;
  await change("x,y\n");
  assert.deepEqual(opened, [], "unsaved work is never replaced silently");
  assert.deepEqual(bar.shown.actions, ["reload", "keep"]);
  bar.shown.run.reload();
  assert.deepEqual(opened, ["x,y\n"]);
  assert.equal(tab.dirty, false);
  assert.equal(bar.shown, null);
  app.liveDocs.dispose();
});
