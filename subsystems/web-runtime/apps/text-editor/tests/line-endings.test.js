// Spec: docs/usage.md "Line endings".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { editorComponent } from "./helpers/editor-component-fixture.js";

/** The real CodeMirror state in a window without a screen. */
function mounted(content, textFormat) {
  const page = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame };
  const element = () => ({ style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, replaceChildren() {}, offsetHeight: 0 });
  Object.assign(globalThis, { document: { documentElement: { style: {}, getAttribute: () => "dark" }, createElement: element, head: {}, removeEventListener() {} }, window: globalThis, requestAnimationFrame: () => 0,
    ResizeObserver: class { observe() {} disconnect() {} } });
  try {
    if (!globalThis.CodeMirror) (0, eval)(readFileSync(new URL("../src/client/vendor/codemirror.js", import.meta.url), "utf8"));
    const real = globalThis.CodeMirror;
    class View {
      constructor({ state }) { this.state = state; }
      dispatch(...specs) { const tr = specs[0]?.state ? specs[0] : this.state.update(...specs); this.state = tr.state; if (tr.docChanged) View.app._onCodeChanged(this.state.doc.toString()); }
      focus() {} destroy() {}
    }
    for (const name of ["contentAttributes", "updateListener", "clipboardInputFilter", "perLineTextDirection", "decorations"]) View[name] = real.EditorView[name];
    globalThis.CodeMirror = { ...real, EditorView: View };
    try {
      const app = View.app = editorComponent();
      const tab = { id: "doc-1", path: "/h/a.txt", title: "a.txt", content, originalContent: content, mode: "code", dirty: false, textFormat, diskFormat: textFormat };
      app.documentTabs = [tab]; app.activeTabId = tab.id; app._renderingTabId = tab.id; app.cmContainer = element();
      app._mountCodeMirror(tab, ".txt");
      return { app, tab };
    } finally { globalThis.CodeMirror = real; }
  } finally { Object.assign(globalThis, page); }
}

test("a file with mixed line endings comes out of the editor as it went in, but for the edited line", () => {
  const { app, tab } = mounted("one\r\ntwo\nthree\rfour");
  assert.equal(app.serializeEditorState(tab), "one\r\ntwo\nthree\rfour");
  app.cmEditor.state = app.cmEditor.state.update({ changes: { from: 3, insert: "!" } }).state;
  assert.equal(app.serializeEditorState(tab), "one!\r\ntwo\nthree\rfour");
});

test("the status bar and the state name Windows line endings, and converting the encoding keeps them", async () => {
  const { app, tab } = mounted("one\ntwo", { encoding: "windows-1252", bom: false, eol: "crlf" });
  assert.equal(app._formatLabel(), "Windows-1252 · CRLF");
  const written = [];
  Object.assign(app, { _renderTabStrip() {}, scheduleSaveTabsState() {}, rpc: async (method, params) => { written.push(params); return {}; } });
  await app.setDocumentEncoding({ encoding: "utf-8" });
  assert.equal(app._formatLabel(), "UTF-8 · CRLF");
  assert.deepEqual([written.at(-1).content, written.at(-1).encoding], ["one\r\ntwo", "utf8"]);
  assert.equal(app.model.snapshot().tabs[0].lineEndings, "CRLF");
  tab.textFormat = null;
  assert.equal(app._formatLabel(), "UTF-8");
});

const CRLF = { encoding: "utf-8", bom: false, eol: "crlf" };

/** The file `disk` (as stored) open in the real editor, with the real check for outside changes. */
async function opened(disk) {
  const uniform = disk.includes("\r\n") && !/(?<!\r)\n/u.test(disk);
  const { app, tab } = mounted(uniform ? disk.replaceAll("\r\n", "\n") : disk, uniform ? CRLF : { encoding: "utf-8", bom: false });
  const files = { [tab.path]: disk };
  Object.assign(app, { _renderTabStrip() {}, _updateMenu() {}, scheduleSaveTabsState() {}, _scheduleAutoSave() {}, _flashCode() {}, keepDraft() {}, t: text => text, _alert: async () => {},
    readDocumentFile: async path => files[path], markActiveTabDirty(dirty) { tab.dirty = dirty; },
    rpc: async (method, params) => { if (method === "FileManagerRpc.writeFile") files[params.filePath] = params.content; return {}; } });
  const watch = app._startLiveDocuments();
  return { app, tab, disk: () => files[tab.path], outside: async text => { files[tab.path] = text; return watch.checkNow(tab.path); },
    type: (at, insert) => app.cmEditor.dispatch({ changes: { from: at, insert }, userEvent: "input.type" }),
    undo: () => globalThis.CodeMirror.historyKeymap.find(key => key.key === "Mod-z").run({ state: app.cmEditor.state, dispatch: tr => app.cmEditor.dispatch(tr) }),
    save: () => app.saveFile(tab) };
}

test("another program adds an ordinary line to an open Windows file: a later save keeps every other ending", async () => {
  const f = await opened("one\r\ntwo\r\nthree\r\n");
  await f.outside("one\r\ntwo\r\nthree\r\nfour\n");
  assert.equal(f.tab.dirty, false);
  f.type(0, "X");
  assert.equal(await f.save(), true);
  assert.equal(f.disk(), "Xone\r\ntwo\r\nthree\r\nfour\n");
  f.undo(); f.undo();
  assert.equal(await f.save(), true);
  assert.equal(f.disk(), "one\r\ntwo\r\nthree\r\n", "undo takes back the line, not the endings of the file");
});

test("with unsaved changes elsewhere the outside line is merged in, and the endings stay", async () => {
  const f = await opened("one\r\ntwo\r\nthree\r\n");
  f.type(0, "X");
  await f.outside("one\r\ntwo\r\nthree\r\nfour\n");
  assert.equal(f.app._conflicts.size, 0);
  assert.equal(await f.save(), true);
  assert.equal(f.disk(), "Xone\r\ntwo\r\nthree\r\nfour\n");
});

test("Keep Mine keeps the endings the person's text had, Reload takes the file's", async () => {
  for (const [choice, expected] of [["keep", "Xone\r\ntwo\r\n"], ["reload", "Yone\ntwo\r\n"]]) {
    const f = await opened("one\r\ntwo\r\n");
    f.type(0, "X");
    await f.outside("Yone\ntwo\r\n");
    assert.equal(f.app._conflicts.size, 1);
    assert.equal(f.app._formatLabel(), "UTF-8 · CRLF", "until the person chose, the tab stays as it was");
    f.app.resolveConflict(f.tab.id, choice);
    assert.equal(await f.save(), true);
    assert.equal(f.disk(), expected, choice);
  }
});

test("a file whose endings were all changed outside is followed, also with unsaved changes", async () => {
  const f = await opened("one\r\ntwo\r\n");
  f.type(0, "X");
  await f.outside("one\ntwo\n");
  await f.save();
  assert.equal(f.disk(), "Xone\ntwo\n");
  await f.outside("Xone\r\ntwo\r\nthree\r\n");
  f.type(0, "Y");
  await f.save();
  assert.equal(f.disk(), "YXone\r\ntwo\r\nthree\r\n");
});

test("a kept text comes back after a restart with its own line endings", async () => {
  const f = await opened("one\r\ntwo\r\n");
  f.type(0, "X");
  await f.outside("Yone\ntwo\r\n");
  f.app.resolveConflict(f.tab.id, "keep");
  const { textFormat, diskFormat, content, originalContent } = f.tab;
  const again = { id: "doc-2", path: f.tab.path, textFormat, diskFormat };
  await f.app.applyDraft(again, { content, base: originalContent });
  assert.equal(again.textFormat.eol, "crlf");
});

test("rich text writes one ending: the one most lines of a mixed file have", () => {
  const { app, tab } = mounted("one\r\ntwo\r\nthree\n");
  assert.equal(app._richLines(tab, "one!\ntwo\nthree\n"), "one!\r\ntwo\r\nthree\r\n");
  tab.content = "one\ntwo\n";
  assert.equal(app._richLines(tab, "one!\n"), "one!\n");
});

test("pasted Windows text gets the usual ending", () => {
  const { app } = mounted("one\n");
  const filters = app.cmEditor.state.facet(globalThis.CodeMirror.EditorView.clipboardInputFilter);
  assert.equal(filters.reduce((text, filter) => filter(text, app.cmEditor.state), "a\r\nb"), "a\nb");
});
