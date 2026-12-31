import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { editorComponent } from "./helpers/editor-component-fixture.js";
import { TextEditorModel } from "../src/client/TextEditorModel.js";
import { createChangeBar } from "@appmage/app-sdk";

// Live documents (EDITOR-live): the Assistant or another program changes the file of an OPEN document and the person
// sees it at once; unsaved edits are merged or protected; auto-save keeps the file current; the Assistant can also edit
// the open buffer directly. These tests drive the real OsTextEditorApp methods with a CodeMirror-shaped engine.

let saved;
beforeEach(() => {
  saved = new Map(["window", "localStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.window = { ...(globalThis.window || {}), CodeMirror: { historyKeymap: [] } };
});
afterEach(() => { for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });

class FakeSocket {
  constructor() { this.handlers = new Map(); }
  on(name, fn) { (this.handlers.get(name) || this.handlers.set(name, new Set()).get(name)).add(fn); }
  off(name, fn) { this.handlers.get(name)?.delete(fn); }
  emit(name, payload) { for (const fn of this.handlers.get(name) || []) fn(payload); }
}

/** CodeMirror-shaped: immutable-ish doc, a selection that is MAPPED through changes, one history entry per dispatch. */
class FakeCm {
  constructor(app, text) { this.app = app; this.text = text; this.head = 0; this.undoStack = []; this.dispatched = []; }
  get state() { const text = this.text; return { doc: { toString: () => text, length: text.length, eq: other => other?.toString() === text }, selection: { main: { head: this.head, from: this.head, to: this.head } } }; }
  dispatch(tr) {
    this.dispatched.push(tr);
    const list = (Array.isArray(tr.changes) ? tr.changes : [tr.changes]).filter(Boolean);
    this.undoStack.push(this.text);
    let text = this.text, head = this.head;
    for (const change of [...list].sort((a, b) => b.from - a.from)) {
      text = text.slice(0, change.from) + change.insert + text.slice(change.to);
      if (head >= change.to) head += change.insert.length - (change.to - change.from);
      else if (head > change.from) head = change.from + change.insert.length;
    }
    this.text = text; this.head = head;
    this.app._onCodeChanged(text);   // CodeMirror's updateListener
  }
  type(at, insert) { this.dispatch({ changes: { from: at, to: at, insert } }); }
  undo() { this.text = this.undoStack.pop(); this.app._onCodeChanged(this.text); }
  focus() {}
  destroy() {}
}

class FakeElement {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.hidden = false; this.textContent = ""; this.listeners = {}; this.style = {}; }
  setAttribute(name, value) { this.attributes[name] = value; }
  appendChild(child) { this.children.push(child); child.parent = this; return child; }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelectorAll(selector) { return selector === "button" ? this.children.filter(child => child.tag === "button") : []; }
  click() { this.listeners.click?.(); }
}
const fakeDocument = { createElement: tag => new FakeElement(tag) };

function build({ disk = {}, tabs } = {}) {
  const app = editorComponent();
  const socket = new FakeSocket();
  const rpcCalls = [];
  const written = [];
  const files = { ...disk };
  const mk = (filePath, content) => ({ id: `doc-${Math.random().toString(36).slice(2, 8)}`, path: filePath, title: filePath ? filePath.split("/").pop() : "Untitled", content, originalContent: content, mode: "code", dirty: false });
  app.documentTabs = (tabs || [["/home/u/notes.txt", files["/home/u/notes.txt"] ?? "alpha\nbeta\ngamma\n"]]).map(([p, c]) => mk(p, c));
  const engines = new Map();
  const mount = tab => {
    app.activeTabId = tab.id; app._renderingTabId = tab.id;
    if (!engines.has(tab.id)) engines.set(tab.id, new FakeCm(app, tab.content));
    app.cmEditor = engines.get(tab.id); app.ttEditor = null;
  };
  Object.assign(app, {
    destroyed: false, t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => vars[key] ?? ""), log: { warn() {}, error() {}, info() {}, debug() {} }, config: {},
    appClient: { rpcClient: { socket } }, statusLive: { textContent: "" }, statusPos: { textContent: "Ln 1, Col 1" },
    searchPanel: { dataset: { open: "false" } }, bottomDrawer: { dataset: {} }, findInput: { value: "" },
    readDocumentFile: async filePath => { if (!(filePath in files)) throw new Error("ENOENT"); return files[filePath]; },
    rpc: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "FileManagerRpc.writeFile") { written.push(params); files[params.filePath] = params.content; return { success: true }; }
      if (method === "FileManagerRpc.readFile") return { content: files[params.filePath] };
      return { success: true };
    },
    scheduleSaveTabsState() {}, _updateMenu() {}, _isBinaryFile: () => false
  });
  app.changeBar = createChangeBar(fakeDocument);
  app.selectTab = id => mount(app.documentTabs.find(tab => tab.id === id));
  app.newUntitledTab = (content = "") => { const tab = mk(null, content); app.documentTabs.push(tab); app.selectTab(tab.id); };
  Object.defineProperty(app, "currentTab", { configurable: true, get: () => app.documentTabs.find(tab => tab.id === app.activeTabId) || null });
  for (const tab of app.documentTabs) if (tab.path && !(tab.path in files)) files[tab.path] = tab.content;
  mount(app.documentTabs[0]);
  app.model.dispose();
  app.model = new TextEditorModel({ app, richExtensions: [".md"] });
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return { app, socket, rpcCalls, written, files, engines, tab: app.documentTabs[0], cm: () => app.cmEditor };
}

/** The Assistant (or anything) writes the file; the server's folder watcher reports it. Resolves once the app handled it. */
async function writeOnDisk(fixture, filePath, content, { assistant = false } = {}) {
  fixture.files[filePath] = content;
  if (assistant) fixture.socket.emit("document-file-written", { path: filePath });
  fixture.socket.emit("directory-changed", { directoryPath: filePath.slice(0, filePath.lastIndexOf("/")), event: "change", itemPath: filePath });
  await new Promise(resolve => setTimeout(resolve, 120));
  await fixture.app.liveDocs.queues.get(filePath);
}

test("an open document's folder is watched through the server watcher, once per folder, and unwatched when closed", async () => {
  const fixture = build({ tabs: [["/home/u/a.txt", "a\n"], ["/home/u/b.txt", "b\n"], ["/home/u/docs/c.md", "c\n"]] });
  fixture.app._startLiveDocuments();
  const watched = fixture.rpcCalls.filter(call => call.method === "FileManagerRpc.watchDirectory").map(call => call.params.directoryPath).sort();
  assert.deepEqual(watched, ["/home/u", "/home/u/docs"]);
  fixture.app.liveDocs.sync(["/home/u/a.txt"]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fixture.rpcCalls.filter(call => call.method === "FileManagerRpc.unwatchDirectory").map(call => call.params.directoryPath), ["/home/u/docs"]);
  fixture.app.liveDocs.dispose();
});

test("a clean open document shows an outside edit at once, as one minimal change that keeps the cursor", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.cm().head = fixture.cm().text.indexOf("gamma");   // cursor on the last line
  await writeOnDisk(fixture, "/home/u/notes.txt", "ALPHA\nbeta\ngamma\n");
  assert.equal(fixture.cm().text, "ALPHA\nbeta\ngamma\n", "the buffer shows the change without reopening");
  assert.equal(fixture.tab.dirty, false, "the tab is clean: buffer and file agree");
  assert.equal(fixture.tab.originalContent, "ALPHA\nbeta\ngamma\n");
  assert.equal(fixture.cm().head, "ALPHA\nbeta\n".length, "the cursor stays on the same text");
  assert.deepEqual(fixture.cm().dispatched.at(-1).changes, [{ from: 0, to: 5, insert: "ALPHA" }], "only the changed characters are replaced");
  assert.equal(fixture.cm().undoStack.length, 1, "one undo step reverts it");
  assert.equal(fixture.written.length, 0, "a reload never writes the file");
  fixture.app.liveDocs.dispose();
});

test("the editor's own save is not mistaken for an outside change", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.cm().type(0, "x");
  await fixture.app.saveFile(fixture.tab, { notifyOnError: false });
  const dispatches = fixture.cm().dispatched.length;
  await writeOnDisk(fixture, "/home/u/notes.txt", fixture.files["/home/u/notes.txt"]);
  assert.equal(fixture.cm().dispatched.length, dispatches);
  assert.equal(fixture.tab.dirty, false);
  fixture.app.liveDocs.dispose();
});

test("an Assistant edit while the person has unsaved edits elsewhere is merged: both changes stay", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.app._autoSave = false;
  fixture.cm().type(fixture.cm().text.length, "delta\n");   // the person's unsaved line at the end
  assert.equal(fixture.tab.dirty, true);
  await writeOnDisk(fixture, "/home/u/notes.txt", "alpha\nBETA (Assistant)\ngamma\n", { assistant: true });
  assert.equal(fixture.cm().text, "alpha\nBETA (Assistant)\ngamma\ndelta\n");
  assert.equal(fixture.tab.originalContent, "alpha\nBETA (Assistant)\ngamma\n");
  assert.equal(fixture.tab.dirty, true, "the person's line is still unsaved");
  assert.match(fixture.app.statusLive.textContent, /Assistant edited notes\.txt; your unsaved edits were kept/u);
  fixture.app.liveDocs.dispose();
});

test("overlapping edits are never silently overwritten: the bar offers Reload / Keep Mine / Compare and auto-save waits", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.cm().dispatch({ changes: [{ from: 6, to: 10, insert: "mine" }] });   // beta -> mine
  await writeOnDisk(fixture, "/home/u/notes.txt", "alpha\ntheirs\ngamma\n");
  assert.equal(fixture.cm().text, "alpha\nmine\ngamma\n", "the buffer keeps the person's text");
  assert.equal(fixture.app.model.snapshot().tabs[0].changedOnDisk, true);
  assert.equal(await fixture.app.autoSaveTab(fixture.tab.id), false, "auto-save does not overwrite the outside change");
  assert.equal(fixture.written.length, 0);
  assert.equal(fixture.app.changeBar.visible, true);
  assert.deepEqual(fixture.app.changeBar.element.children.filter(c => c.tag === "button").map(c => c.dataset.action), ["reload", "keep", "compare"]);
  fixture.app.resolveConflict(fixture.tab.id, "compare");
  assert.equal(fixture.app.currentTab.content, "alpha\ntheirs\ngamma\n", "Compare opens the disk version beside it");
  fixture.app.selectTab(fixture.tab.id);
  fixture.app.resolveConflict(fixture.tab.id, "reload");
  assert.equal(fixture.cm().text, "alpha\ntheirs\ngamma\n");
  assert.equal(fixture.tab.dirty, false);
  assert.equal(fixture.app.model.snapshot().tabs[0].changedOnDisk, false);
  fixture.app.liveDocs.dispose();
});

/** A document with "mine" typed over the line that "theirs" changed on disk. */
async function clash(options) {
  const fixture = build(options);
  fixture.app._startLiveDocuments();
  fixture.app._autoSave = false;
  fixture.cm().dispatch({ changes: [{ from: 6, to: 10, insert: "mine" }] });
  await writeOnDisk(fixture, fixture.tab.path, "alpha\ntheirs\ngamma\n");
  return { ...fixture, run: (id, input = {}) => fixture.app.applicationContract.execute(id, input) };
}
const refused = code => error => error.code === code;
const disk = (fixture, id = String(fixture.tab.id)) => fixture.app.model.snapshot().tabs.find(tab => tab.id === id).diskVersion;
const documentOf = (fixture, id = fixture.app.model.snapshot().activeTabId) => fixture.app.model.snapshot().tabs.find(tab => tab.id === id).document;

test("the three choices of the bar are commands: Compare decides nothing, Reload takes the disk, Keep leaves the text", async () => {
  const one = await clash();
  const id = String(one.tab.id);
  const compared = await one.run("text-editor.disk-change.compare");
  assert.equal(compared.verification.passed, true);
  assert.equal(one.app.currentTab.content, "alpha\ntheirs\ngamma\n");
  assert.equal(one.app.currentTab.path, null);
  assert.equal(one.app.model.snapshot().tabs[0].changedOnDisk, true, "still to be decided");
  // the comparison is the active tab now; the only document that waits is meant
  const reloaded = await one.run("text-editor.disk-change.reload", { document: documentOf(one, id) });
  assert.equal(reloaded.verification.passed, true);
  assert.equal(reloaded.result.tabId, id);
  assert.equal(one.tab.content, "alpha\ntheirs\ngamma\n");
  assert.equal(one.tab.dirty, false);
  assert.equal(one.written.length, 0);
  await assert.rejects(one.run("text-editor.disk-change.reload", { document: documentOf(one, id) }), refused("CONTROL_NOT_ACTIONABLE"), "nothing waits any more");
  one.app.liveDocs.dispose();

  const two = await clash();
  await assert.rejects(two.run("text-editor.disk-change.keep", { path: "/home/u/other.txt", diskVersion: disk(two) }), refused("STALE_TARGET"), "the file that would be written is the one named");
  assert.equal(two.app.model.snapshot().tabs[0].changedOnDisk, true);
  const kept = await two.run("text-editor.disk-change.keep", { tabId: String(two.tab.id), path: two.tab.path, diskVersion: disk(two) });
  assert.equal(kept.verification.passed, true);
  assert.equal(kept.result.savesByItself, false, "Auto Save is off: the caller has to save");
  assert.equal(two.cm().text, "alpha\nmine\ngamma\n");
  assert.equal(two.tab.dirty, true);
  assert.equal(two.files["/home/u/notes.txt"], "alpha\ntheirs\ngamma\n", "the file is written by the next save, not by the choice");
  two.app.liveDocs.dispose();
});

test("a choice names its document: one that doesn't wait, or one of several, is refused and nothing changes", async () => {
  const fixture = await clash({ tabs: [["/home/u/notes.txt", "alpha\nbeta\ngamma\n"], ["/home/u/b.txt", "alpha\nbeta\ngamma\n"], ["/home/u/c.txt", "c\n"]] });
  const [, second, third] = fixture.app.documentTabs;
  await assert.rejects(fixture.run("text-editor.disk-change.keep", { tabId: String(third.id), path: third.path, diskVersion: 1 }), refused("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(fixture.run("text-editor.disk-change.keep", { tabId: "gone", path: "/home/u/notes.txt", diskVersion: 1 }), refused("TARGET_NOT_FOUND"));
  Object.assign(second, { content: "alpha\nmine\ngamma\n", dirty: true });
  await writeOnDisk(fixture, second.path, "alpha\ntheirs\ngamma\n");
  fixture.app.selectTab(third.id);
  await assert.rejects(fixture.run("text-editor.disk-change.reload"), refused("INVALID_COMMAND_INPUT"), "it never says by itself which one is meant");
  assert.deepEqual(fixture.app.model.snapshot().tabs.map(tab => tab.changedOnDisk), [true, true, false]);
  assert.equal(second.content, "alpha\nmine\ngamma\n");
  fixture.app.liveDocs.dispose();
});

test("the bar's buttons run the same commands; what can lose text is asked about, Compare is not", async () => {
  const fixture = await clash();
  const ran = [];
  fixture.app.runCommand = (id, input) => { ran.push([id, input.tabId ?? input.document.tabId]); return Promise.resolve(null); };
  for (const button of fixture.app.changeBar.element.children.filter(child => child.tag === "button")) button.click();
  const id = String(fixture.tab.id);
  assert.deepEqual(ran, [["text-editor.disk-change.reload", id], ["text-editor.disk-change.keep", id], ["text-editor.disk-change.compare", id]]);
  const risk = name => fixture.app.applicationContract.commands.get(`text-editor.disk-change.${name}`).risk;
  assert.deepEqual([risk("reload"), risk("keep"), risk("compare")], ["destructive", "destructive", "local-write"]);
  fixture.app.liveDocs.dispose();
});

test("Keep Mine writes the person's version over the outside change", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.app._autoSave = false;
  fixture.cm().dispatch({ changes: [{ from: 6, to: 10, insert: "mine" }] });
  await writeOnDisk(fixture, "/home/u/notes.txt", "alpha\ntheirs\ngamma\n");
  fixture.app.resolveConflict(fixture.tab.id, "keep");
  fixture.app._autoSave = true;
  assert.equal(await fixture.app.autoSaveTab(fixture.tab.id), true);
  assert.equal(fixture.files["/home/u/notes.txt"], "alpha\nmine\ngamma\n");
  fixture.app.liveDocs.dispose();
});

test("auto-save is on by default and writes the latest text about a second after the last change", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  assert.equal(fixture.app.model.snapshot().autoSave, true);
  fixture.cm().type(0, "draft ");
  assert.equal(fixture.written.length, 0, "not on every keystroke");
  await new Promise(resolve => setTimeout(resolve, 1250));
  assert.equal(fixture.files["/home/u/notes.txt"], "draft alpha\nbeta\ngamma\n", "the file (what the Assistant reads) has the person's text");
  assert.equal(fixture.tab.dirty, false);
  fixture.app.liveDocs.dispose();
});

test("auto-save first picks up an Assistant write it has not seen yet, so that edit is merged, never overwritten", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.app._autoSave = false;
  fixture.cm().type(fixture.cm().text.length, "delta\n");
  fixture.files["/home/u/notes.txt"] = "alpha\nbeta (Assistant)\ngamma\n";   // written, watcher event not yet delivered
  fixture.app._autoSave = true;
  assert.equal(await fixture.app.autoSaveTab(fixture.tab.id), true);
  assert.equal(fixture.files["/home/u/notes.txt"], "alpha\nbeta (Assistant)\ngamma\ndelta\n");
  assert.equal(fixture.cm().text, "alpha\nbeta (Assistant)\ngamma\ndelta\n");
  fixture.app.liveDocs.dispose();
});

test("text-editor.view.auto-save turns it off and the choice is remembered", async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const fixture = build();
  await fixture.app.applicationContract.execute("text-editor.view.auto-save", { enabled: false });
  assert.equal(fixture.app.model.snapshot().autoSave, false);
  assert.equal(store.get("appmage.textEditor.autoSave"), "off");
  fixture.cm().type(0, "x");
  await new Promise(resolve => setTimeout(resolve, 1150));
  assert.equal(fixture.written.length, 0);
});

test("the Assistant edits the open buffer with text-editor.document.replace-text: live, one undo step, verified, then saved", async () => {
  const fixture = build();
  fixture.app._startLiveDocuments();
  fixture.cm().type(0, "my ");   // the person's unsaved edit stays
  const result = await fixture.app.applicationContract.execute("text-editor.document.replace-text", { path: "/home/u/notes.txt", find: "beta", replace: "beta, checked by the Assistant" });
  assert.equal(result.verification?.passed ?? true, true);
  assert.equal(fixture.cm().text, "my alpha\nbeta, checked by the Assistant\ngamma\n");
  assert.equal(fixture.tab.dirty, true);
  fixture.cm().undo();
  assert.equal(fixture.cm().text, "my alpha\nbeta\ngamma\n", "Ctrl+Z removes exactly the Assistant's change");
  await assert.rejects(fixture.app.applicationContract.execute("text-editor.document.replace-text", { path: "/home/u/notes.txt", find: "a", replace: "b" }), error => error.code === "FIND_NOT_UNIQUE");
  await assert.rejects(fixture.app.applicationContract.execute("text-editor.document.replace-text", { path: "/home/u/notes.txt", find: "zeta", replace: "b" }), error => error.code === "FIND_NOT_FOUND");
  fixture.app.liveDocs.dispose();
});

test("a rich Markdown tab merges an outside edit on another line: the editor's own Markdown normalization is not taken for an edit", async () => {
  // EDITOR-live-check (found live 2026-12-09): the rich editor serializes Markdown in its own form ("# Title" becomes a setext
  // heading, the trailing newline goes), so the buffer differed from the file on lines the person never touched and an outside
  // edit to the last paragraph raised the conflict bar instead of merging. A codec of the same shape (ATX -> setext, trimmed).
  const normalize = text => String(text).replace(/^# (.+)$/gmu, (_, title) => `${title}\n${"=".repeat(title.length)}`).replace(/\n+$/u, "");
  const base = "# Title\n\nFirst.\n\nSecond.\n";
  const fixture = build({ tabs: [["/home/u/a.txt", "a\n"], ["/home/u/notes.md", base]] });
  fixture.app._markdownCodec = { toHtml: markdown => markdown, toMarkdown: html => normalize(html) };
  fixture.app._autoSave = false;
  const md = fixture.app.documentTabs[1];
  Object.assign(md, { mode: "wysiwyg", content: "Title\n=====\n\nFirst. LOCAL\n\nSecond.", dirty: true });   // the person's unsaved rich edit, serialized
  fixture.app._startLiveDocuments();
  await writeOnDisk(fixture, "/home/u/notes.md", "# Title\n\nFirst.\n\nSecond DISK.\n");
  assert.equal(fixture.app._conflicts.has(md.id), false, "different paragraphs never raise the conflict bar");
  assert.match(md.content, /First\. LOCAL/u, "the person's edit stays");
  assert.match(md.content, /Second DISK\./u, "the outside edit is merged in");
  assert.equal(md.originalContent, "# Title\n\nFirst.\n\nSecond DISK.\n");
  assert.equal(md.dirty, true);
  fixture.app.liveDocs.dispose();
});

test("Reload is for the document that was looked at: edits made since stay, and another tab in front is not touched", async () => {
  const fixture = await clash({ tabs: [["/home/u/notes.txt", "alpha\nbeta\ngamma\n"], ["/home/u/b.txt", "b\n"]] });
  const id = String(fixture.tab.id), looked = documentOf(fixture, id);
  fixture.tab.content = "alpha\nmine and more\ngamma\n";
  await assert.rejects(fixture.run("text-editor.disk-change.reload", { document: looked }), refused("STALE_TARGET"));
  assert.equal(fixture.tab.content, "alpha\nmine and more\ngamma\n");
  assert.equal(fixture.app.model.snapshot().tabs[0].changedOnDisk, true, "it still waits for a choice");
  const now = documentOf(fixture, id);
  fixture.app.selectTab(fixture.app.documentTabs[1].id);
  assert.equal((await fixture.run("text-editor.disk-change.reload", { document: now })).result.tabId, id);
  assert.equal(fixture.app.documentTabs[1].content, "b\n");
  fixture.app.liveDocs.dispose();
});

test("Keep Mine is for the version on disk that was looked at: a file that changed once more waits again", async () => {
  const fixture = await clash();
  const looked = disk(fixture), input = { path: fixture.tab.path };
  assert.equal(disk(fixture), looked, "looking changes nothing");
  await writeOnDisk(fixture, fixture.tab.path, "alpha\ntheirs again\ngamma\n");
  await assert.rejects(fixture.run("text-editor.disk-change.keep", { ...input, diskVersion: looked }), refused("STALE_TARGET"));
  assert.equal(fixture.app.model.snapshot().tabs[0].changedOnDisk, true);
  assert.equal((await fixture.run("text-editor.disk-change.keep", { ...input, diskVersion: disk(fixture) })).verification.passed, true);
  assert.equal(disk(fixture), null);
  fixture.app.liveDocs.dispose();
});
