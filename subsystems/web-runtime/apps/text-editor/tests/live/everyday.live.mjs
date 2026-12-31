// Text Editor, the everyday jobs as a person does them: open, type and save, Save As, find and replace, undo,
// Auto Save, a file that another program changed meanwhile, print. Each job is also done the Assistant's way, has
// one failure case and is checked on the disk, not in the window. Everything happens in one folder of its own in
// Documents; tabs that were open before stay as they are. Nothing is printed: the print window is closed again.
// Run: just test-apps-live --instance <n> --app org.appmage.TextEditor
import assert from "node:assert/strict";
import { chown, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const EVERYDAY_JOBS = Object.freeze(["open-document", "save-path-bound-tab", "save-as-new-file", "replace-matches", "undo", "set-auto-save", "disk-change-keep", "print-document"]);

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.TextEditor", name: "Text Editor" });
const uid = Number(app.uid);
const directories = await app.rpc("FileManagerRpc.getUserDirectories");
const documents = directories.documents || directories.home;
const gid = (await stat(documents)).gid;
const folder = await mkdtemp(path.join(documents, "appmage-live-editor-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name);
const file = async (name, text) => { await writeFile(at(name), text); await chown(at(name), uid, gid); return at(name); };
const holds = (where, text, what) => app.until(async () => (await readFile(where, "utf8")) === text, what, 10_000);

const state = async () => { const read = await app.assistant("app.state.read", { id: "text-editor.state" }); return read.value ?? read; };
const active = async () => { const now = await state(); return now.tabs.find((tab) => tab.id === now.activeTabId); };
const open = (where) => app.assistant("text-editor.document.open", { path: where });
const TEXT = ".cm-content";
const key = (name, more = {}) => ({ action: "key", selector: TEXT, key: name, ...more });
/** Typing at the end of the text. */
const typing = (text) => ({ action: "type", selector: TEXT, append: true, value: text });
const NAME = ".ofm-dialog-root .ofm-dialog-input-row .ofm-dialog-input"; // the search field above has the same class
const DONE = ".ofm-dialog-root .ofm-dialog-btn-primary";
const pick = (name) => app.overlay([{ action: "doubleclick", selector: ".ofm-dialog-root .ofm-item-name", words: name }]);
const saveAs = async (name) => {
  await app.person([{ action: "click", selector: 'button[title^="Save As"]' }]);
  await app.overlay([{ action: "wait", selector: NAME, state: "visible" }]);
  const inside = await active();
  if (!inside.path) await pick(path.basename(folder)); // with a file open the window already shows its folder
  await app.overlay([{ action: "sleep", ms: 300 }, { action: "type", selector: NAME, value: name }, { action: "click", selector: DONE }]);
};
const others = async (known) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => !known.has(item.id));
const printed = async (ask) => {
  const known = new Set((await app.rpc("DesktopWindowRpc.listWindows")).map((item) => item.id));
  await ask();
  const [window] = await app.until(async () => { const found = await others(known); return found.length ? found : null; }, "No print window came", 15_000);
  await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
  await app.until(async () => !(await others(known)).length, "The print window did not close");
};
/** Unsaved text here and another text in the file, on the same line. */
const clash = async (where, mine, theirs) => {
  await app.assistant("text-editor.view.auto-save", { enabled: false });
  await app.person([typing(mine)]);
  await writeFile(where, theirs);
  await app.until(async () => (await active()).changedOnDisk, "The change of the file was not noticed");
};

let before = null; // the person's own setting
try {
  const letter = await file("letter.txt", "Dear Anna,");
  await file("taken.txt", "Keep me\n");

  await app.test("Open a file with Ctrl+O", { job: "open-document", way: "person" }, async () => {
    await app.openFromLauncher();
    before = await state();
    await app.assistant("text-editor.view.auto-save", { enabled: false });
    // An empty document is on top, so the file window starts in Documents.
    await app.assistant("text-editor.document.new");
    await app.person([{ action: "wait", selector: TEXT, state: "visible" }, key("o", { ctrl: true })]);
    await pick(path.basename(folder));
    await pick("letter.txt");
    await app.until(async () => (await active())?.path === letter, "The file is not open");
    assert.equal((await app.assistant("app.state.read", { id: "text-editor.buffer", input: {} }).then((read) => read.value ?? read)).text, "Dear Anna,");
  });
  await app.test("The Assistant opens a file", { job: "open-document", way: "assistant" }, async () => {
    await open(await file("second.txt", "Second"));
    assert.equal((await active()).path, at("second.txt"));
  });
  await app.test("A file that is gone is not opened", { job: "open-document", way: "failure" }, async () => {
    const tabs = (await state()).tabs.length;
    await assert.rejects(open(at("gone.txt")), /TARGET_NOT_FOUND|does not exist/u);
    assert.equal((await state()).tabs.length, tabs);
  });

  await app.test("Type and save with Ctrl+S", { job: "save-path-bound-tab", way: "person" }, async () => {
    await open(letter);
    await app.person([typing(" hello"), { action: "sleep", ms: 200 }, key("s", { ctrl: true })]);
    await holds(letter, "Dear Anna, hello", "The typed text is not in the file");
    await app.until(async () => (await active()).dirty === false, "The tab still counts as unsaved");
  });
  await app.test("The Assistant writes and saves the same way", { job: "save-path-bound-tab", way: "assistant" }, async () => {
    await app.assistant("text-editor.append-plain-text", { path: letter, text: " again" });
    await app.assistant("document.save", { filePath: letter });
    assert.equal(await readFile(letter, "utf8"), "Dear Anna, hello again");
    assert.equal((await stat(letter)).uid, uid, "it still belongs to the person");
  });
  await app.test("A file that may not be written stays as it is, and the text stays open", { job: "save-path-bound-tab", way: "failure" }, async () => {
    await mkdir(at("locked"));
    await writeFile(at("locked/notes.txt"), "Locked\n"); // both belong to the administrator
    await open(at("locked/notes.txt"));
    await app.person([typing("mine")]);
    await assert.rejects(app.assistant("document.save", { filePath: at("locked/notes.txt") }));
    assert.equal(await readFile(at("locked/notes.txt"), "utf8"), "Locked\n");
    const tab = await active();
    assert.equal(tab.dirty, true);
    await app.assistant("text-editor.tab.close", { tabId: tab.id, discardChanges: true, document: tab.document });
  });

  await app.test("Save As under a new name", { job: "save-as-new-file", way: "person" }, async () => {
    await app.assistant("text-editor.document.new");
    await app.person([{ action: "wait", selector: TEXT, state: "visible" }, typing("Shopping list")]);
    await saveAs("shopping.txt");
    await app.until(() => stat(at("shopping.txt")).then(() => true, () => false), "The new file is not on the disk");
    await holds(at("shopping.txt"), "Shopping list", "The new file has another text");
    assert.equal((await active()).path, at("shopping.txt"));
  });
  await app.test("Save As by the Assistant gives the same", { job: "save-as-new-file", way: "assistant" }, async () => {
    await app.assistant("text-editor.document.save-as", { filePath: at("shopping 2.txt") });
    assert.equal(await readFile(at("shopping 2.txt"), "utf8"), await readFile(at("shopping.txt"), "utf8"));
  });
  await app.test("Save As over a file asks, and Cancel keeps it", { job: "save-as-new-file", way: "failure" }, async () => {
    await saveAs("taken.txt");
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.equal(await readFile(at("taken.txt"), "utf8"), "Keep me\n");
    assert.equal((await active()).path, at("shopping 2.txt"));
  });

  await app.test("Find and replace all", { job: "replace-matches", way: "person" }, async () => {
    const fruit = await file("fruit.txt", "apple pear apple\n");
    await open(fruit);
    await app.person([
      key("h", { ctrl: true }), { action: "wait", selector: ".ote-search-panel", state: "visible" },
      { action: "type", selector: ".ote-search-row:nth-child(1) .ote-search-input", value: "apple" }, { action: "sleep", ms: 300 },
      { action: "type", selector: ".ote-search-row:nth-child(2) .ote-search-input", value: "plum" },
      { action: "click", selector: ".ote-search-row:nth-child(2) .ote-search-actions button:nth-child(2)" },
      { action: "sleep", ms: 300 }, key("s", { ctrl: true }),
    ]);
    await holds(fruit, "plum pear plum\n", "The words were not replaced in the file");
  });
  await app.test("Replace by the Assistant", { job: "replace-matches", way: "assistant" }, async () => {
    await app.assistant("text-editor.find", { query: "plum" });
    await app.assistant("text-editor.search.replace", { path: at("fruit.txt"), replacement: "apple", scope: "all" });
    await app.assistant("document.save", { filePath: at("fruit.txt") });
    assert.equal(await readFile(at("fruit.txt"), "utf8"), "apple pear apple\n");
  });
  await app.test("Replacing a word that is not there changes nothing", { job: "replace-matches", way: "failure" }, async () => {
    await app.assistant("text-editor.find", { query: "melon" });
    await assert.rejects(app.assistant("text-editor.search.replace", { path: at("fruit.txt"), replacement: "x", scope: "all" }));
    assert.equal((await active()).dirty, false);
    assert.equal(await readFile(at("fruit.txt"), "utf8"), "apple pear apple\n");
    await app.assistant("text-editor.search.set-open", { open: false });
  });

  await app.test("Undo what was typed", { job: "undo", way: "person" }, async () => {
    await open(letter);
    await app.person([typing(" WRONG"), { action: "sleep", ms: 200 }, { action: "click", selector: 'button[title^="Undo"]' }, { action: "sleep", ms: 200 }, key("s", { ctrl: true }), { action: "sleep", ms: 1000 }]);
    assert.equal(await readFile(letter, "utf8"), "Dear Anna, hello again");
    assert.equal((await active()).dirty, false, "nothing is left to save");
  });
  await app.test("Undo by the Assistant", { job: "undo", way: "assistant" }, async () => {
    await app.assistant("text-editor.append-plain-text", { path: letter, text: " WRONG" });
    await app.assistant("text-editor.edit.undo", { path: letter });
    await app.assistant("document.save", { filePath: letter });
    assert.equal(await readFile(letter, "utf8"), "Dear Anna, hello again");
  });
  await app.test("Undo with nothing to undo says so", { job: "undo", way: "failure" }, async () => {
    await open(await file("fresh.txt", "Fresh"));
    await assert.rejects(app.assistant("text-editor.edit.undo", { path: at("fresh.txt") }));
    assert.equal(await readFile(at("fresh.txt"), "utf8"), "Fresh");
  });

  await app.test("With Auto Save off nothing is written by itself", { job: "set-auto-save", way: "failure" }, async () => {
    await open(letter);
    await app.person([typing("!"), { action: "sleep", ms: 3000 }]);
    assert.equal(await readFile(letter, "utf8"), "Dear Anna, hello again");
  });
  await app.test("Auto Save on by the Assistant writes the waiting text", { job: "set-auto-save", way: "assistant" }, async () => {
    await app.assistant("text-editor.view.auto-save", { enabled: true });
    await holds(letter, "Dear Anna, hello again!", "The waiting text was not saved");
  });
  await app.test("Auto Save writes what a person types", { job: "set-auto-save", way: "person" }, async () => {
    await app.person([typing("?")]);
    await holds(letter, "Dear Anna, hello again!?", "The typed text was not saved by itself");
  });

  await app.test("A file changed by another program: Keep Mine", { job: "disk-change-keep", way: "person" }, async () => {
    const shared = await file("shared.txt", "start");
    await open(shared);
    await clash(shared, " mine", "start theirs");
    await app.person([{ action: "wait", selector: '.live-doc-bar [data-action="keep"]', state: "visible" }, { action: "click", selector: '.live-doc-bar [data-action="keep"]' }, { action: "sleep", ms: 500 }]);
    assert.equal(await readFile(shared, "utf8"), "start theirs", "choosing alone writes nothing");
    await app.person([key("s", { ctrl: true })]);
    await holds(shared, "start mine", "My version was not saved");
  });
  await app.test("Keep Mine by the Assistant gives the same", { job: "disk-change-keep", way: "assistant" }, async () => {
    const shared = await file("shared 2.txt", "start");
    await open(shared);
    await clash(shared, " mine", "start theirs");
    const waiting = await active();
    await app.assistant("text-editor.disk-change.keep", { path: waiting.path, diskVersion: waiting.diskVersion });
    await app.assistant("document.save", { filePath: shared });
    assert.equal(await readFile(shared, "utf8"), "start mine");
  });
  await app.test("Without a change on the disk there is nothing to choose", { job: "disk-change-keep", way: "failure" }, async () => {
    await assert.rejects(app.assistant("text-editor.disk-change.keep", { path: (await active()).path, diskVersion: 1 }));
    assert.equal(await readFile(at("shared 2.txt"), "utf8"), "start mine");
  });

  await app.test("Ctrl+P opens the print window", { job: "print-document", way: "person" }, async () => {
    await open(letter);
    await printed(() => app.person([key("p", { ctrl: true })]));
  });
  await app.test("The Assistant opens the print window", { job: "print-document", way: "assistant" }, async () => {
    await printed(() => app.assistant("text-editor.document.print"));
  });
  await app.test("An empty document opens no print window", { job: "print-document", way: "failure" }, async () => {
    const known = new Set((await app.rpc("DesktopWindowRpc.listWindows")).map((item) => item.id));
    const { tabId } = await app.assistant("text-editor.document.new");
    await assert.rejects(app.assistant("text-editor.document.print"), /empty/iu);
    assert.equal((await others(known)).length, 0);
    await app.assistant("text-editor.tab.close", { tabId });
  });

  await app.test("After closing and opening again all of it is still so", { job: [...EVERYDAY_JOBS], way: "reopen" }, async () => {
    await app.assistant("text-editor.view.auto-save", { enabled: true });
    await open(letter);
    await app.close();
    await app.openFromLauncher();
    const now = await app.until(async () => { const read = await state(); return read.ready ? read : null; }, "The editor did not get ready");
    assert.equal(now.autoSave, true, "Auto Save is still on");
    for (const name of ["letter.txt", "shopping 2.txt", "fruit.txt", "shared.txt"]) assert.ok(now.tabs.some((tab) => tab.path === at(name)), `${name} is open again`);
    assert.equal((await active()).path, letter, "the same document is on top");
    assert.equal(await readFile(at("shared.txt"), "utf8"), "start mine");
    assert.equal(await readFile(at("fruit.txt"), "utf8"), "apple pear apple\n");
    await app.person([{ action: "wait", selector: TEXT, state: "visible" }, typing(" Bye")]);
    await holds(letter, "Dear Anna, hello again!? Bye", "Typing after opening again is not saved");
    await app.person([{ action: "click", selector: 'button[title^="Undo"]' }]);
    await holds(letter, "Dear Anna, hello again!?", "Undo after opening again is not saved");
    await printed(() => app.assistant("text-editor.document.print"));
  });
} finally {
  if (app.target && before) {
    // The person's own tabs and setting are as they were.
    for (const tab of (await state().catch(() => ({ tabs: [] }))).tabs) {
      if (tab.path?.startsWith(`${folder}/`) || (!tab.path && !before.tabs.some((own) => own.id === tab.id))) await app.assistant("text-editor.tab.close", { tabId: tab.id, discardChanges: true, document: tab.document }).catch(() => {});
    }
    await app.assistant("text-editor.view.auto-save", { enabled: before.autoSave }).catch(() => {});
  }
  await app.finish();
}
