// Text Editor, the jobs that everyday.live.mjs leaves out: tabs, rich text, searching with options, word wrap, the
// terminal at the bottom, another encoding, replacing a file by Save As, and Reload or Compare after another program
// changed the file. Everything happens in one folder of its own; tabs that were open before stay as they are.
// Run: just test-apps-live --instance <n> --app org.appmage.TextEditor
import assert from "node:assert/strict";
import { chown, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.TextEditor", name: "Text Editor" });
const directories = await app.rpc("FileManagerRpc.getUserDirectories"), documents = directories.documents || directories.home;
const owner = await stat(documents), folder = await mkdtemp(path.join(documents, "appmage-live-editor-more-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name), text = (name) => readFile(at(name), "utf8");
const file = async (name, content) => { await writeFile(at(name), content); await chown(at(name), owner.uid, owner.gid); return at(name); };
const read = async (id) => { const now = await app.assistant("app.state.read", { id, input: {} }); return now.value ?? now; };
const state = () => read("text-editor.state"), buffer = async () => (await read("text-editor.buffer")).text;
const active = async () => { const now = await state(); return now.tabs.find((tab) => tab.id === now.activeTabId); };
const meant = async () => (await active()).document;
const is = (test, what) => app.until(async () => { const now = await state(); return test(now) && now; }, what);
const open = (where) => app.assistant("text-editor.document.open", { path: where });

const TEXT = ".cm-content", RICH = ".ProseMirror", TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const type = (selector, value, more) => ({ action: "type", selector, value, ...more });
const press = (key, more = {}, selector = TEXT) => ({ action: "key", selector, key, ...more });
const wait = (selector, to = "visible") => ({ action: "wait", selector, state: to, timeout: 15_000 });
const rest = (ms) => ({ action: "sleep", ms });
const titled = (start) => click(`.ote-tool-btn[title^="${start}"]`);
const FIND = ".ote-search-row:nth-child(1) .ote-search-input", option = (title) => click(`.ote-search-opt-btn[title="${title}"]`);
const found = (count) => is((now) => now.search.matchCount === count, `Not ${count} places are found`);
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const NAME = ".ofm-dialog-root .ofm-dialog-input-row .ofm-dialog-input", DONE = ".ofm-dialog-root .ofm-dialog-btn-primary";
const answer = (which) => app.overlay([click(`.oud-actions [data-action="${which}"]`)]);
const settle = async () => { for (const tab of (await state()).tabs) if (tab.path?.startsWith(folder) || !tab.path) await app.assistant("text-editor.tab.close", { tabId: tab.id, ...(tab.dirty ? { discardChanges: true, document: tab.document } : {}) }).catch(() => {}); };
/** Unsaved text here and another text in the file, on the same line. */
const clash = async (where, mine, theirs) => { await app.person([type(TEXT, mine, { append: true })]); await writeFile(where, theirs); await app.until(async () => (await active()).changedOnDisk, "The change of the file was not noticed"); };
const inDrawer = async (words) => { await app.person([click(".ote-workspace .xterm-screen")]); await app.hands.do([{ text: words }, { key: "Enter" }]); app.used.real += 1; };

let was = null;
app.whileOpen(async () => { if (was && app.target) { await settle(); await app.assistant("text-editor.view.auto-save", { enabled: was.autoSave }); await app.assistant("text-editor.view.word-wrap", { enabled: was.wordWrap }); await app.assistant("text-editor.terminal.set-open", { open: was.terminalOpen }); } });

try {
  await app.test("New tab, to and fro, another name, a second copy, close", { job: ["new-document", "shared-new-tab", "select-tab", "shared-select-tab", "rename-tab", "duplicate-tab", "close-tab", "read-state", "read-buffer", "append-literal-text"], way: "person" }, async () => {
    await app.openFromLauncher();
    was = await state();
    await app.assistant("text-editor.view.auto-save", { enabled: false });
    await open(await file("one.txt", "One"));
    const one = await active();
    await app.person([wait(TEXT), click(".oas-add-tab-button")]);
    const second = (await is((now) => now.activeTabId !== one.id, "No new tab came")).activeTabId;
    await app.person([wait(TEXT), type(TEXT, "Second text", { append: true })]);
    assert.equal(await buffer(), "Second text");
    await app.person([click(TAB(one.id), null, { at: [30, 12] })]);
    await is((now) => now.activeTabId === one.id, "The first tab is not in front");
    assert.equal(await buffer(), "One");
    await app.person([{ action: "contextmenu", selector: TAB(one.id) }]);
    await app.overlay([click(".os-context-menu .menu-item-left", "Duplicate Tab")]);
    const copy = (await is((now) => ![one.id, second].includes(now.activeTabId), "No copy came")).activeTabId;
    assert.equal(await buffer(), "One");
    await app.person([{ action: "doubleclick", selector: `${TAB(copy)} .oas-tab-title` }]);
    await app.overlay([type(".oud-input", "Renamed")]);
    await answer("confirm");
    await is((now) => now.tabs.find((tab) => tab.id === copy)?.title === "Renamed", "The tab has its old name");
    await settle();
  });
  await app.test("Rich text: bold and a heading, then the source again", { job: ["set-mode", "toggle-format", "redo"], way: "person" }, async () => {
    await open(await file("note.md", "plain words\n"));
    await app.person([click(".ote-mode-btn", "Rich Text"), wait(RICH), click(`${RICH} p`), press("a", { ctrl: true }, RICH), titled("Bold"), wait(`${RICH} strong`)]);
    await app.person([titled("Undo"), wait(`${RICH} strong`, "absent"), titled("Redo"), wait(`${RICH} strong`)]);
    await app.person([click(".ote-mode-btn", "Source Code"), wait(TEXT), press("s", { ctrl: true })]);
    await app.until(async () => (await text("note.md")).includes("**plain words**"), "The file has no bold words");
  });
  await app.test("Find, with the case, whole words, a pattern; next and back", { job: ["find-in-active-document", "toggle-find-panel", "set-search-options", "navigate-matches", "regex-find-replace"], way: "person" }, async () => {
    await open(await file("words.txt", "Cat cat catalog bat\n"));
    await app.person([wait(TEXT), press("f", { ctrl: true }), wait(FIND), type(FIND, "cat")]);
    await found(3);
    await app.person([option("Match Case")]);
    await found(2);
    await app.person([option("Match Whole Word")]);
    await found(1);
    await app.person([option("Match Case"), option("Match Whole Word")]);
    await found(3);
    const { search: { index } } = await state();
    await app.person([click('.ote-search-btn[title^="Next"]')]);
    await is((now) => now.search.index !== index, "It did not go to the next place");
    await app.person([click('.ote-search-btn[title^="Previous"]')]);
    await is((now) => now.search.index === index, "It did not go back");
    await app.person([option("Use Regular Expression"), type(FIND, "[cb]at\\\\b".replace("\\\\", "\\"))]);
    await found(3);
    await app.person([type(".ote-search-row:nth-child(2) .ote-search-input", "dog"), click(".ote-search-row:nth-child(2) .ote-search-actions button:nth-child(2)"), rest(300), option("Use Regular Expression"), click(".ote-search-close"), wait(".ote-search-panel", "hidden")]);
    assert.equal(await buffer(), "dog dog catalog dog\n");
  });
  await app.test("Break long lines, and back", { job: "set-word-wrap", way: "person" }, async () => {
    const { wordWrap } = await state();
    await app.person([titled("Toggle Word Wrap")]);
    await is((now) => now.wordWrap !== wordWrap, "Nothing changed");
    await app.person([titled("Toggle Word Wrap")]);
    await is((now) => now.wordWrap === wordWrap, "It did not go back");
  });
  await app.test("The terminal at the bottom: open, type, read, close", { job: ["toggle-terminal-drawer", "drawer-send-input", "drawer-read-output"], way: "person" }, async () => {
    if ((await state()).terminalOpen) await app.person([titled("Toggle Terminal")]);
    await app.person([titled("Toggle Terminal"), rest(2500)]);
    await is((now) => now.terminalOpen, "The terminal did not open");
    await inDrawer(`echo $((40 + 2)) > ${at("typed.txt")}`);
    await app.until(async () => (await text("typed.txt").catch(() => "")).trim() === "42", "What was typed did not run");
    await app.person([titled("Toggle Terminal")]);
    await is((now) => !now.terminalOpen, "The terminal is still open");
  });
  await app.test("Another encoding", { job: "set-encoding", way: "person" }, async () => {
    await writeFile(at("old.txt"), Buffer.from("caf\xe9\n", "latin1"));
    await chown(at("old.txt"), owner.uid, owner.gid);
    await open(at("old.txt"));
    assert.equal(await buffer(), "café\n");
    await app.person([click(".oas-menu-button")]);
    await app.overlay([click(".os-context-menu .menu-item-left", "Convert to UTF-8")]);
    await app.until(async () => (await text("old.txt")) === "café\n", "The file is not UTF-8");
  });
  await app.test("Save As over a file that is there: asked first, no, then yes", { job: "save-as-replace", way: "person" }, async () => {
    await file("taken.txt", "Keep me\n");
    await open(await file("new.txt", "New text\n"));
    const saveAs = async () => { await app.person([titled("Save As")]); await app.overlay([wait(NAME), rest(300), type(NAME, "taken.txt"), click(DONE)]); };
    await saveAs();
    await answer("cancel");
    assert.equal(await text("taken.txt"), "Keep me\n");
    await app.overlay([press("Escape", {}, ".ofm-dialog-root")]).catch(() => {});
    await saveAs();
    await answer("confirm").catch(() => answer("replace"));
    await app.until(async () => (await text("taken.txt")) === "New text\n", "The file was not replaced");
  });
  await app.test("Another program changed the file: Compare, then Reload", { job: ["disk-change-compare", "disk-change-reload"], way: "person" }, async () => {
    const shared = await file("shared.txt", "start");
    await open(shared);
    const { id } = await active();
    await clash(shared, " mine", "start theirs");
    await app.person([click('.live-doc-bar [data-action="compare"]')]);
    await is((now) => now.activeTabId !== id, "No second tab came");
    assert.equal(await buffer(), "start theirs");
    await app.person([click(TAB(id), null, { at: [30, 12] }), click('.live-doc-bar [data-action="reload"]')]);
    await app.until(async () => (await buffer()) === "start theirs", "The version of the file is not shown");
    assert.equal(await text("shared.txt"), "start theirs");
  });
  await app.test("The Assistant's change of an open text, seen and taken back by the person", { job: "replace-open-text", way: "person" }, async () => {
    const live = await file("live.txt", "Milk is cheap\n");
    await open(live);
    await app.assistant("text-editor.document.replace-text", { path: live, find: "cheap", replace: "dear" });
    assert.equal(await buffer(), "Milk is dear\n");
    await app.person([click(TEXT), press("z", { ctrl: true })]);
    await app.until(async () => (await buffer()) === "Milk is cheap\n", "Ctrl+Z did not take it back");
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["read-state", "read-buffer", "new-document", "rename-tab", "duplicate-tab", "shared-new-tab", "shared-select-tab", "append-literal-text", "toggle-find-panel", "set-search-options", "navigate-matches", "redo", "toggle-format", "set-word-wrap", "toggle-terminal-drawer", "set-encoding", "disk-change-reload", "disk-change-compare"], way: "failure" }, async () => {
    const plain = await file("plain.txt", "as it is\n");
    await open(plain);
    const seen = async () => { const now = await state(); return JSON.stringify([now.tabs.map((tab) => [tab.id, tab.title, tab.dirty]), now.activeTabId, now.wordWrap, now.terminalOpen, await buffer(), await text("plain.txt")]); }, before = await seen();
    for (const id of ["text-editor.state", "text-editor.buffer"]) await assert.rejects(app.assistant("app.state.read", { id, input: { more: 1 } }));
    for (const [command, input] of [["text-editor.document.new", { more: 1 }], ["text-editor.tab.rename", { tabId: "none", title: "x" }], ["text-editor.tab.duplicate", { tabId: "none" }], ["app.tab.select", { tabId: "none" }], ["text-editor.append-plain-text", { text: 4 }], ["text-editor.search.set-open", { open: "yes" }],
      ["text-editor.search.options", { loud: true }], ["text-editor.search.navigate", { direction: "sideways" }], ["text-editor.edit.redo", { more: 1 }], ["text-editor.format.toggle", { format: "bold" }], ["text-editor.view.word-wrap", { enabled: "yes" }], ["text-editor.terminal.set-open", { open: "yes" }],
      ["text-editor.document.set-encoding", { encoding: "morse" }], ["text-editor.disk-change.reload", { document: "none" }], ["text-editor.disk-change.compare", {}]]) await refused(command, input);
    assert.equal(await seen(), before);
  });

  await app.test("Closed and opened again, everything works", { job: ["read-state", "read-buffer", "new-document", "select-tab", "close-tab", "rename-tab", "set-mode", "duplicate-tab", "shared-new-tab", "shared-select-tab", "append-literal-text", "find-in-active-document", "toggle-find-panel", "set-search-options", "navigate-matches", "regex-find-replace", "redo", "toggle-format", "set-word-wrap", "toggle-terminal-drawer", "drawer-send-input", "drawer-read-output", "replace-open-text", "set-encoding", "save-as-replace", "disk-change-reload", "disk-change-compare"], way: "reopen" }, async () => {
    await settle();
    await app.close();
    await app.openFromLauncher();
    await open(await file("again.md", "Cat and cat\n"));
    const first = await active();
    await app.person([click(".ote-mode-btn", "Source Code")]);
    await app.person([wait(TEXT), type(TEXT, "more", { append: true })]);
    await app.until(async () => (await buffer()).includes("more"), "Typing does nothing");
    await app.person([titled("Undo"), rest(300), titled("Redo"), rest(300)]);
    assert.ok((await buffer()).includes("more"));
    await app.person([press("f", { ctrl: true }), wait(FIND), type(FIND, "cat")]);
    await found(2);
    await app.person([option("Match Case")]);
    await found(1);
    await app.person([option("Match Case"), option("Use Regular Expression"), type(FIND, "[Cc]at"), click('.ote-search-btn[title^="Next"]')]);
    await found(2);
    await app.person([option("Use Regular Expression"), click(".ote-search-close"), titled("Toggle Word Wrap"), titled("Toggle Word Wrap")]);
    await app.person([click(".ote-mode-btn", "Rich Text"), wait(RICH), click(`${RICH} p`), press("a", { ctrl: true }, RICH), titled("Bold"), rest(300), click(".ote-mode-btn", "Source Code"), wait(TEXT)]);
    assert.ok((await buffer()).includes("**"));
    await app.assistant("text-editor.document.replace-text", { path: at("again.md"), find: "and", replace: "or" });
    assert.ok((await buffer()).includes("or"));
    await app.person([titled("Toggle Terminal"), rest(2500)]);
    await inDrawer(`echo again > ${at("again.txt")}`);
    await app.until(async () => (await text("again.txt").catch(() => "")).trim() === "again", "What was typed did not run");
    await app.person([titled("Toggle Terminal"), click(".oas-add-tab-button")]);
    const second = (await is((now) => now.activeTabId !== first.id, "No new tab came")).activeTabId;
    await app.assistant("text-editor.document.save-as", { filePath: at("taken.txt"), replace: true, document: await meant() });
    await app.assistant("text-editor.document.set-encoding", { encoding: "utf-16le", path: at("taken.txt") });
    await app.until(async () => (await readFile(at("taken.txt"))).subarray(0, 2).equals(Buffer.from([0xff, 0xfe])), "The file has the old encoding");
    await app.person([{ action: "doubleclick", selector: `${TAB(second)} .oas-tab-title` }]);
    await app.overlay([type(".oud-input", "Second")]);
    await answer("confirm");
    await is((now) => now.tabs.find((tab) => tab.id === second)?.title === "Second", "The tab has its old name");
    await app.person([wait(TEXT), press("w", { ctrl: true })]);
    await is((now) => !now.tabs.some((tab) => tab.id === second), "The tab is still open");
    const shared = await file("shared2.txt", "start");
    await open(shared);
    const { id } = await active();
    await clash(shared, " mine", "start theirs");
    await app.person([click('.live-doc-bar [data-action="compare"]')]);
    await is((now) => now.activeTabId !== id, "No second tab came");
    await app.person([click(TAB(id), null, { at: [30, 12] }), click('.live-doc-bar [data-action="reload"]')]);
    await app.until(async () => (await buffer()) === "start theirs", "The version of the file is not shown");
  });
} finally { await app.finish(); }
