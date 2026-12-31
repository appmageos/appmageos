import { losesSomething } from "../../system-ui-server/src/server/permissions/Loses.js";
import test, { mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";
import { createMarkdownCodec } from "../src/client/MarkdownCodec.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { TextEditorModel } from "../src/client/TextEditorModel.js";
import { editorComponent, editorContract } from "./helpers/editor-component-fixture.js";
import { RegexSearchClient, REGEX_WORKER_SOURCE } from "../src/client/RegexSearchRunner.js";
import { Worker } from "node:worker_threads";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

let savedGlobals;
beforeEach(() => {
savedGlobals = new Map(["KeyboardEvent", "window", "localStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
globalThis.KeyboardEvent = class { constructor(type, init = {}) { Object.assign(this, init, { type }); } };
globalThis.window = { ...(globalThis.window || {}) };
globalThis.window.CodeMirror = { historyKeymap: [
  { key: "Mod-z", run: view => { view.step(view.undo, view.redo); return true; } },
  { key: "Mod-y", run: view => { view.step(view.redo, view.undo); return true; } }
] };
});
afterEach(() => { for (const [key, descriptor] of savedGlobals) {
  if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
} });
const SECRET = "SECRET-DOCUMENT-BODY";
const RICH = [".md", ".html"];

// ---- a faithful-enough CodeMirror: text, selection, transactional changes, undo/redo history -----------------------------------
class FakeCm {
  constructor(tab) {
    this.tab = tab; this.text = tab.content; this.sel = { from: 0, to: 0, anchor: 0, head: 0 }; this.undo = []; this.redo = [];
    const self = this;
    this.wrapping = true;
    this.contentDOM = { classList: { contains: name => name === "cm-lineWrapping" && self.wrapping === true }, dispatchEvent: event => { if (event.key === "z") self.step(self.undo, self.redo); else if (event.key === "y") self.step(self.redo, self.undo); } };
  }
  get state() {
    const self = this;
    // like CodeMirror's immutable document: the SAME object until the text changes (its identity is the search revision)
    if (!this._doc || this._docText !== this.text) {
      this._docText = this.text;
      const text = self.text;
      this._doc = { get length() { return text.length; }, get lines() { return text.split("\n").length; }, toString: () => text, eq: other => Boolean(other) && other.toString() === text };
    }
    return { doc: this._doc, selection: { main: self.sel } };
  }
  set(text, record = true) { if (record) { this.undo.push(this.text); this.redo.length = 0; } this.text = text; this.tab.content = text; this.tab.dirty = text !== this.tab.originalContent; }
  step(from, to) { if (!from.length) return; to.push(this.text); this.set(from.pop(), false); }
  dispatch(tr) {
    this.dispatches = (this.dispatches || 0) + 1;
    if (this.wrapSource) this.wrapping = this.wrapSource() === true;   // the contentAttributes function source is re-evaluated on every update
    if (tr.changes) {
      const list = Array.isArray(tr.changes) ? tr.changes : [tr.changes];
      let text = this.text;
      for (const change of [...list].sort((a, b) => b.from - a.from)) text = text.slice(0, change.from) + change.insert + text.slice(change.to ?? change.from);
      this.set(text);
    }
    if (tr.selection) { const a = tr.selection.anchor, h = tr.selection.head ?? a; this.sel = { from: Math.min(a, h), to: Math.max(a, h), anchor: a, head: h }; }
  }
  focus() {}
}
class FakeTipTap {
  constructor(tab) { this.tab = tab; this.doc = [{ type: "paragraph", content: [{ type: "text", text: tab.content }] }]; this.marks = 0; this.stored = new Set(); this.collapsed = false; const self = this; this.state = { get doc() { const key = JSON.stringify(self.getJSON()); if (!self._pmDoc || self._pmKey !== key) { self._pmKey = key; self._pmDoc = { content: { get size() { return 10; } }, descendants: () => {}, eq: other => Boolean(other) && other.__key === key, __key: key }; } return self._pmDoc; }, get selection() { return { empty: self.collapsed }; } }; this.commands = { focus() {}, setTextSelection() {}, insertContentAt: (_pos, paragraphs) => { this.doc = [...this.doc, ...paragraphs]; tab.dirty = true; return true; }, undo() {}, redo() {} }; }
  getJSON() { return { type: "doc", content: [...this.doc], marks: this.marks }; }
  getText() { return this.doc.map(p => (p.content || []).map(c => c.text).join("")).join("\n"); }
  isActive(name) { return this.stored.has(name); }
  chain() {
    const self = this;
    const mark = name => String(name).replace(/^toggle/u, "").toLowerCase();
    const chain = new Proxy({}, { get: (_t, name) => name === "run" ? () => true : name === "focus" ? () => chain : () => {
      // a collapsed cursor only flips the stored mark (the JSON stays the same); block commands and real selections change the document
      if (self.collapsed && ["bold", "italic", "underline", "strike", "code"].includes(mark(name))) { const key = mark(name); self.stored.has(key) ? self.stored.delete(key) : self.stored.add(key); }
      else self.marks += 1;
      return chain;
    } });
    return chain;
  }
  destroy() {}
}

const fixtureOverride = new Map();
function build({ tabs, files = {}, sizes = {} } = {}) {
  const app = editorComponent();
  const hooks = {};
  const written = [];
  const dialogs = [];
  const mk = (path, content = "") => ({ id: `doc-${Math.random().toString(36).slice(2, 8)}`, path, title: path ? path.split("/").pop() : "Untitled", content, originalContent: content, mode: "code", dirty: false });
  app.documentTabs = tabs || [mk("/home/u/a.txt", "The quick brown fox jumps over the quick blue fox.")];
  const engines = new Map();
  Object.assign(app, {
    // the Markdown here IS html (identity marked), so a fixture states its own tags
    _markdownCodec: createMarkdownCodec({ Turndown: class { addRule() { return this; } keep() { return this; } turndown(html) { return html; } }, marked: { parse: markdown => markdown } }),
    destroyed: false, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, key) => values[key] ?? all), log: { warn() {}, error() {} }, config: {}, matchCase: false, wholeWord: false, useRegex: false, searchMatches: [], searchIndex: 0,
    findInput: { value: "", focus() {}, select() {} }, replaceInput: { value: "", focus() {}, select() {} }, searchPanel: { dataset: { open: "false" } }, searchCount: { textContent: "" },
    btnSearch: { setAttribute() {} }, btnMatchCase: { setAttribute() {} }, btnWholeWord: { setAttribute() {} }, btnUseRegex: { setAttribute() {} },
    statusPos: { textContent: "Ln 1, Col 1" }, bottomDrawer: { dataset: {}, style: {} }, btnTerminal: { setAttribute() {} }, terminalHost: {}, terminalHeight: 260, terminalPanel: null, ttEditor: null, cmEditor: null,
    scheduleSaveTabsState() {}, markActiveTabDirty() {}, _alert: async message => { dialogs.push(message); }, _showUnsavedDialog: async () => { dialogs.push("unsaved"); return "cancel"; },
    flushActiveEditorToTab() {}, _isBinaryFile: () => false,
    serializeEditorState(tab) { return tab.mode === "wysiwyg" ? this.ttEditor.getText() : this.cmEditor.state.doc.toString(); },
    rpc: async (method, params) => {
      if (method === "FileManagerRpc.getFileMetadata") { if (!(params.filePath in files)) throw new Error("ENOENT"); return { size: sizes[params.filePath] ?? (files[params.filePath]?.length ?? 0), isDirectory: files[params.filePath] === null }; }
      if (method === "FileManagerRpc.readFile") { const out = { content: files[params.filePath], encoding: params.encoding }; hooks.afterReadback?.(params); return out; }
      if (method === "FileManagerRpc.writeFile") { written.push(params); files[params.filePath] = params.content; return { ok: true }; }
      if (method === "FileManagerRpc.writeFileVerified") {
        if (params.createOnly && params.filePath in files) throw Object.assign(new Error("File already exists"), { code: "FILE_EXISTS" });
        const content = Buffer.from(params.contentBase64, "base64").toString("utf8");
        written.push({ ...params, content });
        files[params.filePath] = fixtureOverride.get(params.filePath) ?? content;
        hooks.afterWrite?.(params);
        return { sha256: params.expectedSha256 };
      }
      throw new Error(`unexpected RPC ${method}`);
    }
  });
  const mount = tab => {
    app.activeTabId = tab.id; app._renderingTabId = tab.id;
    if (!engines.has(tab.id)) engines.set(tab.id, tab.mode === "code" ? new FakeCm(tab) : new FakeTipTap(tab));
    const engine = engines.get(tab.id);
    app.cmEditor = tab.mode === "code" ? engine : null; app.ttEditor = tab.mode === "wysiwyg" ? engine : null;
  };
  app._mountEditor = tab => { engines.delete(tab.id); mount(tab); };
  app.selectTab = id => mount(app.documentTabs.find(tab => tab.id === id));
  app.newUntitledTab = (content = "") => { const tab = mk(null, content); app.documentTabs.push(tab); app.selectTab(tab.id); app._renderTabStrip(); };
  app.loadFile = async path => { const tab = mk(path, files[path]); app.documentTabs.push(tab); app.selectTab(tab.id); app._renderTabStrip(); };
  app._renderTabStrip = () => app.model?.notify();
  app.closeTabDirect = async id => {
    const tab = app.documentTabs.find(item => item.id === id);
    if (tab.dirty) dialogs.push("unsaved");
    app.documentTabs.splice(app.documentTabs.indexOf(tab), 1);
    if (!app.documentTabs.length) app.newUntitledTab(); else if (app.activeTabId === id) app.selectTab(app.documentTabs[0].id);
    app.model.notify();
  };
  Object.defineProperty(app, "currentTab", { configurable: true, get: () => app.documentTabs.find(tab => tab.id === app.activeTabId) || null });
  mount(app.documentTabs[0]);
  app.model.dispose();
  app.model = new TextEditorModel({ app, isLive: () => app.liveFlag !== false, richExtensions: RICH });
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return { app, commands: app.applicationContract, domain: app.model, files, written, dialogs, mk, mount, engines, hooks };
}
// These change what a document's file will hold, so a call names that file ("a change names its file" has the refusals).
const NAMES_ITS_FILE = new Set(["text-editor.append-plain-text", "text-editor.search.replace", "text-editor.document.set-encoding",
  "text-editor.edit.undo", "text-editor.edit.redo", "text-editor.format.toggle"]);
const documentOf = (fixture, id = String(fixture.app.activeTabId)) => state(fixture).tabs.find(tab => tab.id === id).document;
const run = (fixture, id, input = {}) => {
  const path = NAMES_ITS_FILE.has(id) && fixture.app.currentTab?.path;
  return fixture.commands.execute(id, path ? { path, ...input } : input);
};
const state = fixture => fixture.commands.read("text-editor.state", {}).value;
const code = expected => error => error.code === expected;
const anyCode = (...expected) => error => expected.includes(error.code);

test("inherited tab commands update canonical Text Editor state and reject dispatch-only success", async () => {
  const fixture = build();
  const app = fixture.app, descriptors = new Map();
  const original = state(fixture).activeTabId;
  app.config.tabsEnabled = true;
  Object.defineProperty(app, "tabs", { configurable: true, get: () => app.documentTabs });
  app._agentTabCommandCleanups = [];
  app.uiController = { registerCommand(descriptor) { descriptors.set(descriptor.id, descriptor); return () => descriptors.delete(descriptor.id); } };
  app._addTabCallback = () => app.newUntitledTab();
  app.installAgentTabCommands();
  const create = descriptors.get("app.tab.new"), select = descriptors.get("app.tab.select");
  const created = await create.run({});
  assert.equal(create.verify({}, created).passed, true);
  assert.equal(state(fixture).tabs.length, 2);
  assert.notEqual(state(fixture).activeTabId, original);
  const selected = await select.run(original);
  assert.equal(select.verify(original, selected).passed, true);
  assert.equal(state(fixture).activeTabId, original);
  assert.throws(() => select.run("missing"), { code: "TAB_NOT_FOUND" });
  app._addTabCallback = () => {};
  assert.equal(create.verify({}, await create.run({})).passed, false);
  app.selectTab = () => {};
  const other = state(fixture).tabs.find(tab => tab.id !== original).id;
  assert.equal(select.verify(other, await select.run(other)).passed, false);
  for (const cleanup of app._agentTabCommandCleanups) cleanup();
  assert.equal(descriptors.size, 0);
});

test("every Text Editor helper schema match runtime and passive startup/disposal", async () => {
  const app = editorComponent();
  assert.equal(app.cmEditor, null);
  assert.equal(app.ttEditor, null);
  assert.equal(app.terminalPanel, null);
  app.initializeCapabilities();
  assert.equal(app.applicationContract.describe().commands.length, 29);
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const file = fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(file, root, { packageRoot: fileURLToPath(new URL("../src/client", import.meta.url)) });
  const runtime = app.applicationContract.describe();
  assert.equal(extracted.commands.length, 29);
  assert.equal(extracted.states.length, 2);
  assert.deepEqual(extracted.gaps, []);
  for (const descriptor of [...extracted.commands, ...extracted.states]) {
    const actual = [...runtime.commands, ...runtime.states].find(item => item.id === descriptor.id);
    assert.deepEqual(actual.inputSchema, descriptor.inputSchema, descriptor.id);
  }
  app.destroy();
  assert.equal(app.model.listeners.size, 0);
  assert.throws(() => app.textEditorState(), code("CONTRACT_CLOSED"));
});

test("a document keeps its encoding; what does not fit is refused, and converting is one command", async () => {
  const fixture = build(); const tab = fixture.app.currentTab; const file = tab.path;
  tab.textFormat = tab.diskFormat = { encoding: "windows-1252", bom: false };
  await run(fixture, "text-editor.append-plain-text", { text: " caf\u00e9" });
  await run(fixture, "document.save", { filePath: file });
  assert.equal(fixture.written.at(-1).encoding, "base64");
  assert.equal(Buffer.from(fixture.files[file], "base64").at(-1), 0xe9, "one byte, as the file had it");
  assert.equal(fixture.domain.snapshot().tabs[0].encoding, "Windows-1252");
  await run(fixture, "text-editor.append-plain-text", { text: " \u2713" });
  const before = fixture.files[file];
  await assert.rejects(run(fixture, "document.save", { filePath: file }), code("ENCODING_CANNOT_HOLD"));
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/copy.txt" }), code("ENCODING_CANNOT_HOLD"));
  assert.equal(fixture.files[file], before); assert.equal(tab.dirty, true);
  assert.equal("/home/u/copy.txt" in fixture.files, false);
  const result = await run(fixture, "text-editor.document.set-encoding", { encoding: "utf-8" });
  assert.equal(result.verification.passed, true);
  assert.match(fixture.files[file], /caf\u00e9 \u2713$/u); assert.equal(tab.dirty, false);
  await assert.rejects(run(fixture, "text-editor.document.set-encoding", { encoding: "windows-1252" }), code("ENCODING_CANNOT_HOLD"));
  assert.equal(fixture.domain.snapshot().tabs[0].encoding, "UTF-8");
});

test("converting stops when the document gets another file while the old one is being looked at", async () => {
  const fixture = build(), tab = fixture.app.currentTab, file = tab.path, before = fixture.files[file];
  fixture.app.liveDocs = { checkNow: async () => { tab.path = "/home/u/moved.txt"; }, dispose() {}, sync() {} };
  await assert.rejects(run(fixture, "text-editor.document.set-encoding", { encoding: "utf-16le" }), code("STALE_TARGET"));
  assert.equal(fixture.files[file], before);
  assert.equal(fixture.written.length, 0);
});

test("a change names its file: without the name, or with another one, nothing is changed", async () => {
  const fixture = build(); const { path } = fixture.app.currentTab; const before = fixture.domain.bufferText();
  const direct = (id, input) => fixture.commands.execute(id, input);
  await run(fixture, "text-editor.find", { query: before.slice(0, 1) });
  const calls = { "text-editor.append-plain-text": { text: "x" }, "text-editor.search.replace": { replacement: "x", scope: "all" },
    "text-editor.document.set-encoding": { encoding: "utf-16le" }, "text-editor.document.replace-text": { find: before, replace: "x" },
    "text-editor.edit.undo": {}, "text-editor.edit.redo": {} };
  for (const [id, input] of Object.entries(calls)) {
    await assert.rejects(direct(id, input), code("PATH_REQUIRED"), id);
    await assert.rejects(direct(id, { ...input, path: "/home/u/other.txt" }), anyCode("STALE_TARGET", "TARGET_NOT_FOUND"), id);
    assert.deepEqual(fixture.commands.commands.get(id).paths, { path: "write" }, `${id}: the Assistant's file check reads it`);
  }
  assert.equal(fixture.domain.bufferText(), before);
  assert.equal(fixture.written.length, 0);
  assert.equal((await direct("text-editor.append-plain-text", { text: "x", path })).verification.passed, true);
  fixture.app.newUntitledTab("");
  assert.equal((await direct("text-editor.append-plain-text", { text: "x" })).verification.passed, true, "a document without a file needs no name");
});

test("formatting names its file too", async () => {
  const fixture = build({ tabs: [{ id: "md", path: "/h/n.md", title: "n.md", content: "one", originalContent: "one", mode: "wysiwyg", dirty: false }] });
  await assert.rejects(fixture.commands.execute("text-editor.format.toggle", { format: "h1" }), code("PATH_REQUIRED"));
  await assert.rejects(fixture.commands.execute("text-editor.format.toggle", { format: "h1", path: "/h/other.md" }), code("STALE_TARGET"));
  assert.equal(fixture.engines.get("md").marks, 0);
  assert.deepEqual(fixture.commands.commands.get("text-editor.format.toggle").paths, { path: "write" });
});

test("the state gives the cursor in every language", () => {
  const fixture = build();
  fixture.app.t = (text, { line, col } = {}) => (text === "Ln {line}, Col {col}" ? `வரி ${line}, நெடு ${col}` : text);
  OsTextEditorApp.prototype.updateCursorPos.call(fixture.app, 7, 3);
  assert.equal(fixture.app.statusPos.textContent, "வரி 7, நெடு 3");
  assert.deepEqual(state(fixture).cursor, { line: 7, column: 3 });
});

test("Duplicate creates an independent dirty snapshot without writing or rebinding the source", async () => {
  const fixture = build(); const source = fixture.app.currentTab;
  await run(fixture, "text-editor.append-plain-text", { text: " unsaved" });
  const sourceBefore = { ...source };
  const result = await run(fixture, "text-editor.tab.duplicate", { tabId: source.id });
  const copy = fixture.app.currentTab;
  assert.notEqual(copy.id, source.id); assert.equal(copy.path, null); assert.equal(copy.mode, "code");
  assert.equal(copy.content, sourceBefore.content); assert.equal(copy.originalContent, ""); assert.equal(copy.dirty, true);
  assert.deepEqual(source, sourceBefore); assert.equal(result.verification.passed, true);
  assert.equal(fixture.written.length, 0); assert.equal(JSON.stringify(result).includes(source.content), false);
  await assert.rejects(run(fixture, "text-editor.tab.close", { tabId: copy.id }), code("CONTROL_NOT_ACTIONABLE"));
  await run(fixture, "text-editor.append-plain-text", { text: " copy only" });
  assert.equal(source.content, sourceBefore.content);
  const before = fixture.app.documentTabs.length;
  await assert.rejects(run(fixture, "text-editor.tab.duplicate", { tabId: "missing" }), code("TARGET_NOT_FOUND"));
  assert.equal(fixture.app.documentTabs.length, before);
});

test("Duplicate serialization refusal and tab limit have no creation side effects", async () => {
  const fixture = build(); const source = fixture.app.currentTab;
  fixture.app.serializeEditorState = () => { throw Object.assign(new Error("cannot preserve formatting"), { code: "SAVE_WOULD_LOSE_FORMATTING" }); };
  await assert.rejects(run(fixture, "text-editor.tab.duplicate", { tabId: source.id }), code("SAVE_WOULD_LOSE_FORMATTING"));
  assert.equal(fixture.app.documentTabs.length, 1); assert.equal(fixture.written.length, 0);
  fixture.app.documentTabs.push(...Array.from({ length: 63 }, (_, i) => fixture.mk(`/owned/${i}.txt`, "x")));
  await assert.rejects(run(fixture, "text-editor.tab.duplicate", { tabId: source.id }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal(fixture.app.documentTabs.length, 64);
});

test("History directly uses existing engine commands without focus or synthetic keyboard dispatch", async () => {
  const fixture = build(); const view = fixture.app.cmEditor; const base = fixture.domain.bufferText();
  view.contentDOM.dispatchEvent = () => { throw new Error("synthetic keyboard path must not run"); };
  await run(fixture, "text-editor.append-plain-text", { text: " owned edit" });
  await run(fixture, "text-editor.edit.undo"); assert.equal(fixture.domain.bufferText(), base);
  await run(fixture, "text-editor.edit.redo"); assert.equal(fixture.domain.bufferText(), `${base} owned edit`);
  assert.equal(fixture.app.cmEditor, view);
  const prior = window.CodeMirror;
  try {
    window.CodeMirror = { historyKeymap: [] };
    await assert.rejects(run(fixture, "text-editor.edit.undo"), code("HISTORY_UNAVAILABLE"));
    assert.equal(fixture.domain.bufferText(), `${base} owned edit`);
  } finally { window.CodeMirror = prior; }
});

test("Redundant appearance notifications keep the actual editor and undo history", async () => {
  const fixture = build(); const view = fixture.app.cmEditor; const base = fixture.domain.bufferText();
  fixture.app._mountedCodeTheme = "dark"; let theme = "dark"; let remounts = 0;
  const prior = globalThis.document;
  globalThis.document = { documentElement: { getAttribute: () => theme } };
  fixture.app._mountEditor = () => { remounts++; };
  try {
    await run(fixture, "text-editor.append-plain-text", { text: " edited" });
    fixture.app.refreshEditorTheme(); fixture.app.refreshEditorTheme();
    assert.equal(remounts, 0); assert.equal(fixture.app.cmEditor, view);
    await run(fixture, "text-editor.edit.undo"); assert.equal(fixture.domain.bufferText(), base);
    await run(fixture, "text-editor.edit.redo"); assert.equal(fixture.domain.bufferText(), `${base} edited`);
    theme = "light"; fixture.app.refreshEditorTheme(); assert.equal(remounts, 1, "real theme changes retain renderer update");
  } finally { globalThis.document = prior; }
});

test("contract describes strict bounded commands and states, with no regex, terminal or picker command and a create-only Save As", () => {
  const { commands } = build();
  const description = commands.describe();
  const ids = description.commands.map(item => item.id).sort();
  assert.deepEqual(ids, ["document.save", "text-editor.append-plain-text", "text-editor.disk-change.compare", "text-editor.disk-change.keep", "text-editor.disk-change.reload", "text-editor.document.new", "text-editor.document.open", "text-editor.document.print", "text-editor.document.replace-text", "text-editor.document.save-as", "text-editor.document.set-encoding", "text-editor.edit.redo",
    "text-editor.edit.undo", "text-editor.find", "text-editor.format.toggle", "text-editor.mode.set", "text-editor.search.navigate", "text-editor.search.options",
    "text-editor.search.replace", "text-editor.search.set-open", "text-editor.tab.close", "text-editor.tab.duplicate", "text-editor.tab.rename", "text-editor.tab.select", "text-editor.terminal.read-output", "text-editor.terminal.send-input", "text-editor.terminal.set-open", "text-editor.view.auto-save", "text-editor.view.word-wrap"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["text-editor.buffer", "text-editor.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
  assert.ok(!ids.some(id => /picker/u.test(id)), "no picker command");
  assert.deepEqual(ids.filter(id => /terminal/u.test(id)), ["text-editor.terminal.read-output", "text-editor.terminal.send-input", "text-editor.terminal.set-open"], "drawer visibility and lifetime (TASK-469), then input and opt-in output (TASK-472)");
});

test("state is bounded and content-free; the buffer is only readable in bounded slices on request", () => {
  const fixture = build({ tabs: Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, path: `/h/f${i}.txt`, title: "x".repeat(900), content: SECRET, originalContent: SECRET, mode: "code", dirty: i % 2 === 0 })) });
  const value = state(fixture);
  assert.equal(value.tabs.length, 64);
  assert.ok(value.tabs.every(tab => tab.title.length <= 256));
  assert.ok(!JSON.stringify(fixture.commands.read("text-editor.state", {})).includes(SECRET));
  assert.deepEqual([value.activeTabId, value.ready, value.document.length], ["t0", true, SECRET.length]);
  fixture.app.cmEditor.text = SECRET.repeat(400);
  const slice = fixture.commands.read("text-editor.buffer", { from: 10, length: 4096 }).value;
  assert.equal(slice.text.length, 4096); assert.equal(slice.truncated, true); assert.equal(slice.from, 10);
  assert.throws(() => fixture.commands.read("text-editor.buffer", { length: 4097 }), code("INVALID_COMMAND_INPUT"));
  assert.throws(() => fixture.commands.read("text-editor.buffer", { from: -1 }), code("INVALID_COMMAND_INPUT"));
  assert.equal(fixture.commands.read("text-editor.buffer", { from: 9_999_999 }).value.text, "");
});

test("document.new and document.open verify the exact tab, never write, and refuse unsafe paths before touching state", async () => {
  const fixture = build({ files: { "/home/u/notes.md": "# Notes", "/home/u/dir.txt": null, "/home/u/big.txt": "x" }, sizes: { "/home/u/big.txt": 6_000_000 } });
  const created = await run(fixture, "text-editor.document.new");
  assert.equal(created.verification.passed, true);
  const opened = await run(fixture, "text-editor.document.open", { path: "/home/u/notes.md" });
  assert.equal(opened.verification.passed, true);
  assert.equal(opened.result.reused, false);
  const again = await run(fixture, "text-editor.document.open", { path: "/home/u/notes.md" });
  assert.deepEqual([again.result.reused, again.result.tabId], [true, opened.result.tabId]);
  const count = fixture.app.documentTabs.length;
  for (const bad of ["relative/a.txt", "/home/u/a\u0000.txt", "/home/u/binary.exe", "/home/u/dir.txt", "/home/u/big.txt", `/${"d/".repeat(3000)}a.txt`])
    await assert.rejects(run(fixture, "text-editor.document.open", { path: bad }), anyCode("INVALID_COMMAND_INPUT"), bad.slice(0, 24));
  await assert.rejects(run(fixture, "text-editor.document.open", { path: "/home/u/missing.txt" }), code("TARGET_NOT_FOUND"));
  assert.equal(fixture.app.documentTabs.length, count, "rejected opens created no tab");
  assert.deepEqual(fixture.written, [], "opening never writes");
  assert.deepEqual(fixture.dialogs, [], "a missing file raises no modal alert");
});

test("tab select, rename and close: exact ids, wrap-around, unsaved changes refused unless explicitly discarded", async () => {
  const fixture = build();
  const b = (await run(fixture, "text-editor.document.new")).result.tabId;
  const c = (await run(fixture, "text-editor.document.new")).result.tabId;
  assert.equal((await run(fixture, "text-editor.tab.select", { relative: "next" })).result.activeTabId, fixture.app.documentTabs[0].id, "next from the last wraps");
  assert.equal((await run(fixture, "text-editor.tab.select", { relative: "previous" })).result.activeTabId, c);
  assert.equal((await run(fixture, "text-editor.tab.select", { tabId: b })).verification.passed, true);
  await assert.rejects(run(fixture, "text-editor.tab.select", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.tab.select", { tabId: b, relative: "next" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.tab.select", { tabId: "ghost" }), code("TARGET_NOT_FOUND"));
  assert.equal((await run(fixture, "text-editor.tab.rename", { tabId: b, title: "  scratch  " })).result.title, "scratch");
  for (const bad of ["", "   ", "line\nbreak", "t".repeat(257)]) await assert.rejects(run(fixture, "text-editor.tab.rename", { tabId: b, title: bad }), code("INVALID_COMMAND_INPUT"));
  assert.equal(state(fixture).tabs.find(tab => tab.id === b).title, "scratch");
  fixture.app.documentTabs.find(tab => tab.id === b).dirty = true;
  await assert.rejects(run(fixture, "text-editor.tab.close", { tabId: b }), code("CONTROL_NOT_ACTIONABLE"));
  assert.ok(state(fixture).tabs.some(tab => tab.id === b), "refused close left the tab");
  const discarded = await run(fixture, "text-editor.tab.close", { tabId: b, discardChanges: true, document: documentOf(fixture, b) });
  assert.equal(discarded.verification.passed, true);
  assert.deepEqual(fixture.dialogs, [], "explicit discard replaces the dialog; nothing waits on a human");
  await run(fixture, "text-editor.tab.close", { tabId: c });
  const last = fixture.app.documentTabs[0].id;
  await run(fixture, "text-editor.tab.close", { tabId: last });
  assert.equal(state(fixture).tabs.length, 1, "closing the last tab leaves a fresh untitled tab, as the UI does");
  assert.equal(state(fixture).tabs[0].path, null);
});

test("mode.set is limited to rich-capable files and verified by the mounted engine", async () => {
  const fixture = build({ tabs: [{ id: "md", path: "/h/n.md", title: "n.md", content: "hi", originalContent: "hi", mode: "code", dirty: false }, { id: "js", path: "/h/a.js", title: "a.js", content: "x", originalContent: "x", mode: "code", dirty: false }] });
  fixture.app.setEditorMode = mode => { const tab = fixture.domain.active; tab.mode = mode; fixture.app._mountEditor(tab); };
  const outcome = await run(fixture, "text-editor.mode.set", { mode: "wysiwyg" });
  assert.equal(outcome.verification.passed, true);
  assert.ok(fixture.app.ttEditor && !fixture.app.cmEditor);
  await run(fixture, "text-editor.mode.set", { mode: "code" });
  fixture.mount(fixture.app.documentTabs[1]);
  await assert.rejects(run(fixture, "text-editor.mode.set", { mode: "wysiwyg" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "text-editor.mode.set", { mode: "hex" }), code("INVALID_COMMAND_INPUT"));
});

test("append and find run the existing audited paths and report independently checked results", async () => {
  const fixture = build();
  const appended = await run(fixture, "text-editor.append-plain-text", { text: "\nnew <b>line</b>" });
  assert.equal(appended.verification.passed, true);
  assert.equal(state(fixture).tabs[0].dirty, true);
  assert.ok(fixture.commands.read("text-editor.buffer", { from: 0, length: 4096 }).value.text.endsWith("new <b>line</b>"));
  for (const bad of ["", "x\u0000", "x".repeat(8193)]) await assert.rejects(run(fixture, "text-editor.append-plain-text", { text: bad }), error => ["INVALID_COMMAND_INPUT", "INVALID_TEXT"].includes(error.code));
  const found = await run(fixture, "text-editor.find", { query: "quick" });
  assert.equal(found.result.count, 2);
  assert.equal(found.verification.passed, true);
  assert.equal(state(fixture).search.open, true);
  assert.equal(JSON.stringify(state(fixture)).includes("quick"), false, "the query text is not echoed in state, only its length");
  assert.equal(state(fixture).search.queryLength, 5);
});

test("search options, navigation and replace are verified against the real buffer", async () => {
  const fixture = build();
  await run(fixture, "text-editor.find", { query: "quick" });
  const options = await run(fixture, "text-editor.search.options", { matchCase: true });
  assert.deepEqual([options.result.matchCase, options.verification.passed], [true, true]);
  await assert.rejects(run(fixture, "text-editor.search.options", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.search.options", { useRegex: "yes" }), code("INVALID_COMMAND_INPUT"));
  await run(fixture, "text-editor.search.options", { matchCase: false });
  const first = fixture.app.searchIndex;
  const next = await run(fixture, "text-editor.search.navigate", { direction: "next" });
  assert.equal(next.verification.passed, true);
  assert.notEqual(fixture.app.searchIndex, first);
  const wrapped = await run(fixture, "text-editor.search.navigate", { direction: "next" });
  assert.equal(wrapped.result.index, first, "navigation wraps");
  const one = await run(fixture, "text-editor.search.replace", { replacement: "$& slow", scope: "current" });
  assert.equal(one.verification.passed, true);
  const text = () => fixture.commands.read("text-editor.buffer", { length: 4096 }).value.text;
  assert.equal(text().split("$& slow").length - 1, 1, "replacement is literal, not a regex substitution pattern");
  await run(fixture, "text-editor.find", { query: "fox" });
  const all = await run(fixture, "text-editor.search.replace", { replacement: "cat", scope: "all" });
  assert.deepEqual([all.result.replaced, all.verification.passed], [2, true]);
  assert.equal(text().includes("fox"), false);
  await assert.rejects(run(fixture, "text-editor.search.replace", { replacement: "x", scope: "everything" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.search.replace", { replacement: "x".repeat(4097), scope: "all" }), code("INVALID_COMMAND_INPUT"));
  await run(fixture, "text-editor.find", { query: "zzz-no-match" });
  await assert.rejects(run(fixture, "text-editor.search.replace", { replacement: "x", scope: "all" }), anyCode("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "text-editor.search.navigate", { direction: "next" }), anyCode("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await run(fixture, "text-editor.search.set-open", { open: false })).verification.passed, true);
});

test("a replace that silently does nothing is caught by the independent buffer comparison", async () => {
  const fixture = build();
  await run(fixture, "text-editor.find", { query: "quick" });
  fixture.app.replaceAll = () => {};   // the shell claims nothing, the buffer is unchanged
  await assert.rejects(run(fixture, "text-editor.search.replace", { replacement: "slow", scope: "all" }), code("VERIFICATION_FAILED"));
});

test("undo and redo change the buffer, never return its text, and a no-op fails verification", async () => {
  const fixture = build();
  await run(fixture, "text-editor.append-plain-text", { text: " added" });
  const undone = await run(fixture, "text-editor.edit.undo");
  assert.equal(undone.verification.passed, true);
  assert.ok(!JSON.stringify(undone).includes("quick brown"), "results carry no document text");
  assert.equal(state(fixture).tabs[0].dirty, false);
  assert.equal((await run(fixture, "text-editor.edit.redo")).verification.passed, true);
  await run(fixture, "text-editor.edit.undo");
  await assert.rejects(run(fixture, "text-editor.edit.undo"), code("VERIFICATION_FAILED"), "nothing left to undo is reported, not claimed");
});

test("format.toggle needs a rich-text tab and is verified by the document actually changing", async () => {
  const fixture = build();
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "bold" }), anyCode("CONTROL_NOT_ACTIONABLE"));
  const rich = fixture.mk("/h/r.md", "text");
  rich.mode = "wysiwyg"; fixture.app.documentTabs.push(rich); fixture.mount(rich);
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "bold" })).verification.passed, true);
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "underline" })).verification.passed, true);
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "alignCenter" }), code("INVALID_COMMAND_INPUT"), "alignment is not an agent format");
  fixture.app.toggleFormat = () => {};
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "italic" }), code("VERIFICATION_FAILED"));
});

test("undo and redo of a formatting-only edit in a rich-text tab are verified by the document structure, not by characters", async () => {
  const fixture = build();
  const rich = fixture.mk("/h/r.md", "text");
  rich.mode = "wysiwyg"; fixture.app.documentTabs.push(rich); fixture.mount(rich);
  const engine = fixture.engines.get(rich.id);
  // a faithful-enough history: each block format adds one mark, undo removes it, redo puts it back; the characters never change
  const redoStack = [];
  engine.commands.undo = () => { if (engine.marks > 0) { engine.marks -= 1; redoStack.push(1); } };
  engine.commands.redo = () => { if (redoStack.length) { redoStack.pop(); engine.marks += 1; } };
  const textBefore = engine.getText();
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "h2" })).verification.passed, true);
  assert.equal(engine.getText(), textBefore, "a heading changes no character");
  const undo = await run(fixture, "text-editor.edit.undo");
  assert.equal(undo.verification.passed, true, "the structural change was seen even though the text is identical");
  assert.equal(engine.marks, 0);
  const redo = await run(fixture, "text-editor.edit.redo");
  assert.equal(redo.verification.passed, true);
  assert.equal(engine.marks, 1);
  // a real no-op is still a failure: nothing left to undo
  engine.commands.undo = () => {};
  await assert.rejects(run(fixture, "text-editor.edit.undo"), code("VERIFICATION_FAILED"));
});

test("undo and redo need a comparable editor document: without one they fail typed BEFORE any effect, never falling back to plain text", async () => {
  const fixture = build();
  const rich = fixture.mk("/h/r.md", "text");
  rich.mode = "wysiwyg"; fixture.app.documentTabs.push(rich); fixture.mount(rich);
  const engine = fixture.engines.get(rich.id);
  let undone = 0;
  engine.commands.undo = () => { undone += 1; };
  const realDoc = engine.state.doc;
  // an engine whose document has no structural equality
  Object.defineProperty(engine, "state", { configurable: true, get: () => ({ doc: { content: { size: 1 }, descendants() {} }, selection: { empty: true } }) });
  await assert.rejects(run(fixture, "text-editor.edit.undo"), code("REVISION_UNAVAILABLE"));
  assert.equal(undone, 0, "the undo was never triggered without a comparable revision");
  // no document at all
  Object.defineProperty(engine, "state", { configurable: true, get: () => ({ selection: { empty: true } }) });
  await assert.rejects(run(fixture, "text-editor.edit.redo"), code("REVISION_UNAVAILABLE"));
  assert.equal(undone, 0);
  void realDoc;
});

test("document.save takes the exact active path, verifies backend read-back, and cannot be aimed at another file", async () => {
  const fixture = build({ files: { "/home/u/a.txt": "old" } });
  await run(fixture, "text-editor.append-plain-text", { text: "!" });
  await assert.rejects(run(fixture, "document.save", { filePath: "/home/u/other.txt" }), code("STALE_TARGET"));
  assert.deepEqual(fixture.written, []);
  const saved = await run(fixture, "document.save", { filePath: "/home/u/a.txt" });
  assert.equal(saved.verification.passed, true);
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.files["/home/u/a.txt"].endsWith("fox.!"), true);
  await assert.rejects(run(fixture, "document.save", {}), code("INVALID_COMMAND_INPUT"));
  await run(fixture, "text-editor.document.new");
  assert.equal(fixture.commands.commands.get("document.save").enabled(), false, "an untitled tab is not agent-saveable");
});

test("commands against a replaced window or an unmounted editor fail structurally", async () => {
  const fixture = build();
  fixture.app._renderingTabId = "old";
  await assert.rejects(run(fixture, "text-editor.append-plain-text", { text: "x" }), anyCode("CONTROL_NOT_ACTIONABLE", "TARGET_NOT_READY"));
  assert.equal(state(fixture).ready, false);
  fixture.app._renderingTabId = fixture.app.activeTabId;
  fixture.app.liveFlag = false;
  await assert.rejects(run(fixture, "text-editor.document.new"), anyCode("CONTROL_NOT_ACTIONABLE", "STALE_TARGET"));
  assert.deepEqual(state(fixture).tabs, [], "a replaced window reads as empty, never as the old tabs");
});

test("contract state subscriptions fire on tab and search changes and are disposed with the window", async () => {
  const fixture = build();
  const base = fixture.commands.sequence;
  await run(fixture, "text-editor.document.new");
  assert.ok(fixture.commands.sequence > base);
  for (let i = 0; i < 50; i++) editorContract(new TextEditorModel({ app: fixture.app, richExtensions: [] })).component.destroy();
  fixture.app.destroy();
  assert.equal(fixture.domain.listeners.size, 0);
  assert.throws(() => fixture.commands.read("text-editor.state", {}), code("CONTRACT_CLOSED"));
});

test("human actions run the same commands: overrides route through the executor, and every bound commandId exists", async () => {
  const fixture = build({ files: { "/home/u/a.txt": "old" } });
  const { app } = fixture;
  const calls = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { calls.push([id, input]); return execute(id, input); };
  await run(fixture, "text-editor.document.new");
  await OsTextEditorApp.prototype.selectRelativeTab.call(Object.assign(app, { tabs: [1, 2] }), 1);
  await OsTextEditorApp.prototype.openSearch.call(app, false);
  await OsTextEditorApp.prototype.saveActiveFile.call(app);   // path-bound
  const clean = app.documentTabs.at(-1);
  await OsTextEditorApp.prototype.closeTab.call(app, clean.id);
  assert.deepEqual(calls.map(([id]) => id).filter(id => id !== "text-editor.document.new"), ["text-editor.tab.select", "text-editor.search.set-open", "document.save", "text-editor.tab.close"]);
  // a dirty tab keeps the human Save / Don't Save / Cancel dialog path instead of a silent command
  const dirty = app.documentTabs[0]; dirty.dirty = true;
  const before = calls.length;
  const superClose = OsAppShellBase.prototype.closeTab;
  let usedHumanPath = false;
  OsAppShellBase.prototype.closeTab = async () => { usedHumanPath = true; };
  try { await OsTextEditorApp.prototype.closeTab.call(app, dirty.id); } finally { OsAppShellBase.prototype.closeTab = superClose; }
  assert.deepEqual([usedHumanPath, calls.length], [true, before]);
  // static wiring: every commandId the source binds must exist, or initialize() would throw on first paint
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  const ids = new Set(fixture.commands.describe().commands.map(item => item.id));
  const bound = [...source.matchAll(/(?:commandId:|runCommand\()\s*"([^"]+)"/gu)].map(match => match[1]);
  assert.ok(bound.length >= 20);
  for (const id of bound) assert.ok(ids.has(id), `${id} is bound in the UI but absent from the contract`);
});

test("save failure for a human shows the existing error dialog; the agent path reports a typed error instead", async () => {
  const fixture = build({ files: { "/home/u/a.txt": "old" } });
  const { app } = fixture;
  app.rpc = async method => { if (method === "FileManagerRpc.writeFile") throw new Error("disk offline"); return { content: "" }; };
  app.saveFile = async () => false;
  await OsTextEditorApp.prototype.saveActiveFile.call(app);
  assert.equal(fixture.dialogs.length, 1);
  await assert.rejects(run(fixture, "document.save", { filePath: "/home/u/a.txt" }), error => error.code === "SAVE_FAILED");
});

test("malformed persisted tab state falls back to one untitled tab instead of throwing", async () => {
  for (const raw of ["{not json", JSON.stringify({ tabs: "nope" }), JSON.stringify({ tabs: [] }), JSON.stringify(null)]) {
    const stored = { value: raw };
    globalThis.localStorage = { getItem: () => stored.value, setItem() {}, removeItem() {} };
    const created = [];
    const app = Object.assign(Object.create(OsTextEditorApp.prototype), { config: { localStorageKey: "ote-tabs-state" }, log: { error() {}, warn() {} }, documentTabs: [], newUntitledTab: () => created.push(true) });
    await OsAppShellBase.prototype.restoreTabsState.call(app);
    assert.equal(created.length, 1, raw);
  }
});

test("E1: word wrap is a function-valued contentAttributes source on the mounted editor, not a remount", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("lineWrapping.reconfigure"), "the nonexistent reconfigure() call is gone");
  assert.ok(!source.includes("...(this._wordWrap ? [EditorView.lineWrapping] : [])"), "wrapping is no longer a mount time conditional");
  assert.ok(source.includes('EditorView.contentAttributes.of(() => (this._wordWrap ? { class: "cm-lineWrapping" } : null))'));
  const setter = source.slice(source.indexOf("async setWordWrap(enabled)"), source.indexOf("toggleWordWrap() {"));
  assert.ok(!/_mountEditor|flushActiveEditorToTab/u.test(setter), "the setter never remounts or flushes");
});

test("E4: alignment buttons are disabled with an explanation when the bundle has no TextAlign extension", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.match(source, /typeof this\.ttEditor\.commands\?\.setTextAlign === "function"/u);
  assert.match(source, /button\.disabled = !canAlign/u);
});

const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", () => {
  const { commands } = build();
  const controller = realController();
  const disconnect = commands.connectUi(controller);
  const ids = commands.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => commands.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2, "a rejected second connection leaves the first intact");
  disconnect();
  assert.equal(controller.commands.size, 0);
  commands.connectUi(controller);
  commands.destroy();
  assert.equal(controller.commands.size, 0);
});

test("the window attaches the contract once through the shared base and keeps no private registration", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.equal([...source.matchAll(/attachApplicationContract\(/gu)].length, 0);
  assert.equal([...source.matchAll(/= command\(/gu)].length, 29);
  assert.equal([...source.matchAll(/= state\(/gu)].length, 2);
  assert.ok(!source.includes("CommandRegistry"));
  assert.ok(!source.includes("registerCommand("), "no direct controller registration");
  assert.ok(!/this\.applicationContract\s*=/u.test(source), "pre-assigning would make the attach a silent no-op");
});

test("real toolbar events: undo, redo, format, search options and replace buttons execute the shared commands and change what the user sees", async () => {
  const fixture = build({ tabs: [Object.assign({ id: "t1", path: "/home/u/a.txt", title: "a.txt", content: "alpha beta alpha", originalContent: "alpha beta alpha", mode: "code", dirty: false })] });
  const { app } = fixture;
  Object.assign(app, { _commandBindings: new Map(), _agentControlCleanups: new Map(), _agentControlElements: new Map() });
  const make = () => ({ dataset: {}, disabled: false, isConnected: true, listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, handler); }, removeEventListener(event) { this.listeners.delete(event); }, setAttribute() {}, getAttribute() { return null; } });
  const click = async element => { element.listeners.get("click")({ preventDefault() {} }); await tick(); };
  const calls = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { calls.push([id, input]); return execute(id, input); };

  await run(fixture, "text-editor.append-plain-text", { text: "!" });
  assert.equal(app.cmEditor.text, "alpha beta alpha!");
  const undo = make(); app.bindCommand(undo, { commandId: "text-editor.edit.undo", input: () => app._ownFile() });
  await click(undo);
  assert.equal(app.cmEditor.text, "alpha beta alpha", "the undo button changed the buffer through the shared executor");
  const redo = make(); app.bindCommand(redo, { commandId: "text-editor.edit.redo", input: () => app._ownFile() });
  await click(redo);
  assert.equal(app.cmEditor.text, "alpha beta alpha!");

  app.findInput.value = "alpha";
  await run(fixture, "text-editor.find", { query: "alpha" });
  const matchCase = make(); app.bindCommand(matchCase, { commandId: "text-editor.search.options", input: () => ({ matchCase: !app.matchCase }) });
  await click(matchCase);
  assert.equal(app.matchCase, true);
  app.replaceInput.value = "omega";
  const replaceAll = make(); app.bindCommand(replaceAll, { commandId: "text-editor.search.replace", input: () => ({ replacement: app.replaceInput.value, scope: "all", ...app._ownFile() }) });
  await click(replaceAll);
  assert.equal(app.cmEditor.text, "omega beta omega!", "the Replace All button used the typed replacement");
  assert.deepEqual(calls.slice(-1)[0], ["text-editor.search.replace", { replacement: "omega", scope: "all", path: "/home/u/a.txt" }]);

  const disabled = make(); disabled.disabled = true; app.bindCommand(disabled, { commandId: "text-editor.edit.undo", input: () => app._ownFile() });
  disabled.disabled = true;
  await click(disabled);
  assert.equal(app.cmEditor.text, "omega beta omega!", "a disabled control does nothing");
  assert.equal(app.releaseCommandBindings({ contains: () => true }) >= 5, true);
});

test("live scenario: refuses a user's open editor, owns its window and files, human parity, recovery snapshot, evidence only after cleanup", async () => {
  const { startPreflight, CONTROLS } = await import("../../../../../scripts/test/text-editor-live-contract.mjs");
  assert.deepEqual(startPreflight({ editorWindows: [], editorControllers: [] }), { safe: true, problems: [] });
  assert.match(startPreflight({ editorWindows: [{ id: "w" }], editorControllers: [] }).problems[0], /TEXT_EDITOR_OPEN/u);
  assert.match(startPreflight({ editorWindows: [], editorControllers: [{ appId: "x" }] }).problems[0], /CONTROLLER_CONNECTED/u);
  assert.match(startPreflight({ editorWindows: null, editorControllers: [] }).problems[0], /UNREADABLE_WINDOWS/u);
  const read = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const live = read("../../../../../scripts/test/text-editor-live-contract.mjs");
  const wrapper = read("../../../../../scripts/just/test-text-editor-live.sh");
  const app = read("../src/client/components/OsTextEditorApp.js");
  assert.ok(!live.includes("--app-id") && live.includes("windowInstanceId") && live.includes("semanticResult") && live.includes("generation"), "locked to an owned window, generation and the shared result helper");
  assert.ok(live.indexOf("await writeFile(restore.recoveryFile") < live.indexOf('openSurface(EDITOR_ID, "editor")'), "the saved-tabs snapshot is persisted before the editor is launched");
  assert.ok(live.indexOf("await rm(restore.recoveryFile") > live.indexOf("editor saved tabs not restored exactly"), "the snapshot is discarded only after a verified restoration");
  assert.ok(live.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > live.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  assert.ok(live.includes("blocked") && live.includes("process.exitCode = 2"), "a user's open editor is reported as blocked, never as passed");
  assert.ok(!/FileManagerRpc\.deletePaths", \{ paths: \[(?!folder)/u.test(live), "only the owned folder is ever deleted");
  assert.ok(wrapper.includes("appmage-live-lib.mjs"), "the wrapper copies the shared helper");
  for (const marker of ["Find & Replace", "Undo", "Redo", "Save (Ctrl+S)", "ote-search-input", "ote-search-opts", "ote-search-actions"]) assert.ok(app.includes(marker), `live selector target exists in the window: ${marker}`);
  assert.equal(Object.keys(CONTROLS).length, 13);   // regex toggle, Bold and Heading 1, terminal drawer toggle, word wrap toggle
});

test("E6: human actions that arrive while a command is still settling wait their turn instead of being dropped", async () => {
  const fixture = build({ files: { "/home/u/a.txt": "old" } });
  const { app } = fixture;
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  // hold the contract busy well past the old 3 s give-up with a save whose read-back is slow
  let releaseSave;
  const originalRpc = app.rpc;
  app.rpc = async (method, params) => { if (method === "FileManagerRpc.writeFile") await new Promise(resolve => { releaseSave = resolve; }); return originalRpc(method, params); };
  app.currentTab.dirty = true; app.currentTab.content = "new";
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const save = OsTextEditorApp.prototype.runCommand.call(app, "document.save", { filePath: "/home/u/a.txt" });
    await flush();
    const search = OsTextEditorApp.prototype.runCommand.call(app, "text-editor.search.set-open", { open: true });
    const options = OsTextEditorApp.prototype.runCommand.call(app, "text-editor.search.options", { matchCase: true });
    for (let elapsed = 0; elapsed < 5500; elapsed += 250) { mock.timers.tick(250); await flush(); }   // well past the old 3 s give-up
    assert.equal(app.searchPanel.dataset.open, "false", "nothing ran while the save was busy, and nothing was dropped yet");
    releaseSave?.();
    for (let elapsed = 0; elapsed < 8000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    await Promise.all([save, search, options]);
    assert.equal(app.matchCase, true, "the queued option change ran after the save settled");
    assert.equal(app.searchPanel.dataset.open, "true");
  } finally { mock.timers.reset(); }
});

test("E6: queued human actions keep their order, a failure does not block the ones behind it, and a closed window drops them", async () => {
  const fixture = build();
  const { app } = fixture;
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = async (id, input) => { order.push(`${id}:${JSON.stringify(input)}`); return execute(id, input); };
  const first = OsTextEditorApp.prototype.runCommand.call(app, "text-editor.tab.select", { tabId: "no-such-tab" });   // fails
  const second = OsTextEditorApp.prototype.runCommand.call(app, "text-editor.search.options", { matchCase: true });
  const third = OsTextEditorApp.prototype.runCommand.call(app, "text-editor.search.options", { matchCase: false });
  assert.equal(await first, null);
  assert.ok(await second);
  assert.ok(await third);
  assert.equal(order.length, 3);
  assert.match(order[0], /tab\.select/u);
  assert.equal(app.matchCase, false, "the later action won");
  app.destroyed = true;
  assert.equal(await OsTextEditorApp.prototype.runCommand.call(app, "text-editor.search.options", { matchCase: true }), null);
  assert.equal(order.length, 3, "nothing runs after the window closed");
});

test("F1: an inline format on a collapsed cursor is verified through the editor's active stored mark; everything else still needs the document to change", async () => {
  const fixture = build();
  const rich = fixture.mk("/h/r.md", "text");
  rich.mode = "wysiwyg"; fixture.app.documentTabs.push(rich); fixture.mount(rich);
  const editor = () => fixture.app.ttEditor;
  editor().collapsed = true;
  const bold = await run(fixture, "text-editor.format.toggle", { format: "bold" });
  assert.equal(bold.verification.passed, true, "the stored mark flipped");
  assert.deepEqual([bold.verification.evidence.jsonChanged, bold.verification.evidence.storedMarkFlipped, bold.verification.evidence.activeBefore, bold.verification.evidence.activeAfter], [false, true, false, true]);
  const off = await run(fixture, "text-editor.format.toggle", { format: "bold" });
  assert.equal(off.verification.passed, true, "toggling it off is verified the same way");
  assert.equal(off.verification.evidence.activeAfter, false);
  // a toggle that does nothing is still caught on a collapsed cursor
  const toggle = fixture.app.toggleFormat;
  fixture.app.toggleFormat = () => {};
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "italic" }), code("VERIFICATION_FAILED"));
  fixture.app.toggleFormat = toggle;
  // block formats do not get the stored-mark allowance: the document must change
  fixture.app.toggleFormat = () => { editor().stored.add("bold"); };
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "h1" }), code("VERIFICATION_FAILED"));
  fixture.app.toggleFormat = toggle;
  const heading = await run(fixture, "text-editor.format.toggle", { format: "h1" });
  assert.equal(heading.verification.evidence.jsonChanged, true);
  // with a real selection, a stored-mark flip without a document change is not an effect
  editor().collapsed = false;
  fixture.app.toggleFormat = () => { editor().stored.add("underline"); };
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "underline" }), code("VERIFICATION_FAILED"));
  fixture.app.toggleFormat = toggle;
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "strike" })).verification.evidence.jsonChanged, true);
  // an editor that cannot report its active state cannot prove a collapsed-cursor effect
  editor().collapsed = true;
  editor().isActive = () => { throw new Error("no state"); };
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "code" }), code("VERIFICATION_FAILED"));
});

test("Save As is create-only, validates its destination, reads the bytes back and binds the tab", async () => {
  const fixture = build({ files: { "/home/u/existing.txt": "someone else's file" } });
  await run(fixture, "text-editor.document.new");
  await run(fixture, "text-editor.append-plain-text", { text: "fresh draft" });
  const tabId = fixture.app.activeTabId;
  const saveAs = input => run(fixture, "text-editor.document.save-as", input);
  // bad destinations never reach the backend
  for (const bad of ["relative.txt", "/home/u/dir/", "/home/u/new\nline.txt", `/${"x".repeat(4100)}.txt`]) {
    await assert.rejects(saveAs({ filePath: bad }), code("INVALID_COMMAND_INPUT"), bad.slice(0, 40));
  }
  for (const bad of ["/home/u/program.exe", "/home/u/photo.png", "/home/u/backup.tar.gz", "/home/u/letter.docx", ...["docm", "xlsm", "pptm", "dotx", "jar", "cab", "lzma"].map(end => `/home/u/a.${end}`)]) await assert.rejects(saveAs({ filePath: bad }), code("NOT_A_TEXT_NAME"), bad);
  assert.deepEqual(fixture.written, []);
  // an existing file is refused and left exactly as it was; the tab stays untitled and dirty
  await assert.rejects(saveAs({ filePath: "/home/u/existing.txt" }), code("TARGET_EXISTS"));
  assert.equal(fixture.files["/home/u/existing.txt"], "someone else's file");
  const tab = fixture.app.currentTab;
  assert.equal(tab.path, null);
  assert.equal(tab.dirty, true);
  // a new path is written create-only, read back and bound
  const done = await saveAs({ filePath: "/home/u/draft.txt" });
  assert.equal(done.verification.passed, true);
  assert.equal(fixture.written.at(-1).createOnly, true);
  assert.equal(fixture.files["/home/u/draft.txt"], "fresh draft");
  assert.equal(fixture.app.currentTab.id, tabId);
  assert.equal(fixture.app.currentTab.path, "/home/u/draft.txt");
  assert.equal(fixture.app.currentTab.title, "draft.txt");
  assert.equal(fixture.app.currentTab.dirty, false);
  assert.equal(fixture.commands.commands.get("document.save").enabled(), true, "the bound tab is now agent-saveable");
});

test("Save As takes any name for a text file, and an empty document; a file saved so can be opened again (TXT-3)", async () => {
  for (const name of ["server.log", "table.csv", "main.c", "notes", ".hidden", "data.unknown", "Makefile"]) {
    const fixture = build();
    await run(fixture, "text-editor.document.new");
    const filePath = `/home/u/${name}`;
    assert.equal((await run(fixture, "text-editor.document.save-as", { filePath })).verification.passed, true, name);
    assert.equal(fixture.files[filePath], "", name);
    assert.equal(fixture.app.currentTab.path, filePath);
    await run(fixture, "text-editor.document.new");
    assert.equal((await run(fixture, "text-editor.document.open", { path: filePath })).result.reused, true);
  }
});

test("a person who chooses the name of a picture reads why in their language; a failed save shows no raw words", async () => {
  const fixture = build(), app = fixture.app;
  app.config.supportedExtensions = [];
  app.t = (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_all, key) => vars[key]);
  let chosen = "/home/u/photo.png";
  app.showFileSelectorDialog = async () => chosen;
  assert.equal(await app.saveActiveFileAs(), null);
  assert.match(fixture.dialogs.at(-1), /“photo\.png” is a name for another kind of file/u);
  chosen = "/home/u/full.log";
  const rpc = app.rpc;
  app.rpc = async (method, params) => { if (method.endsWith("writeFileVerified")) throw Object.assign(new Error("raw ENOSPC"), { code: "NO_SPACE" }); return rpc(method, params); };
  assert.equal(await app.saveActiveFileAs(), null);
  assert.match(fixture.dialogs.at(-1), /there is no space left\. Your changes are still here/u);
});

test("Save As whose bytes read back differently is not verified and does not bind the tab", async () => {
  const fixture = build();
  await run(fixture, "text-editor.document.new");
  await run(fixture, "text-editor.append-plain-text", { text: "intended" });
  fixtureOverride.set("/home/u/tampered.txt", "something else was stored");
  try {
    await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/tampered.txt" }), code("SAVE_NOT_VERIFIED"));
  } finally { fixtureOverride.clear(); }
  assert.equal(fixture.app.currentTab.path, null);
  assert.equal(fixture.app.currentTab.dirty, true);
});

async function untitledWithText(fixture, text) {
  await run(fixture, "text-editor.document.new");
  await run(fixture, "text-editor.append-plain-text", { text });
  return fixture.app.currentTab;
}

test("An edit made while Save As runs is preserved as unsaved and the path is still bound", async () => {
  for (const when of ["afterWrite", "afterReadback"]) {
    const fixture = build();
    const tab = await untitledWithText(fixture, "first");
    fixture.hooks[when] = () => { fixture.engines.get(tab.id).set("first plus a newer edit"); fixture.hooks[when] = null; };
    const result = await run(fixture, "text-editor.document.save-as", { filePath: `/home/u/${when}.txt` }).catch(error => error);
    assert.equal(fixture.files[`/home/u/${when}.txt`], "first", `${when}: the file holds exactly what was saved`);
    assert.equal(tab.path, `/home/u/${when}.txt`);
    assert.equal(tab.dirty, true, `${when}: the newer edit is still unsaved`);
    assert.equal(tab.content, "first plus a newer edit", `${when}: the newer edit is not lost`);
    assert.equal(tab.originalContent, "first");
    // and the command does not claim a clean save
    assert.ok(result instanceof Error ? result.code === "VERIFICATION_FAILED" : result.verification?.passed !== true);
  }
});

test("A tab switch or replacement during Save As never rebinds the destination to another document", async () => {
  // switched to another tab after the write
  let fixture = build();
  let tab = await untitledWithText(fixture, "draft");
  let other = fixture.app.documentTabs.find(item => item !== tab);
  fixture.hooks.afterWrite = () => { fixture.app.selectTab(fixture.app.documentTabs[0].id); fixture.hooks.afterWrite = null; };
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/switched.txt" }), code("STALE_TARGET"));
  assert.equal(tab.path, null, "the untitled tab was not bound");
  assert.equal(other.path, "/home/u/a.txt", "the other tab keeps its own path");
  assert.equal(fixture.files["/home/u/switched.txt"], "draft", "the written file is kept, not deleted");
  // switched after the read-back (the late case)
  fixture = build();
  tab = await untitledWithText(fixture, "late");
  fixture.hooks.afterReadback = () => { fixture.app.selectTab(fixture.app.documentTabs[0].id); fixture.hooks.afterReadback = null; };
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/late.txt" }), code("STALE_TARGET"));
  assert.equal(tab.path, null);
  assert.equal(fixture.app.documentTabs[0].path, "/home/u/a.txt");
  // the tab object was replaced by a different object with the same id
  fixture = build();
  tab = await untitledWithText(fixture, "replaced");
  fixture.hooks.afterReadback = () => {
    const index = fixture.app.documentTabs.indexOf(tab);
    const replacement = { ...tab, path: null, content: "someone else's document", originalContent: "someone else's document" };
    fixture.app.documentTabs[index] = replacement;
    fixture.hooks.afterReadback = null;
  };
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/replaced.txt" }), code("STALE_TARGET"));
  assert.equal(fixture.app.documentTabs.find(item => item.id === tab.id).path, null, "the replacement tab was not bound");
});

test("The human Save As confirms before replacing and uses the same executor; the command replaces only when it says so", async () => {
  const fixture = build({ files: { "/home/u/exists.txt": "old content" } });
  const tab = await untitledWithText(fixture, "from the human flow");
  const calls = [];
  fixture.app.flushActiveEditorToTab = () => {};
  fixture.app.showFileSelectorDialog = async () => "/home/u/exists.txt";
  fixture.app.showDialog = async (kind, message, options) => { calls.push({ kind, message, actions: options.actions.map(item => item.value) }); return fixture.choice; };
  fixture.app.rpc = (original => async (method, params) => {
    if (method === "FileManagerRpc.getFileMetadata" && params.filePath === "/home/u/exists.txt") return { size: 11, isDirectory: false };
    return original(method, params);
  })(fixture.app.rpc);
  // declined: nothing is written
  fixture.choice = "cancel";
  assert.equal(await OsTextEditorApp.prototype.saveActiveFileAs.call(fixture.app), null);
  assert.equal(fixture.files["/home/u/exists.txt"], "old content");
  assert.equal(tab.path, null);
  assert.deepEqual(calls[0].actions, ["cancel", "replace"]);
  // confirmed: the same executor replaces, verifies and binds
  fixture.choice = "replace";
  const done = await OsTextEditorApp.prototype.saveActiveFileAs.call(fixture.app);
  assert.equal(done.filePath, "/home/u/exists.txt");
  assert.equal(fixture.files["/home/u/exists.txt"], "from the human flow");
  assert.equal(fixture.written.at(-1).createOnly, false);
  assert.equal(tab.path, "/home/u/exists.txt");
  assert.equal(tab.dirty, false);
  // the command refuses a file that is there, whatever the person did before, and replaces it only with replace: true
  const second = build({ files: { "/home/u/exists.txt": "old content" } });
  await untitledWithText(second, "agent text");
  await assert.rejects(run(second, "text-editor.document.save-as", { filePath: "/home/u/exists.txt" }), code("TARGET_EXISTS"));
  assert.equal(second.files["/home/u/exists.txt"], "old content");
  await assert.rejects(run(second, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: false }), code("TARGET_EXISTS"));
  const saveAs = second.commands.commands.get("text-editor.document.save-as");
  assert.deepEqual(saveAs.loses, { replace: true }, "the shared question before something is lost (permissions/Loses.js)");
  assert.equal(await losesSomething(saveAs.loses, { filePath: "/home/u/exists.txt", replace: true }, "/home/u"), true);
  assert.equal(await losesSomething(saveAs.loses, { filePath: "/home/u/exists.txt" }, "/home/u"), false);
  const replaced = await run(second, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true, document: documentOf(second) });
  assert.equal(replaced.verification.passed, true);
  assert.equal(second.files["/home/u/exists.txt"], "agent text");
  assert.equal(second.app.currentTab.path, "/home/u/exists.txt");
  // a second Save As while one is still running is refused
  const busy = build();
  await untitledWithText(busy, "x");
  busy.domain.savingAs = true;
  await assert.rejects(busy.domain.saveDocumentAs({ filePath: "/home/u/y.txt" }), code("COMMAND_BUSY"));
});

// ---- regular expressions: ONE bounded path for humans and agents --------------------------------------------------------
// The browser worker is a Blob worker; here the same worker source runs in a real worker thread that is really terminated.
function nodeSandbox(log = []) {
  return () => {
    const code = `const { parentPort } = require("node:worker_threads");
const self = { postMessage: message => parentPort.postMessage(message) };
parentPort.on("message", data => self.onmessage({ data }));
${REGEX_WORKER_SOURCE}`;
    const worker = new Worker(code, { eval: true });
    log.push("created");
    return {
      post: message => worker.postMessage(message),
      onMessage: handler => { worker.on("message", handler); worker.unref(); },   // listening re-refs the port: unref after
      onError: handler => worker.on("error", () => handler()),
      terminate: () => { log.push("terminated"); worker.terminate(); }
    };
  };
}
// The time bound in the catastrophic-pattern tests must sit well below the time JavaScriptCore itself takes to give up: past a
// backtracking limit it stops and reports "no match" (measured 2026-12-22, Bun 1.4.5: about 0.45 s on a GitHub runner, 1.2-1.9 s
// on a laptop, for "(a+)+$" on 20+ a's then b). A bound above that turns the expected REGEX_TIMEOUT into "ready, no results".
// Starting the worker thread takes about 20 ms, so 150 ms leaves room on both sides.
const CATASTROPHIC_BOUND_MS = 150;
function withRegex(fixture, options = {}) {
  const log = [];
  fixture.app._regexClient = new RegexSearchClient({ workerFactory: options.factory || nodeSandbox(log), limits: options.limits });
  fixture.sandboxLog = log;
  return fixture;
}
const typed = async (fixture, value) => { fixture.app.findInput.value = value; fixture.app._scheduleSearch(); await new Promise(resolve => setTimeout(resolve, 260)); await fixture.app.searchSettled; };

test("regex find uses worker offsets only: the page thread never runs the pattern, state and verification report it", async () => {
  const fixture = withRegex(build());
  const realExec = RegExp.prototype.exec;
  let patternRunsOnPageThread = 0;
  RegExp.prototype.exec = function patched(value) { if (this.source.includes("qu")) patternRunsOnPageThread += 1; return realExec.call(this, value); };
  try {
    const found = await run(fixture, "text-editor.find", { query: "qu\\w+", regex: true });
    assert.equal(found.result.count, 2);
    assert.equal(found.result.regex, true);
    assert.equal(found.verification.passed, true);
    assert.equal(state(fixture).search.useRegex, true);
    assert.equal(state(fixture).search.phase, "ready");
    assert.equal(patternRunsOnPageThread, 0, "the untrusted pattern was not executed on the page thread (find, verify)");
  } finally { RegExp.prototype.exec = realExec; }
  const alternation = await run(fixture, "text-editor.find", { query: "(fox|dog)", regex: true });
  assert.equal(alternation.result.count, 2);
  const caseFirst = await run(fixture, "text-editor.search.options", { matchCase: true });
  assert.deepEqual([caseFirst.result.useRegex, caseFirst.verification.passed], [true, true], "options keep the regex flag and re-search through the worker");
  const literal = await run(fixture, "text-editor.find", { query: "qu\\w+" });
  assert.equal(literal.result.count, 0, "as literal text the same query matches nothing");
  assert.equal(state(fixture).search.useRegex, false);
  assert.equal(state(fixture).search.phase, "ready");
});

test("regex options toggle the current query, need a query first, and zero-length matches terminate", async () => {
  const fixture = withRegex(build());
  await assert.rejects(run(fixture, "text-editor.search.options", { useRegex: true }), code("CONTROL_NOT_ACTIONABLE"));
  await run(fixture, "text-editor.find", { query: "q.ick" });
  assert.equal(state(fixture).search.matchCount, 0);
  const on = await run(fixture, "text-editor.search.options", { useRegex: true });
  assert.deepEqual([on.result.useRegex, on.result.matchCount, on.verification.passed], [true, 2, true]);
  const off = await run(fixture, "text-editor.search.options", { useRegex: false });
  assert.deepEqual([off.result.useRegex, off.result.matchCount], [false, 0]);
  const zero = await run(fixture, "text-editor.find", { query: "x*", regex: true });
  assert.ok(zero.result.count > 0 && zero.result.count <= 10_000, "a zero-length pattern finishes with bounded matches");
});

test("invalid, catastrophic, oversize and unavailable-sandbox patterns are typed failures that restore the previous search", async () => {
  const fixture = withRegex(build({ tabs: [{ id: "doc-big", path: "/home/u/big.txt", title: "big.txt", content: `${"a".repeat(34)}b ${"a ".repeat(10)}`, originalContent: "", mode: "code", dirty: false }] }), { limits: { timeoutMs: CATASTROPHIC_BOUND_MS } });
  await run(fixture, "text-editor.find", { query: "a" });
  const before = JSON.stringify(state(fixture).search);
  const matchesBefore = JSON.stringify(fixture.app.searchMatches);
  await assert.rejects(run(fixture, "text-editor.find", { query: "(", regex: true }), code("INVALID_PATTERN"));
  await assert.rejects(run(fixture, "text-editor.find", { query: "x".repeat(129), regex: true }), anyCode("INVALID_COMMAND_INPUT", "INVALID_QUERY"));
  const started = Date.now();
  await assert.rejects(run(fixture, "text-editor.find", { query: "(a+)+$", regex: true }), code("REGEX_TIMEOUT"));
  assert.ok(Date.now() - started < 3000, "the catastrophic pattern was stopped, not waited out");
  assert.equal(JSON.stringify(state(fixture).search), before, "a refused pattern restored the search state exactly");
  assert.equal(JSON.stringify(fixture.app.searchMatches), matchesBefore, "and the previous matches");
  // after a timeout the worker is replaced: the next pattern works on a fresh one
  fixture.app._regexClient.limits = { ...fixture.app._regexClient.limits, timeoutMs: 20_000 };   // starting a worker counts too, and a busy computer is slow at it
  const ok = await run(fixture, "text-editor.find", { query: "b", regex: true });
  assert.equal(ok.result.count, 1);
  assert.ok(fixture.sandboxLog.filter(entry => entry === "created").length >= 2, "the timed-out worker was replaced");
  const noSandbox = withRegex(build(), { factory: () => null });
  await assert.rejects(run(noSandbox, "text-editor.find", { query: "(a+)+$", regex: true }), code("REGEX_SANDBOX_UNAVAILABLE"));
  assert.equal(state(noSandbox).search.useRegex, false);
  const blocked = withRegex(build(), { factory: () => { throw new Error("Worker construction blocked"); } });
  await assert.rejects(run(blocked, "text-editor.find", { query: "(a+)+$", regex: true }), code("REGEX_SANDBOX_UNAVAILABLE"));
  const many = withRegex(build({ tabs: [{ id: "doc-many", path: "/home/u/many.txt", title: "many.txt", content: "a".repeat(12_000), originalContent: "", mode: "code", dirty: false }] }));
  await assert.rejects(run(many, "text-editor.find", { query: "a", regex: true }), code("SEARCH_TOO_BROAD"));
});

test("a catastrophic pattern does not block the event loop and a human sees a label instead of a frozen window", async () => {
  const fixture = withRegex(build({ tabs: [{ id: "doc-cat", path: "/home/u/c.txt", title: "c.txt", content: `${"a".repeat(36)}b`, originalContent: "", mode: "code", dirty: false }] }), { limits: { timeoutMs: CATASTROPHIC_BOUND_MS } });
  fixture.app.useRegex = true;
  let ticks = 0;
  const interval = setInterval(() => { ticks += 1; }, 20);
  await typed(fixture, "(a+)+$");
  clearInterval(interval);
  assert.ok(ticks >= 10, `timers kept firing while the pattern ran (${ticks} ticks): it ran off the page thread`);
  assert.equal(fixture.app.searchPhase, "error");
  assert.equal(fixture.app.searchErrorCode, "REGEX_TIMEOUT");
  assert.equal(fixture.app.searchCount.textContent, "Pattern too slow");
  assert.deepEqual(fixture.app.searchMatches, []);
});

test("human typing is debounced and superseded: only the last pattern's result is applied", async () => {
  const fixture = withRegex(build());
  fixture.app.useRegex = true;
  fixture.app.findInput.value = "qu";
  fixture.app._scheduleSearch();
  fixture.app.findInput.value = "qui";
  fixture.app._scheduleSearch();
  fixture.app.findInput.value = "quick";
  fixture.app._scheduleSearch();
  assert.equal(fixture.app.searchPhase, "searching");
  assert.equal(fixture.sandboxLog.length, 0, "nothing was sent while the user is still typing");
  await new Promise(resolve => setTimeout(resolve, 300));
  await fixture.app.searchSettled;
  assert.equal(fixture.sandboxLog.filter(entry => entry === "created").length, 1, "one request for the final text");
  assert.equal(fixture.app.searchMatches.length, 2);
  assert.equal(fixture.app.searchPhase, "ready");
});

test("results of an older document are dropped and never applied; an edit or tab switch during a search triggers a new one", async () => {
  const fixture = build();
  const inner = nodeSandbox();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  fixture.app._regexClient = new RegexSearchClient({
    workerFactory: () => {
      const worker = inner();
      // the worker is started only when the test lets it, so the document can change while the request is in flight
      return { ...worker, post: message => { gate.then(() => worker.post(message)); } };
    }
  });
  fixture.app.useRegex = true;
  fixture.app.findInput.value = "quick";
  fixture.app.searchPanel.dataset.open = "true";
  const first = fixture.app._startRegexSearch(true);
  const engine = fixture.engines.get(fixture.app.activeTabId);
  engine.set(`${engine.text} quick quick`);        // an edit while the request is in flight
  release();
  await first;
  await new Promise(resolve => setTimeout(resolve, 100));
  await fixture.app.searchSettled;
  assert.equal(fixture.app.searchMatches.length, 4, "the old result (2) was dropped; the fresh search of the new document (4) was applied");
  assert.equal(fixture.app._regexMatchesCurrent(), true);
  // and now a plain edit makes the stored matches non-current, so replace refuses instead of applying stale offsets
  engine.set(`xx ${engine.text}`);
  assert.equal(fixture.app._regexMatchesCurrent(), false);
  await assert.rejects(run(fixture, "text-editor.search.replace", { replacement: "Z", scope: "all" }), code("STALE_TARGET"));
  assert.equal(engine.text.includes("Z"), false, "nothing was replaced from stale offsets");
});

test("regex replace matches by stored offsets but the replacement is literal; refuses stale; rich tabs search by text node", async () => {
  const fixture = withRegex(build());
  await run(fixture, "text-editor.find", { query: "qu\\w+", regex: true });
  const replaced = await run(fixture, "text-editor.search.replace", { replacement: "[$&|$1]", scope: "all" });
  assert.deepEqual([replaced.result.replaced, replaced.verification.passed], [2, true]);
  const text = fixture.commands.read("text-editor.buffer", { length: 4096 }).value.text;
  assert.equal(text, "The [$&|$1] brown fox jumps over the [$&|$1] blue fox.", "no capture-group substitution, same as the human Replace box");
  await fixture.app.searchSettled;
  assert.equal(state(fixture).search.useRegex, true, "the regex stayed active across the replace");
  const rich = withRegex(build({ tabs: [{ id: "doc-md", path: "/home/u/r.md", title: "r.md", content: "alpha beta", originalContent: "alpha beta", mode: "wysiwyg", dirty: false }] }));
  const seen = [];
  rich.engines.get("doc-md").state.doc.descendants = visit => { for (const [pos, text] of [[1, "alpha beta"], [20, "al gamma"]]) { seen.push(pos); visit({ isText: true, text }, pos); } };
  const richFind = await run(rich, "text-editor.find", { query: "al\\w*", regex: true });
  assert.equal(richFind.result.count, 2, "each text node is matched on its own, offsets carry the node position");
  assert.deepEqual(rich.app.searchMatches, [{ from: 1, to: 6 }, { from: 20, to: 22 }]);
});

test("replace-all in the human path applies validated regex offsets and then searches the new document", async () => {
  const fixture = withRegex(build());
  fixture.app.useRegex = true;
  fixture.app.searchPanel.dataset.open = "true";
  await typed(fixture, "qu\\w+");
  assert.equal(fixture.app.searchMatches.length, 2);
  fixture.app.replaceInput.value = "Q";
  fixture.app.replaceAll();
  const engine = fixture.engines.get(fixture.app.activeTabId);
  assert.equal(engine.text, "The Q brown fox jumps over the Q blue fox.");
  await fixture.app.searchSettled;
  assert.equal(fixture.app.searchMatches.length, 0, "the follow-up search of the new document found nothing");
  // out of date: matches computed, then the document edited, replace-all refuses and re-searches
  await typed(fixture, "Q");
  engine.set(`${engine.text} more`);
  fixture.app.replaceAll();
  assert.equal(engine.text.includes("Z"), false);
  assert.equal(fixture.app.searchCount.textContent, "Results are out of date, searching again");
});

// ---- embedded terminal drawer: visibility and lifetime ------------------------------------------------------------------
function drawerFixture({ create, listed = ids => ids.map(id => ({ id })) } = {}) {
  const fixture = build();
  const made = [];
  const rpcBase = fixture.app.rpc;
  fixture.app.createManagedComponent = async (name, host, config) => {
    if (create) return create(name, host, config, made);
    const panel = { sessions: [{ id: `pty-${made.length + 1}` }], destroyed: 0, config, destroy() { this.destroyed += 1; } };
    made.push(panel);
    return panel;
  };
  fixture.app.rpc = async (method, params) => {
    if (method === "TerminalRpc.listSessions") return listed(made.flatMap(panel => panel.sessions.map(item => item.id)));
    return rpcBase(method, params);
  };
  fixture.made = made;
  return fixture;
}
const terminalState = fixture => fixture.commands.read("text-editor.state", {}).value.terminal;

test("terminal drawer: the command opens one embedded panel with its own session, verifies it in the PTY service and reports bounded state", async () => {
  const fixture = drawerFixture();
  assert.deepEqual(terminalState(fixture), { open: false, ready: false, sessionCount: 0 });
  const opened = await run(fixture, "text-editor.terminal.set-open", { open: true });
  assert.equal(opened.verification.passed, true);
  assert.equal(opened.verification.evidence.ownedSessionListed, true);
  assert.deepEqual(terminalState(fixture), { open: true, ready: true, sessionCount: 1 });
  assert.equal(fixture.made.length, 1);
  assert.equal(fixture.made[0].config.embedded, true, "the panel is mounted embedded: its own session only, never the Terminal app's");
  const json = JSON.stringify(fixture.commands.read("text-editor.state", {}).value);
  assert.ok(!json.includes("pty-1"), "state carries no session id");
  // hide keeps the panel and its shell; show again does not mount a second one
  const hidden = await run(fixture, "text-editor.terminal.set-open", { open: false });
  assert.equal(hidden.verification.passed, true);
  assert.equal(fixture.made[0].destroyed, 0, "hiding keeps the shell for the life of the window");
  await run(fixture, "text-editor.terminal.set-open", { open: true });
  assert.equal(fixture.made.length, 1);
  await assert.rejects(run(fixture, "text-editor.terminal.set-open", { open: "yes" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.terminal.set-open", {}), code("INVALID_COMMAND_INPUT"));
});

test("terminal drawer: opening is not verified unless the owning PTY service lists the drawer's session", async () => {
  const fixture = drawerFixture({ listed: () => [] });
  await assert.rejects(run(fixture, "text-editor.terminal.set-open", { open: true }), code("VERIFICATION_FAILED"));
});

test("terminal drawer: a listed session whose shell has exited, or one of several owned sessions missing, is not a verified open", async () => {
  // listSessions keeps records of exited sessions: presence alone proves nothing
  const exited = drawerFixture({ listed: ids => ids.map(id => ({ id, exited: true })) });
  await assert.rejects(run(exited, "text-editor.terminal.set-open", { open: true }), code("VERIFICATION_FAILED"));
  const mixed = drawerFixture({
    create: async (name, host, config, made) => { const panel = { sessions: [{ id: "a" }, { id: "b" }], destroy() {}, config }; made.push(panel); return panel; },
    listed: () => [{ id: "a", exited: false }, { id: "b", exited: true }]
  });
  await assert.rejects(run(mixed, "text-editor.terminal.set-open", { open: true }), code("VERIFICATION_FAILED"));
  const alive = drawerFixture({ listed: ids => ids.map(id => ({ id, exited: false })) });
  assert.equal((await run(alive, "text-editor.terminal.set-open", { open: true })).verification.passed, true);
  // a missing exited field (older service) is read as not exited only for a listed id; an absent id is still a failure
  const absent = drawerFixture({ listed: () => [{ id: "someone-else" }] });
  await assert.rejects(run(absent, "text-editor.terminal.set-open", { open: true }), code("VERIFICATION_FAILED"));
});

test("terminal drawer: the public command description does not promise that the shell or its descendants ended", async () => {
  const description = build().commands.describe().commands.find(item => item.id === "text-editor.terminal.set-open").description;
  assert.match(description, /session is closed when the window closes/u);
  assert.match(description, /never claims that descendant jobs ended/u);
  assert.ok(!/ended with it|dies with|guarantee/iu.test(description));
});

test("terminal drawer: repeated and concurrent toggles mount exactly one panel", async () => {
  let releases = [];
  const fixture = drawerFixture({
    create: (name, host, config, made) => new Promise(resolve => {
      releases.push(() => { const panel = { sessions: [{ id: `pty-${made.length + 1}` }], destroyed: 0, config, destroy() { this.destroyed += 1; } }; made.push(panel); resolve(panel); });
    })
  });
  const first = fixture.app.toggleTerminal(true);
  const second = fixture.app.toggleTerminal(true);
  const third = fixture.app.toggleTerminal(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases.length, 1, "the second and third toggle wait for the first instead of mounting another panel");
  releases[0]();
  await Promise.all([first, second, third]);
  assert.equal(fixture.made.length, 1);
  assert.equal(fixture.app.bottomDrawer.dataset.open, "false", "the calls ran in order: open, open, close");
});

test("terminal drawer: a failed creation leaves the drawer closed with no panel and a typed error", async () => {
  const fixture = drawerFixture({ create: async () => { throw new Error("TerminalRpc.createSession failed"); } });
  await assert.rejects(run(fixture, "text-editor.terminal.set-open", { open: true }), code("TERMINAL_UNAVAILABLE"));
  assert.equal(fixture.app.terminalPanel, null);
  assert.equal(fixture.app.bottomDrawer.dataset.open, "false");
  assert.deepEqual(terminalState(fixture), { open: false, ready: false, sessionCount: 0 });
});

test("terminal drawer: a panel that finishes starting after the window was destroyed is destroyed with its sessions", async () => {
  let release;
  const fixture = drawerFixture({
    create: (name, host, config, made) => new Promise(resolve => {
      release = () => { const panel = { sessions: [{ id: "pty-late" }], destroyed: 0, config, destroy() { this.destroyed += 1; } }; made.push(panel); resolve(panel); };
    })
  });
  const pending = fixture.app.toggleTerminal(true);
  await new Promise(resolve => setImmediate(resolve));
  fixture.app.destroyed = true;
  release();
  await assert.rejects(pending, code("STALE_TARGET"));
  assert.equal(fixture.made[0].destroyed, 1, "the late panel (and with it its session) was destroyed");
  assert.equal(fixture.app.terminalPanel, null, "it was never adopted by the destroyed window");
});

test("terminal drawer: the toolbar button and Ctrl+` execute the same contract command", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.ok(/this\.btnTerminal = this\.toolBtn\([^\n]*commandId: "text-editor\.terminal\.set-open"/u.test(source));
  assert.ok(/registerHotkey\("ote-terminal"[^\n]*runCommand\("text-editor\.terminal\.set-open"/u.test(source));
});

test("Save As maps write failures by explicit code only and shows no path or temporary name", async () => {
  const fixture = build();
  const base = fixture.app.rpc;
  const failures = {
    "/h/blocker/x.txt": { code: "PARENT_NOT_DIRECTORY", message: "A part of the destination path is a file, not a folder", expect: "PARENT_NOT_DIRECTORY" },
    "/h/long.txt": { code: "NAME_TOO_LONG", message: "The destination file name or path is too long", expect: "NAME_TOO_LONG" },
    "/h/locked/f.txt": { code: "PARENT_NOT_WRITABLE", message: "The destination folder cannot be written", expect: "PARENT_NOT_WRITABLE" },
    "/h/rofs.txt": { code: "READ_ONLY_FILESYSTEM", message: "The destination is on a read-only file system", expect: "READ_ONLY_FILESYSTEM" },
    "/h/full.txt": { code: "NO_SPACE", message: "There is no space left for the file", expect: "NO_SPACE" },
    "/h/usb.txt": { code: "PUBLISH_UNSUPPORTED", message: "This file system cannot publish a new file atomically", expect: "PUBLISH_UNSUPPORTED" },
    "/h/there.txt": { code: "FILE_EXISTS", message: "The destination already exists", expect: "TARGET_EXISTS" },
    // a raw EEXIST is the old parent-is-a-file misclassification: it is NOT a destination collision
    "/h/there2.txt": { code: "EEXIST", message: "EEXIST: file already exists, mkdir '/h/blocker'", expect: "SAVE_FAILED" },
    // a recognised code may still arrive with a path from another layer: the shown text is the editor's fixed one
    // published but unconfirmed: reported as such, never as success, and still a typed failure
    "/h/late.txt": { code: "PUBLISHED_NOT_DURABLE", message: "EIO: /h/late.txt", expect: "PUBLISHED_NOT_DURABLE" },
    "/h/pathy.txt": { code: "PARENT_NOT_WRITABLE", message: "EACCES: permission denied, open '/home/u/secret/.appmage-create-9'", expect: "PARENT_NOT_WRITABLE" },
    // unknown codes are a plain save failure with a generic message, never the RPC's text (which may name internal paths)
    "/h/weird.txt": { code: "EIO", message: "EIO: i/o error, link '/home/u/.appmage-create-1234' -> '/h/weird.txt'", expect: "SAVE_FAILED" },
    // wording alone is not a code: a message that merely contains "exist" is not TARGET_EXISTS any more
    "/h/wording.txt": { code: "SOMETHING", message: "the folder does not exist yet", expect: "SAVE_FAILED" }
  };
  fixture.app.rpc = async (method, params) => {
    const failure = method === "FileManagerRpc.writeFileVerified" ? failures[params.filePath] : null;
    if (failure) throw Object.assign(new Error(failure.message), { code: failure.code });
    return base(method, params);
  };
  await run(fixture, "text-editor.document.new");
  await run(fixture, "text-editor.append-plain-text", { text: "unsaved\n" });
  for (const [filePath, failure] of Object.entries(failures)) {
    let thrown = null;
    try { await run(fixture, "text-editor.document.save-as", { filePath }); } catch (error) { thrown = error; }
    assert.ok(thrown, `${filePath} must fail`);
    assert.equal(thrown.code, failure.expect, `${filePath}: ${thrown.code}`);
    assert.equal(thrown.published === true, failure.code.startsWith("PUBLISHED_"), `${filePath}: published metadata`);
    assert.ok(!/\.appmage-create-|\/home\/u|\/h\//u.test(thrown.message), `the shown message names no path or temp file: ${thrown.message}`);
    assert.equal(state(fixture).tabs.find(tab => tab.id === state(fixture).activeTabId).path ?? null, null, "a failed Save As never binds the tab");
  }
});

// ---- drawer input and output --------------------------------------------------------------------------------------------
function ioFixture({ exited = false, accept = true, output = "hello\u001b[0m\n$ " } = {}) {
  const log = { inputs: [], reads: [] };
  const state = { exited, output };
  const fixture = drawerFixture({
    create: async (name, host, config, made) => {
      const panel = {
        sessions: [{ id: "pty-1" }], config, destroyed: 0, destroy() { this.destroyed += 1; }, on() {}, off() {},
        getSafeState() { return { ready: true, activeSessionId: "pty-1", sessions: this.sessions.map((item, index) => ({ id: String(item.id), index, active: true, title: "sh", titleLocked: false, profile: null })) }; },
        async sendInput(sessionId, data) { log.inputs.push({ sessionId, data }); if (state.onSend) await state.onSend(); return accept ? { accepted: true, sessionId, bytes: data.length } : { accepted: false }; },
        async rpc(method, params) {
          if (method !== "TerminalRpc.readOutputSnapshot") throw new Error(`unexpected ${method}`);
          log.reads.push(params);
          if (state.onRead) await state.onRead();
          return { sessionId: params.sessionId, exited: state.exited, exitCode: state.exited ? 0 : null, outputRevision: 7, output: state.output, outputBytes: Buffer.byteLength(state.output), truncated: false, ...(state.override || {}) };
        }
      };
      made.push(panel);
      return panel;
    },
    listed: async ids => { if (state.onList) await state.onList(); return ids.map(id => ({ id, exited: state.exited })); }
  });
  return Object.assign(fixture, { log, io: state });
}

test("Drawer input needs an open drawer, an owned exact session and the Terminal app's confirm and control rules", async () => {
  const fixture = ioFixture();
  const send = input => run(fixture, "text-editor.terminal.send-input", input);
  await assert.rejects(send({ sessionId: "pty-1", text: "echo hi", confirm: true }), code("TARGET_NOT_READY"));
  const opened = await run(fixture, "text-editor.terminal.set-open", { open: true });
  assert.deepEqual(opened.result.sessionIds, ["pty-1"]);
  await assert.rejects(send({ sessionId: "pty-1", text: "echo hi" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(send({ sessionId: "pty-1", text: "echo hi", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(send({ sessionId: "pty-1", text: "a\u0003b", confirm: true }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(send({ sessionId: "pty-1", text: "x".repeat(1025), confirm: true }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(send({ sessionId: "someone-elses-terminal-app-tab", text: "echo hi", confirm: true }), code("TARGET_NOT_FOUND"));
  assert.deepEqual(fixture.log.inputs, [], "no refused call reached the shell");
  const done = await send({ sessionId: "pty-1", text: "echo hi", enter: true, confirm: true });
  assert.deepEqual(done.result, { sessionId: "pty-1", characters: 7, entered: true, accepted: true });
  assert.deepEqual(fixture.log.inputs, [{ sessionId: "pty-1", data: "echo hi\n" }]);
  assert.equal(done.verification.passed, true);
  assert.equal(done.verification.evidence.completion, "not-observed", "admission is never reported as the command's success");
});

test("Drawer input to a shell that exited, or one the shell refuses, is a typed failure and never a success", async () => {
  const gone = ioFixture({ exited: true });
  await run(gone, "text-editor.terminal.set-open", { open: true }).catch(() => {});
  await assert.rejects(run(gone, "text-editor.terminal.send-input", { sessionId: "pty-1", text: "ls", confirm: true }), code("SESSION_EXITED"));
  assert.deepEqual(gone.log.inputs, []);
  const refuse = ioFixture({ accept: false });
  await run(refuse, "text-editor.terminal.set-open", { open: true });
  await assert.rejects(run(refuse, "text-editor.terminal.send-input", { sessionId: "pty-1", text: "ls", confirm: true }), code("INPUT_NOT_ACCEPTED"));
});

test("Drawer output is opt-in, bounded, raw to the caller only and never in state or verification evidence", async () => {
  const fixture = ioFixture({ output: "secret-token-123\u001b[0m\n" });
  await run(fixture, "text-editor.terminal.set-open", { open: true });
  const read = input => run(fixture, "text-editor.terminal.read-output", input);
  for (const bad of [{}, { sessionId: "pty-1", maxBytes: 100 }, { sessionId: "pty-1", maxBytes: 9000 }, { sessionId: "pty-1", maxBytes: 1.5 }])
    await assert.rejects(read(bad), code("INVALID_COMMAND_INPUT"), JSON.stringify(bad));
  await assert.rejects(read({ sessionId: "other" }), code("TARGET_NOT_FOUND"));
  const done = await read({ sessionId: "pty-1", maxBytes: 512 });
  assert.equal(done.result.output, "secret-token-123\u001b[0m\n");
  assert.deepEqual(fixture.log.reads, [{ sessionId: "pty-1", maxBytes: 512 }]);
  assert.equal(done.verification.passed, true);
  assert.ok(!JSON.stringify(done.verification).includes("secret-token"), "evidence carries no output");
  assert.ok(!JSON.stringify(fixture.commands.read("text-editor.state", {}).value).includes("secret-token"), "state carries no output");
  // the default bound applies when maxBytes is omitted
  await read({ sessionId: "pty-1" });
  assert.equal(fixture.log.reads.at(-1).maxBytes, 2048);
});

test("Output of a drawer replaced or closed during the read is STALE_TARGET, and an exited shell is reported as exited", async () => {
  const fixture = ioFixture();
  await run(fixture, "text-editor.terminal.set-open", { open: true });
  fixture.io.onRead = async () => { fixture.app.terminalPanel = null; };
  await assert.rejects(run(fixture, "text-editor.terminal.read-output", { sessionId: "pty-1" }), code("STALE_TARGET"));
  const exited = ioFixture({ exited: true, output: "bye\n" });
  await run(exited, "text-editor.terminal.set-open", { open: true }).catch(() => {});
  exited.app.terminalPanel ??= exited.made[0];
  const done = await run(exited, "text-editor.terminal.read-output", { sessionId: "pty-1" });
  assert.equal(done.result.exited, true);
  assert.equal(done.result.output, "bye\n");
});

test("Hiding, replacing or closing the drawer while the service lookup runs sends NO input", async () => {
  const hide = fixture => fixture.app.toggleTerminal(false);
  const replace = fixture => { fixture.app.terminalPanel = { ...fixture.app.terminalPanel, sessions: [{ id: "pty-2" }] }; };
  const close = fixture => { fixture.app.destroyed = true; };
  for (const [label, change] of [["hidden", hide], ["replaced", replace], ["closed", close]]) {
    const fixture = ioFixture();
    await run(fixture, "text-editor.terminal.set-open", { open: true });
    fixture.io.onList = async () => { fixture.io.onList = null; await change(fixture); };
    await assert.rejects(run(fixture, "text-editor.terminal.send-input", { sessionId: "pty-1", text: "ls", enter: true, confirm: true }), code("STALE_TARGET"), label);
    assert.deepEqual(fixture.log.inputs, [], `${label}: no write reached the shell`);
  }
});

test("A drawer hidden or closed during the write or the read is a stale failure that says the bytes were admitted", async () => {
  const fixture = ioFixture();
  await run(fixture, "text-editor.terminal.set-open", { open: true });
  fixture.io.onSend = async () => { fixture.io.onSend = null; await fixture.app.toggleTerminal(false); };
  const thrown = await run(fixture, "text-editor.terminal.send-input", { sessionId: "pty-1", text: "ls", confirm: true }).then(() => null, error => error);
  assert.equal(thrown?.code, "STALE_TARGET");
  assert.equal(thrown?.admitted, true, "the write happened and the error says so");
  assert.equal(fixture.log.inputs.length, 1);
  await run(fixture, "text-editor.terminal.set-open", { open: true });
  fixture.io.onRead = async () => { fixture.io.onRead = null; await fixture.app.toggleTerminal(false); };
  await assert.rejects(run(fixture, "text-editor.terminal.read-output", { sessionId: "pty-1" }), code("STALE_TARGET"));
});

test("A malformed or over-bound backend output answer is refused, never coerced", async () => {
  const cases = {
    "wrong session": { sessionId: "pty-2" },
    "not text": { output: 42 },
    "more bytes than asked": { output: "x".repeat(600), outputBytes: 600 },
    "byte count mismatch": { outputBytes: 3 },
    "flags missing": { truncated: undefined },
    "exit code not an integer": { exitCode: "0" },
    "revision not a count": { outputRevision: -1 }
  };
  for (const [label, override] of Object.entries(cases)) {
    const fixture = ioFixture();
    await run(fixture, "text-editor.terminal.set-open", { open: true });
    fixture.io.override = override;
    await assert.rejects(run(fixture, "text-editor.terminal.read-output", { sessionId: "pty-1", maxBytes: 256 }), code("BACKEND_RESPONSE_INVALID"), label);
  }
});

test("Mode.set to rich is refused typed for Markdown the rich editor would lose content from, and nothing changes", async () => {
  const blocked = `<p>${SECRET}</p><table><tr><td>1</td></tr></table>`;
  const fixture = build({ tabs: [{ id: "md", path: "/h/n.md", title: "n.md", content: blocked, originalContent: blocked, mode: "code", dirty: false },
    { id: "ok", path: "/h/ok.md", title: "ok.md", content: "<p>fine</p>", originalContent: "<p>fine</p>", mode: "code", dirty: false }] });
  fixture.app.setEditorMode = mode => { const tab = fixture.domain.active; tab.mode = mode; fixture.app._mountEditor(tab); };
  fixture.app.noticeShown = 0;
  fixture.app._showRichNotice = () => { fixture.app.noticeShown += 1; };
  const thrown = await run(fixture, "text-editor.mode.set", { mode: "wysiwyg" }).then(() => null, error => error);
  assert.equal(thrown?.code, "RICH_WOULD_LOSE_CONTENT");
  assert.ok(/table/u.test(thrown.message) && !thrown.message.includes(SECRET), "names the kind, never the text");
  assert.equal(fixture.domain.active.mode, "code");
  assert.equal(fixture.app.noticeShown, 1, "the semantic path shows the same inline notice as the human path");
  assert.ok(fixture.app.cmEditor && !fixture.app.ttEditor, "still the source editor");
  assert.deepEqual(fixture.written, []);
  // a representable document is switched as before
  fixture.mount(fixture.app.documentTabs[1]);
  assert.equal((await run(fixture, "text-editor.mode.set", { mode: "wysiwyg" })).verification.passed, true);
});

// ---- word wrap as a contract setting --------------------------------------------------------------------------
function wrapFixture() {
  const fixture = build();
  const { app } = fixture;
  app.btnWrapToggle = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  app._wordWrap = true;
  const real = app.cmEditor;
  real.wrapping = true;
  real.wrapSource = () => app._wordWrap;
  real.sel = { from: 3, to: 7, anchor: 3, head: 7 };
  real.requestMeasure = ({ write }) => { fixture.measures += 1; write(); };
  fixture.mounts = 0; fixture.measures = 0;
  app._mountEditor = () => { fixture.mounts += 1; };
  fixture.real = real;
  return fixture;
}

test("Word wrap is an idempotent verified setting on the SAME editor: no remount, history, selection and text kept", async () => {
  const fixture = wrapFixture();
  const { app, real } = fixture;
  assert.equal(state(fixture).wordWrap, true);
  // an edit first, so there is history to keep
  await run(fixture, "text-editor.append-plain-text", { text: "EDIT" });
  const edited = real.text;
  assert.ok(real.undo.length > 0);
  const off = await run(fixture, "text-editor.view.word-wrap", { enabled: false });
  assert.equal(off.verification.passed, true);
  const evidence = off.verification.evidence;
  assert.deepEqual([evidence.wrapping, evidence.engine, evidence.changed, evidence.measured, evidence.viewPreserved], [false, "code", true, true, true]);
  assert.deepEqual([state(fixture).wordWrap, fixture.mounts, app.btnWrapToggle.attrs["data-active"], fixture.measures], [false, 0, "false", 1]);
  assert.equal(app.cmEditor, real, "the same view");
  assert.deepEqual([real.sel.anchor, real.sel.head, real.text], [3, 7, edited]);
  // idempotent: no change, no dispatch, no measure
  const dispatches = real.dispatches;
  const again = await run(fixture, "text-editor.view.word-wrap", { enabled: false });
  assert.deepEqual([again.verification.passed, again.verification.evidence.changed, real.dispatches, fixture.measures], [true, false, dispatches, 1]);
  const on = await run(fixture, "text-editor.view.word-wrap", { enabled: true });
  assert.deepEqual([on.verification.passed, on.verification.evidence.wrapping, fixture.mounts, state(fixture).wordWrap], [true, true, 0, true]);
  // undo and redo still work: the edit made before the wrap changes is undone and redone
  await run(fixture, "text-editor.edit.undo");
  assert.ok(!real.text.includes("EDIT"), "undo restores the text before the edit");
  await run(fixture, "text-editor.edit.redo");
  assert.equal(real.text, edited, "redo restores the edit");
  await assert.rejects(run(fixture, "text-editor.view.word-wrap", { enabled: "yes" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.view.word-wrap", {}), code("INVALID_COMMAND_INPUT"));
  assert.ok(!JSON.stringify(on).includes(edited), "no document text in the result");
});

test("A class that does not follow, an unmeasured layout or a changed buffer is not a verified change", async () => {
  const stuck = wrapFixture();
  stuck.real.wrapSource = () => stuck.app._wordWrap === false;   // the engine's class contradicts the flag
  await assert.rejects(run(stuck, "text-editor.view.word-wrap", { enabled: false }), code("VERIFICATION_FAILED"));
  const unmeasured = wrapFixture();
  unmeasured.real.requestMeasure = () => {};   // never measures
  const started = Date.now();
  await assert.rejects(run(unmeasured, "text-editor.view.word-wrap", { enabled: false }), code("VERIFICATION_FAILED"));
  assert.ok(Date.now() - started >= 1400, "the setter waited for the measure before giving up");
  const edits = wrapFixture();
  const dispatch = edits.real.dispatch.bind(edits.real);
  edits.real.dispatch = tr => { dispatch(tr); edits.real.set("altered while wrapping changed"); };
  await assert.rejects(run(edits, "text-editor.view.word-wrap", { enabled: false }), code("VERIFICATION_FAILED"));
});

test("A rich tab or a missing source editor refuses before changing the flag", async () => {
  const fixture = wrapFixture();
  fixture.app.cmEditor = null;
  fixture.domain.active.mode = "wysiwyg";
  await assert.rejects(run(fixture, "text-editor.view.word-wrap", { enabled: false }), code("CONTROL_NOT_ACTIONABLE"));
  assert.deepEqual([state(fixture).wordWrap, fixture.app.btnWrapToggle.attrs["data-active"]], [true, undefined], "the flag and the button are untouched");
});

test("The toolbar button runs the same command, with the opposite of the current value", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.ok(/this\.btnWrapToggle = this\.toolBtn\([^\n]*commandId: "text-editor\.view\.word-wrap"[^\n]*enabled: !this\._wordWrap/u.test(source));
  assert.ok(/toggleWordWrap\(\) \{\s*return this\.setWordWrap\(!this\._wordWrap\);/u.test(source));
});

// ---- queued human format work never lands on another document -------------------------------------------------------------
test("Format.toggle with a tabId lock is refused STALE_TARGET when another tab is active, and nothing is formatted", async () => {
  const rich = (id, content) => ({ id, path: `/h/${id}.md`, title: `${id}.md`, content, originalContent: content, mode: "wysiwyg", dirty: false });
  const fixture = build({ tabs: [rich("first", "one"), rich("second", "two")] });
  const engineOf = id => fixture.engines.get(id);
  fixture.mount(fixture.app.documentTabs[1]);   // "second" is the active tab
  const before = engineOf("second").marks;
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "bold", tabId: "first" }), code("STALE_TARGET"));
  assert.equal(engineOf("second").marks, before, "the active document was not touched");
  // the lock matching the active tab, and no lock at all, behave as before
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "h1", tabId: "second" })).verification.passed, true);
  assert.equal((await run(fixture, "text-editor.format.toggle", { format: "h2" })).verification.passed, true);
  await assert.rejects(run(fixture, "text-editor.format.toggle", { format: "bold", tabId: 5 }), code("INVALID_COMMAND_INPUT"));
});

test("A format action queued behind a tab selection keeps the tab it was enqueued for and never formats the other document", async () => {
  const rich = (id, content) => ({ id, path: `/h/${id}.md`, title: `${id}.md`, content, originalContent: content, mode: "wysiwyg", dirty: false });
  const fixture = build({ tabs: [rich("first", "one"), rich("second", "two")] });
  const { app } = fixture;
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const runCommand = (id, input) => OsTextEditorApp.prototype.runCommand.call(app, id, input);
  // the toolbar and the slash palette capture the tab when the action is enqueued
  const input = format => OsTextEditorApp.prototype._formatInput.call(app, format);
  assert.deepEqual(input("bold"), { format: "bold", tabId: "first", path: "/h/first.md" });
  const queuedFormat = input("h2");
  const selectOther = runCommand("text-editor.tab.select", { tabId: "second" });
  const formatFirst = runCommand("text-editor.format.toggle", queuedFormat);
  await flush();
  await Promise.all([selectOther, formatFirst]);
  assert.equal(app.activeTabId, "second", "the queued selection ran");
  assert.equal(fixture.engines.get("second").marks, 0, "the other document was never formatted");
  assert.equal(fixture.engines.get("first").marks, 0, "and the refused action was not retargeted anywhere else");
  assert.equal(formatFirst instanceof Promise, true);
  assert.equal(await formatFirst, null, "the refused queued action reports failure to the caller");
});

test("every job has a host check and a live check, and the live scripts know it", async () => {
  const { readFile } = await import("node:fs/promises");
  const { JOBS } = await import("../../../../../scripts/test/text-editor-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  const shared = plan.qualification.checks.find(check => check.id === "shared-tabs").jobs;
  assert.deepEqual([...JOBS, ...shared.filter(job => !JOBS.includes(job))].sort(), jobs);
  const script = await readFile(new URL("./live/everyday.live.mjs", import.meta.url), "utf8");
  for (const job of plan.qualification.checks.find(check => check.id === "everyday").jobs) {
    for (const way of ["person", "assistant", "failure"]) assert.ok(script.includes(`{ job: "${job}", way: "${way}" }`), `${job}: ${way}`);
    assert.ok(script.includes(`"${job}"`) && script.includes('job: [...EVERYDAY_JOBS], way: "reopen"'), `${job}: reopen`);
  }
});

test("a yes belongs to the document it was given for: closing, replacing and reloading after a change do nothing", async () => {
  const fixture = build({ files: { "/home/u/exists.txt": "old content" } });
  await untitledWithText(fixture, "first text");
  const id = String(fixture.app.activeTabId), looked = documentOf(fixture);
  assert.deepEqual([looked.tabId, documentOf(fixture).version], [id, looked.version], "looking at the state changes nothing");
  // without saying which document, nothing is lost
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "text-editor.tab.close", { tabId: id, discardChanges: true }), code("INVALID_COMMAND_INPUT"));
  // another tab came to the front while the question was open
  await run(fixture, "text-editor.document.new");
  const other = String(fixture.app.activeTabId);
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true, document: looked }), code("STALE_TARGET"));
  await assert.rejects(run(fixture, "text-editor.tab.close", { tabId: id, discardChanges: true, document: documentOf(fixture, other) }), code("STALE_TARGET"));
  // the same document is in front, with newer text
  await run(fixture, "text-editor.tab.select", { tabId: id });
  await run(fixture, "text-editor.append-plain-text", { text: " and more" });
  await assert.rejects(run(fixture, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true, document: looked }), code("STALE_TARGET"));
  await assert.rejects(run(fixture, "text-editor.tab.close", { tabId: id, discardChanges: true, document: looked }), code("STALE_TARGET"));
  assert.equal(fixture.files["/home/u/exists.txt"], "old content");
  assert.deepEqual(fixture.written, []);
  assert.ok(state(fixture).tabs.some(tab => tab.id === id && tab.dirty));
  assert.equal((await run(fixture, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true, document: documentOf(fixture) })).verification.passed, true);
  // the document has another file now: the old path is refused, the new one works
  await assert.rejects(run(fixture, "text-editor.append-plain-text", { text: "x", path: "/home/u/before.txt" }), code("STALE_TARGET"));
  assert.equal((await run(fixture, "text-editor.append-plain-text", { text: "x", path: "/home/u/exists.txt" })).verification.passed, true);
});

test("two windows: what one window's state says about a document is worth nothing in the other", async () => {
  const one = build({ files: { "/home/u/exists.txt": "old content" } }), two = build({ files: { "/home/u/exists.txt": "old content" } });
  await untitledWithText(one, "text of window one"); await untitledWithText(two, "text of window two");
  one.app.currentTab.id = "doc-one"; one.app.activeTabId = "doc-one"; one.app._renderingTabId = "doc-one";
  await assert.rejects(run(two, "text-editor.document.save-as", { filePath: "/home/u/exists.txt", replace: true, document: documentOf(one) }), code("STALE_TARGET"));
  assert.equal(two.files["/home/u/exists.txt"], "old content");
});

test("turning Auto Save on says which files it saves now", async () => {
  const fixture = build({ files: { "/home/u/a.txt": "a", "/home/u/b.txt": "b" } });
  fixture.app._updateMenu = () => {};
  await run(fixture, "text-editor.document.open", { path: "/home/u/a.txt" });
  await run(fixture, "text-editor.document.open", { path: "/home/u/b.txt" });
  await run(fixture, "text-editor.view.auto-save", { enabled: false });
  await run(fixture, "text-editor.append-plain-text", { text: "x", path: "/home/u/b.txt" });
  assert.deepEqual((await run(fixture, "text-editor.view.auto-save", { enabled: true })).result, { autoSave: true, savesNow: ["/home/u/b.txt"] });
  await run(fixture, "text-editor.view.auto-save", { enabled: false });
});
