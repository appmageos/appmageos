import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, symlink, lstat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js.transpiled.mjs";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { encodeDocument } from "@appmage/app-sdk";
import { createOfficeFixture } from "./office-fixture.mjs";

// Office never writes a file unless it holds the complete document in a format it can write, and says why when it does
// not. The editor is a stand-in; the app, the shared shell and the file service are the real ones.

const encode = text => new TextEncoder().encode(text);

async function setup(t, files = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-safety-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(home, name), content);
  const app = createOfficeFixture(t);
  const fileRpc = Object.create(FileManagerRpc.prototype);
  fileRpc.getServices = async () => ({ user: { home }, fileManager: { findArchiveSegment: async () => null } });
  const calls = [], dialogs = [], alerts = [], answers = [], fail = {};
  const element = () => ({ style: {}, dataset: {}, classList: { add() {}, toggle() {} }, children: [], append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); }, setAttribute() {}, addEventListener() {},
    replaceChildren(...items) { this.children = items; }, remove() {} });
  Object.assign(app, {
    t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key] ?? ""),
    rpc: async (method, params) => { calls.push(method); if (fail[method]) throw fail[method]; return fileRpc[method.split(".")[1]](params); },
    readDocumentFile: async (filePath, encoding) => readFile(filePath, encoding),
    el: (_tag, className, text) => Object.assign(element(), { className, textContent: text }),
    canvasHost: element(), setTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, _updateMenu() {}, renderInTabPicker() {},
    showDialog: async (_kind, message, options) => { dialogs.push({ message, actions: options.actions.map(action => action.value) }); return answers.shift() ?? "cancel"; },
    alertDialog: async message => { alerts.push(message); },
    changeBar: { shown: null, show(message, actions) { this.shown = { message, run: Object.fromEntries(actions.map(action => [action.id, action.run])) }; }, hide() { this.shown = null; } }
  });
  app.documentTabs = []; app.tabs = app.documentTabs;
  /** A tab with a file open in an editor, as after a normal load. */
  const openTab = async (name, text, { dirty = true, docType = "writer" } = {}) => {
    const filePath = name && path.join(home, name);
    const editor = { documentVersion: 1, text, destroyed: false, canSave: () => true, canExportDocx: () => true,
      save: async () => ({ package: { document: editor.text } }), exportBytes: async () => encode(editor.text), exportDocxBytes: async () => encode(editor.text), destroy() { this.destroyed = true; }, lossesIn: () => null };
    const tab = { id: `tab-${app.documentTabs.length + 1}`, path: filePath, title: name || "Untitled Document.docx", content: null, docType, mode: "office", dirty };
    app.documentTabs.push(tab); app.activeTabId = tab.id; app.tabAdapters.set(tab.id, editor);
    if (filePath) app._diskBaseline.set(filePath, await readFile(filePath, "base64").catch(() => undefined));
    return { tab, editor, filePath };
  };
  return { app, home, calls, dialogs, alerts, answers, fail, openTab };
}

test("Save in the unsaved question writes the whole document, never an empty file", async t => {
  const { app, answers, openTab } = await setup(t, { "notes.txt": "before", "other.txt": "x" });
  const { tab, editor, filePath } = await openTab("notes.txt", "before and after");
  const other = await openTab("other.txt", "x", { dirty: false });
  app.activeTabId = tab.id;
  answers.push("save");
  await app.closeTab(tab.id);
  assert.equal(await readFile(filePath, "utf8"), "before and after");
  assert.equal(app.documentTabs.includes(tab), false);
  assert.equal(editor.destroyed, true);
  assert.equal(other.editor.destroyed, false);
});

test("closing the window with Save writes the whole document of a tab in the background too", async t => {
  const { app, answers, openTab } = await setup(t, { "notes.txt": "before", "other.txt": "x" });
  const { filePath, tab } = await openTab("notes.txt", "the full text");
  await openTab("other.txt", "x", { dirty: false });
  answers.push("save");
  assert.equal(await app.handleAppRequestClose(), true);
  assert.equal(await readFile(filePath, "utf8"), "the full text");
  assert.equal(tab.dirty, false);
});

test("Cancel in the unsaved question keeps the editor with the person's work", async t => {
  const { app, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, editor, filePath } = await openTab("notes.txt", "unsaved work");
  assert.equal(await app.closeTab(tab.id), false);
  assert.equal(await app.handleAppRequestClose(), false);
  assert.equal(editor.destroyed, false);
  assert.equal(app.tabAdapters.get(tab.id), editor);
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(await readFile(filePath, "utf8"), "unsaved work");
});

test("only Don't Save gives work up: a failed save, and any answer that is not a button, keep the tab and the window", async t => {
  const { app, alerts, answers, fail, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, editor, filePath } = await openTab("notes.txt", "unsaved work");
  fail["FileManagerRpc.writeFileVerified"] = Object.assign(new Error("ENOSPC: no space left on device"), { code: "NO_SPACE" });
  answers.push("save", "save", null, "discard-all");
  assert.equal(await app.closeTab(tab.id), false);
  assert.equal(await app.handleAppRequestClose(), false);
  assert.equal(alerts.length, 2, "each failed save says why");
  assert.equal(await app.handleAppRequestClose(), false);
  assert.equal(await app.closeTab(tab.id), false);
  assert.equal(app.tabAdapters.get(tab.id), editor);
  assert.equal(editor.destroyed, false);
  assert.equal(tab.dirty, true);
  answers.push("discard");
  await app.closeTab(tab.id);
  assert.equal(app.documentTabs.includes(tab), false);
  assert.equal(editor.destroyed, true);
  assert.equal(await readFile(filePath, "utf8"), "before");
});

test("a cell still being typed in, and words typed during the save, are saved before the window closes", async t => {
  const { app, answers, openTab } = await setup(t, { "list.csv": "a", "notes.txt": "a" });
  const { tab, editor, filePath } = await openTab("list.csv", "a", { dirty: false, docType: "sheets" });
  let typing = "ab";
  editor.hasPending = () => Boolean(typing);
  editor.commitPending = () => { if (typing) { editor.text = typing; typing = ""; editor.documentVersion += 1; app.markTabDirty(tab, true); } };
  assert.deepEqual(app.unsavedWork().map(item => item.id), [tab.id]);
  assert.equal(await app.handleAppRequestClose(), false);
  typing = "abc";
  const write = app.documentFiles.write.bind(app.documentFiles);
  let once = true;
  app.documentFiles.write = async (...args) => { const digest = await write(...args); if (once) { once = false; editor.text = "abcd"; editor.documentVersion += 1; } return digest; };
  answers.push("save");
  assert.equal(await app.handleAppRequestClose(), true);
  assert.equal(await readFile(filePath, "utf8"), "abcd");
});

test("a failed save says why, keeps the old file and the unsaved mark", async t => {
  const cases = [["NO_SPACE", "ENOSPC: no space left on device, write", /disk is full/u], ["EACCES", "EACCES: permission denied, open", /not allowed/u], ["EROFS", "EROFS: read-only file system", /read-only/u], ["", "socket closed", /was not saved/u]];
  for (const [code, message, words] of cases) await t.test(code || "lost connection", async t => {
    const { app, alerts, fail, openTab } = await setup(t, { "notes.txt": "before" });
    const { tab, filePath } = await openTab("notes.txt", "after");
    fail["FileManagerRpc.writeFileVerified"] = fail["FileManagerRpc.writeFile"] = Object.assign(new Error(message), code ? { code } : {});
    assert.equal(await app.saveActiveFile(), false);
    assert.equal(alerts.length, 1, code);
    assert.match(alerts[0], words);
    assert.doesNotMatch(alerts[0], /ENOSPC|EACCES|EROFS|socket/u, "no raw error on screen");
    assert.equal(tab.dirty, true);
    assert.equal(await readFile(filePath, "utf8"), "before");
  });
});

test("a letter the file's old encoding cannot hold: the person decides about UTF-8, and the file is never changed without that", async t => {
  const { app, alerts, openTab } = await setup(t, { "alt.txt": Buffer.from([0xfc]) });
  const { tab, editor, filePath } = await openTab("alt.txt", "ü வ");
  editor.textFile = { encoding: "windows-1252", bom: false };
  editor.exportBytes = async () => encodeDocument(editor.text, editor.textFile);
  const asked = [];
  let answer = false;
  app.confirmDialog = async message => { asked.push(message); return answer; };
  assert.equal(await app.saveActiveFile(), false);
  assert.match(asked[0], /Windows-1252.*வ.*UTF-8/u);
  assert.deepEqual([...await readFile(filePath)], [0xfc]);
  assert.equal(tab.dirty, true);
  await assert.rejects(async () => app._saveForCommand(tab, filePath, {}), { code: "ENCODING_CANNOT_HOLD", message: /no place for these characters: வ/u });
  assert.equal(asked.length, 1, "the Assistant is told, the person is not asked");
  answer = true;
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(await readFile(filePath, "utf8"), "ü வ");
  assert.equal(alerts.length, 0);
  editor.text = "ü வ!"; editor.documentVersion += 1; app.markTabDirty(tab, true);
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(asked.length, 2, "UTF-8 stays chosen");
});

test("a file that changed on disk is not overwritten: the person chooses", async t => {
  const { app, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, filePath } = await openTab("notes.txt", "my version");
  await writeFile(filePath, "saved by another window");
  assert.equal(await app.saveActiveFile(), false);
  assert.equal(await readFile(filePath, "utf8"), "saved by another window");
  assert.match(app.changeBar.shown.message, /changed on disk/u);
  app.changeBar.shown.run.keep();
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(await readFile(filePath, "utf8"), "my version");
  assert.equal(await readFile(filePath.replace("notes.txt", "notes (other version).txt"), "utf8"), "saved by another window");
  assert.equal(tab.dirty, false);
});

test("a format Office cannot write is never written; Save offers a new file and goes on there", async t => {
  const { app, home, dialogs, answers, openTab } = await setup(t, { "budget.ods": "the ods bytes" });
  const { tab, filePath } = await openTab("budget.ods", "edited", { docType: "sheets" });
  tab.saveAsOnly = "format";
  assert.equal(await app.saveActiveFile(), false);
  assert.deepEqual(dialogs[0].actions, ["cancel", "save-as"]);
  assert.match(dialogs[0].message, /\.ods/u);
  answers.push("save-as");
  let offered;
  app.showFileSelectorDialog = async (_mode, extensions) => { offered = extensions; return path.join(home, "budget"); };
  assert.equal(await app.saveActiveFile(), true);
  assert.deepEqual(offered, [".xlsx"]);
  assert.equal(await readFile(filePath, "utf8"), "the ods bytes");
  assert.equal(await readFile(path.join(home, "budget.xlsx"), "utf8"), "edited");
  assert.equal(tab.path, path.join(home, "budget.xlsx"));
  assert.equal(tab.saveAsOnly, null);
});

test("Save As refuses a format it cannot write, and a failed one keeps the tab on its file", async t => {
  const { app, home, alerts, fail, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, filePath } = await openTab("notes.txt", "after");
  app.showFileSelectorDialog = async () => path.join(home, "notes.pdf");
  assert.equal(await app.saveActiveFileAs(), false);
  assert.match(alerts[0], /\.txt/u);
  app.showFileSelectorDialog = async () => path.join(home, "copy.txt");
  fail["FileManagerRpc.writeFileVerified"] = Object.assign(new Error("full"), { code: "NO_SPACE" });
  assert.equal(await app.saveActiveFileAs(), false);
  assert.equal(tab.path, filePath);
  assert.equal(tab.dirty, true);
  await assert.rejects(stat(path.join(home, "copy.txt")), { code: "ENOENT" });
});

test("something typed while the file is written stays marked as unsaved", async t => {
  const { app, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, editor, filePath } = await openTab("notes.txt", "first");
  const rpc = app.rpc;
  app.rpc = async (method, params) => { const result = await rpc(method, params); if (method.endsWith("writeFileVerified")) { editor.text = "second"; editor.documentVersion += 1; } return result; };
  assert.equal(await app.saveActiveFile(), false);
  assert.equal(tab.dirty, true);
  assert.equal(await readFile(filePath, "utf8"), "first");
  app.rpc = rpc;
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(await readFile(filePath, "utf8"), "second");
});

test("saving nothing new leaves the file untouched, and an emptied text file is saved as empty", async t => {
  const { app, calls, openTab } = await setup(t, { "notes.txt": "before" });
  const { tab, editor, filePath } = await openTab("notes.txt", "before", { dirty: false });
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(calls.some(name => /write/iu.test(name)), false);
  editor.text = ""; editor.documentVersion += 1; tab.dirty = true;
  assert.equal(await app.saveActiveFile(), true);
  assert.equal((await stat(filePath)).size, 0);
});

test("a file larger than one verified write goes up in pieces and keeps its permissions; a link stays a link", async t => {
  const { app, home, openTab } = await setup(t, { "real.txt": "before" });
  await chmod(path.join(home, "real.txt"), 0o640);
  await symlink(path.join(home, "real.txt"), path.join(home, "link.txt"));
  const { editor, filePath } = await openTab("link.txt", "small");
  assert.equal(await app.saveActiveFile(), true);
  assert.equal(await readFile(path.join(home, "real.txt"), "utf8"), "small");
  editor.text = "ab".repeat(5 * 1024 * 1024); editor.documentVersion += 1; app.currentTab.dirty = true;
  assert.equal(await app.saveActiveFile(), true);
  assert.equal((await lstat(filePath)).isSymbolicLink(), true);
  const real = await stat(path.join(home, "real.txt"));
  assert.deepEqual([real.size, real.mode & 0o777], [10 * 1024 * 1024, 0o640]);
});

test("a file Office cannot read shows why and has no editor, so nothing invented can be saved over it", async t => {
  const { app, home } = await setup(t, { "slides.pptx": "PK", "old.doc": "x", "letter.odt": "PK", "broken.docx": "PK not really", "broken.xlsx": "PK neither" });
  for (const name of ["slides.pptx", "old.doc", "letter.odt"]) {
    await app.loadFile(path.join(home, name));
    const tab = app.currentTab;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(tab.unopened, "DOCUMENT_UNSUPPORTED", name);
    assert.equal(app.tabAdapters.has(tab.id), false, name);
    tab.dirty = true;
    app.showFileSelectorDialog = async () => path.join(home, "invented.docx");
    assert.equal(await app.saveActiveFile(), false);
    assert.equal(await app.saveActiveFileAs(), false);
  }
  assert.equal(await readFile(path.join(home, "slides.pptx"), "utf8"), "PK");
  await assert.rejects(stat(path.join(home, "invented.docx")), { code: "ENOENT" });
});

test("a presentation is never changed: nothing offers to save it, and every way to try leaves the same bytes", async t => {
  const original = await readFile(new URL("./fixtures/foreign/slides.pptx", import.meta.url));
  const { app, home, alerts } = await setup(t, { "talk.pptx": original });
  const filePath = path.join(home, "talk.pptx");
  let menu;
  delete app._updateMenu;
  app.setMenuModel = model => { menu = model; };
  await app.loadFile(filePath);
  const tab = app.currentTab;
  await app.editorReady;
  assert.equal(tab.unopened, "DOCUMENT_UNSUPPORTED");
  assert.match(app.documentFiles.explainUnopened({ code: tab.unopened }, filePath), /can't show or edit presentations/u);
  for (const label of ["Save", "Save As…", "Export as PDF…", "Print…"]) assert.equal(menu.find(item => item.labelKey === label).disabled, true, label);
  assert.equal(await app.saveActiveFile(), false);
  assert.match(alerts.at(-1), /can't save this file/u);
  assert.equal(await app.saveActiveFileAs(), false);
  for (const command of ["saveDocument", "saveDocumentAs"]) await assert.rejects(async () => app[command](command === "saveDocument" ? {} : { path: path.join(home, "copy.pptx") }));
  assert.equal(await app.handleAppRequestClose(), true);
  await app.closeTab(tab.id);
  assert.deepEqual(await readFile(filePath), original);
  await assert.rejects(stat(path.join(home, "copy.pptx")), { code: "ENOENT" });
});

test("an untitled presentation kept from an earlier version comes back as the start page", async t => {
  const { app } = await setup(t);
  for (const docType of ["slides", undefined]) {
    const tab = { id: `old-${docType}`, path: null, title: "Untitled Presentation.pptx", docType, dirty: false };
    app.documentTabs.push(tab);
    await app._mountEditor(tab);
    assert.deepEqual([tab.docType, tab.title, app.tabAdapters.has(tab.id)], ["picker", "New Tab", false]);
  }
});

test("a file opened from the start page is shown in that tab", async t => {
  const { app, home } = await setup(t, { "slides.pptx": "PK" });
  const tab = app.newUntitledTab("picker");
  await app.loadFile(path.join(home, "slides.pptx"));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.documentTabs.length, 1);
  assert.equal(tab.path, path.join(home, "slides.pptx"));
  assert.equal(tab.unopened, "DOCUMENT_UNSUPPORTED", "the file was looked at, not left as the start page");
});

test("an emptied document says that it is empty, and nothing can be saved over it", async t => {
  const { app, home } = await setup(t, { "emptied.docx": "" });
  t.mock.method(WriterEngineAdapter.prototype, "mount", async () => {});
  await app.loadFile(path.join(home, "emptied.docx"));
  for (let wait = 0; wait < 100 && !app.currentTab.unopened; wait += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.currentTab.unopened, "DOCUMENT_EMPTY");
  assert.equal(await app.saveActiveFile(), false);
});

test("a start page that got a file meanwhile never becomes a new document tied to that file", async t => {
  const { app, home } = await setup(t, { "slides.pptx": "PK" });
  const id = app.newUntitledTab("picker").id;
  await app.loadFile(path.join(home, "slides.pptx"));
  const tab = app.documentTabs.find(item => item.id === id);
  app.transformPickerTabToDoc(tab, "writer");
  assert.deepEqual([tab.title, tab.docType], ["slides.pptx", "slides"]);
});

test("a file Office cannot show goes to the app that can; without one, LibreOffice in App Center is one step away", async t => {
  const { app, home } = await setup(t, { "talk.pptx": "PK", "letter.odt": "PK", "macro.docm": "PK\0", "broken.docx": "PK" });
  const get = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  const impress = { id: "org.libreoffice.LibreOffice.impress", name: "LibreOffice Impress" };
  const launches = [], files = app.rpc;
  let found = { apps: [], defaultAppId: null, suggestedApp: get };
  app.rpc = async (method, params) => {
    if (method === "DesktopAppRegistryRpc.getAssociationsForFile") return found;
    if (method === "DesktopAppRegistryRpc.launchApp") { launches.push(params); return { success: true }; }
    return files(method, params);
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20)), talk = path.join(home, "talk.pptx");
  await app.loadFile(talk);
  await settle();
  const tab = app.currentTab;
  assert.deepEqual(launches, [], "nothing opens or installs by itself");
  assert.deepEqual(app.officeState().activeTab.cannotShow, { code: "DOCUMENT_UNSUPPORTED", openIn: null, inAppCenter: { id: get.id, name: "LibreOffice", provider: "flatpak" } });
  assert.deepEqual((await app.openElsewhere({})).result, { opened: false, shownInAppCenter: { id: get.id, name: "LibreOffice", provider: "flatpak" }, path: talk });
  assert.deepEqual(launches.splice(0), [{ id: "org.appmage.AppCenter", tab: get.tab }]);
  found = { apps: [impress], defaultAppId: impress.id, suggestedApp: null };
  await app.loadFile(talk);   // opened again after the install
  await settle();
  assert.deepEqual(launches.splice(0), [{ id: impress.id, filePath: talk }]);
  assert.equal(app.documentTabs.includes(tab), false);
  const restored = { id: "restored", path: path.join(home, "letter.odt"), title: "letter.odt", docType: "writer", dirty: false };
  app.documentTabs.push(restored);
  app.activeTabId = restored.id;
  await app._mountEditor(restored);
  await settle();
  assert.deepEqual(launches, [], "a tab brought back at the start opens no other app by itself");
  assert.equal(restored.elsewhere.app.id, impress.id);
  await app.loadFile(path.join(home, "broken.docx"));
  await settle();
  assert.deepEqual([app.currentTab.elsewhere?.app.id, launches], [impress.id, []], "a damaged file of Office's own kind may open in another app, but never by itself");
});

test("Tabs brought back have a kind before anybody shows them, so Office's state can be read at once", async t => {
  const { app, home } = await setup(t, { "a.docx": "", "b.xlsx": "" });
  const title = app._newTitle.bind(app);
  app._newTitle = type => type === "writer" ? "Documento sin título.docx" : title(type);
  const saved = [{ title: "New Tab" }, { title: "Documento sin título.docx" }, { path: path.join(home, "a.docx"), title: "a.docx" }, { path: path.join(home, "b.xlsx"), title: "b.xlsx" }, { title: "New Tab" }];
  const before = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => JSON.stringify({ activeIndex: 4, tabs: saved }), setItem() {}, removeItem() {} };
  t.after(() => { globalThis.localStorage = before; });
  app.config = { ...app.config, localStorageKey: "office-tabs" };
  app._renderTabStrip = () => {}; app.mountEditor = async () => {};
  app._savedTab = async tab => ({ id: crypto.randomUUID(), path: null, dirty: false, ...tab });
  await app.restoreTabsState();
  const { tabs, activeTab } = app.officeState();
  assert.deepEqual(tabs.map(tab => tab.type), ["picker", "writer", "writer", "sheets", "picker"]);
  assert.equal(activeTab.type, "picker");
});

test("Saving a new document offers its name; one with a file keeps the file's own", async t => {
  const { app, openTab } = await setup(t, { "letter.docx": "old" }), offered = [];
  app.showFileSelectorDialog = async (_mode, _endings, options) => { offered.push(options); return null; };
  await openTab(null, "new");
  await app.saveActiveFileAs();
  await openTab("letter.docx", "text");
  await app.saveActiveFileAs();   // the shared shell offers the name of the file that is shown
  assert.deepEqual(offered, [{ suggestedName: "Untitled Document.docx" }, {}]);
});
