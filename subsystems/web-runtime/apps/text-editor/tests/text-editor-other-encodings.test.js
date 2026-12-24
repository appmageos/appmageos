// Text Editor usage.md, "Files that are not UTF-8": they are shown for reading only and never written.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "@appmage/app-sdk";
import { editorComponent } from "./helpers/editor-component-fixture.js";

const file = "/home/u/old.txt";

function open(t, bytes, name = file) {
  const alerts = [], writes = [], notices = [];
  t.mock.method(OsAppShellBase.prototype, "readDocumentFile", async (_path, encoding) => (encoding === "base64" ? Buffer.from(bytes).toString("base64") : new TextDecoder().decode(bytes)));
  const app = editorComponent();
  t.after(() => app.destroy());
  Object.assign(app, { t: (text, values = {}) => text.replace("{name}", values.name), _renderTabStrip() {}, _updateMenu() {}, scheduleSaveTabsState() {},
    _alert: async (text) => { alerts.push(text); }, selectTab(id) { this.activeTabId = id; }, _showNotice: (text) => notices.push(text),
    rpc: async (method, params) => { if (/write/u.test(method)) writes.push(params); return {}; } });
  app.documentTabs = [];
  return { app, alerts, writes, notices, load: () => app.loadFile(name) };
}

test("a file in another encoding is never written over", async (t) => {
  const { app, alerts, writes, load } = open(t, Buffer.from("caf\xe9 cr\xe8me", "latin1"));
  const tab = await load();
  tab.content = "changed"; tab.dirty = true;
  assert.equal(await app.saveFile(tab), false);
  assert.match(alerts[0], /“old\.txt” isn't stored as UTF-8/u);
  assert.equal(await app.saveFile(tab, { notifyOnError: false }), false);
  assert.equal(alerts.length, 1, "auto-save does not open a dialog");
  app._renderingTabId = tab.id;
  await assert.rejects(app.saveAgentDocumentAs(file, { replace: true }), { code: "ENCODING_NOT_SUPPORTED" });
  assert.deepEqual(writes, []);
});

test("it opens as source for reading only, with a note above the text", async (t) => {
  const { app, notices, load } = open(t, Buffer.from("caf\xe9", "latin1"), "/home/u/old.md");
  const tab = await load();
  assert.equal(tab.mode, "wysiwyg");
  const extensions = [];
  const before = { window: globalThis.window, document: globalThis.document, frame: globalThis.requestAnimationFrame };
  t.after(() => { globalThis.window = before.window; globalThis.document = before.document; globalThis.requestAnimationFrame = before.frame; });
  const extension = () => ({});
  class EditorView { static contentAttributes = { of: extension }; static updateListener = { of: extension }; }
  globalThis.window = { CodeMirror: { ...Object.fromEntries(["lineNumbers", "highlightActiveLine", "highlightActiveLineGutter", "drawSelection", "dropCursor", "rectangularSelection", "crosshairCursor", "history"].map((name) => [name, extension])),
    EditorView, keymap: { of: extension }, defaultKeymap: [], historyKeymap: [], languages: { markdown: extension },
    EditorState: { readOnly: { of: (value) => ({ readOnly: value }) }, create: (state) => { extensions.push(...state.extensions); return state; } } } };
  globalThis.document = { documentElement: { getAttribute: () => "light" }, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => {};
  const part = () => ({ setAttribute() {}, dataset: {}, replaceChildren() {} });
  Object.assign(app, { cmWrapper: part(), ttWrapper: part(), cmContainer: part(), btnModeWysiwyg: part(), btnModeCode: part(), statusMode: {}, searchPanel: part(), _destroyEditors() {}, _refreshChangeBar() {}, updateCursorPos() {} });
  app._mountEditor(tab);
  assert.equal(tab.mode, "code");
  assert.ok(extensions.some((entry) => entry.readOnly === true));
  assert.match(notices[0], /not change it/u);
});

test("a UTF-8 file that holds the replacement character itself can be changed", async (t) => {
  const { app, writes, load } = open(t, Buffer.from("a \uFFFD b", "utf8"));
  const tab = await load();
  tab.content = "changed"; tab.dirty = true; app.flushActiveEditorToTab = () => {};
  assert.equal(await app.saveFile(tab), true);
  assert.equal(writes.length, 1);
});

test("while a file is read again, and when that can't be finished, nothing is saved over it", async (t) => {
  const { app, writes, load } = open(t, Buffer.from("caf\xe9", "latin1"));
  const tab = await load();
  let second;
  t.mock.method(OsAppShellBase.prototype, "readDocumentFile", async (_path, encoding) => (encoding === "base64" ? new Promise((resolve, reject) => { second = { resolve, reject }; }) : "caf\uFFFD"));
  tab.dirty = true;
  const again = app.readDocumentFile(file);
  await new Promise(setImmediate);
  assert.equal(await app.saveFile(tab, { notifyOnError: false }), false);
  second.reject(new Error("the disk is gone"));
  await assert.rejects(again, /disk is gone/u);
  assert.equal(await app.saveFile(tab, { notifyOnError: false }), false);
  assert.deepEqual(writes, []);
});
