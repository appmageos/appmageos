// Spec: docs/usage.md "After a crash"; app-spec.md "Closing never loses work".
import test from "node:test";
import assert from "node:assert/strict";
import { editorComponent } from "./helpers/editor-component-fixture.js";
import { draftStore } from "../../system-ui-server/tests/helpers/draft-store.js";

const FILE = "/home/u/Documents/brief.txt";
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

/** The page's small storage: 5 MB for the whole app, as in WebKit. */
function pageStorage() {
  const map = new Map();
  return { map, getItem: (key) => map.get(key) ?? null, setItem(key, value) { if (value.length > 5_000_000) throw new Error("QuotaExceededError"); map.set(key, value); }, removeItem: (key) => map.delete(key) };
}

async function openWindow(store, storage, windowId, { files = {}, config = {}, file = null } = {}) {
  const app = editorComponent(), toasts = [];
  const formats = { [FILE]: { encoding: "windows-1252", bom: false } };
  Object.assign(app.config, { draftDatabase: store.window(windowId), draftDelayMs: 1 }, config);
  Object.assign(app, {
    t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => vars[key] ?? ""),
    setTabs() {}, setWindowTitle() {}, _scheduleAutoSave() {},
    appClient: { notifier: { toast: (text) => toasts.push(text) } },
    rpc: async (method, { filePath }) => { if (!(filePath in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return { size: files[filePath].length, content: files[filePath], modified: 1 }; },
    readTextDocument: async (filePath) => { if (!(filePath in files)) throw new Error("ENOENT"); return { text: files[filePath], format: formats[filePath] }; },
    _mountEditor(tab) { app._renderingTabId = tab.id; app.shown = tab.content; app.cmEditor = { state: { doc: { toString: () => app.shown } }, destroy() {} }; },
  });
  app._log = { debug() {}, info() {}, warn() {}, error() {} };
  const before = globalThis.localStorage;
  globalThis.localStorage = storage;
  if (file) {
    const unsaved = app._unsavedInSavedTabs?.() || [];
    await app.loadFile(file);
    await app._bringBackSavedTabs?.(unsaved);
  } else await app.restoreTabsState();
  await app._recoverDrafts();
  return {
    app, toasts, type(text) { app.shown = text; app._onCodeChanged(text); },
    remember() { app.persistTabsState(); }, end() { app._drafts?.stop(); globalThis.localStorage = before; },
  };
}

test("a text too large for the list of tabs is back after a crash, and the other tabs are remembered", async () => {
  const store = draftStore(), storage = pageStorage(), large = "0123456789".repeat(300_000);
  const one = await openWindow(store, storage, "w1", { files: { [FILE]: "x" } });
  one.type(large);
  await one.app.loadFile(FILE);
  await wait(); one.remember(); one.end(); store.crash("w1");
  assert.ok(storage.getItem("ote-tabs-state").length < 10_000, "large text is no part of the list");
  const two = await openWindow(store, storage, "w2", { files: { [FILE]: "x" } });
  try {
    const back = two.app.documentTabs.find((tab) => !tab.path);
    assert.deepEqual([back?.content === large, back?.dirty, two.app.documentTabs.length], [true, true, 2]);
    assert.match(two.toasts.join(), /unsaved work is back/u);
  } finally { two.end(); }
});

test("many unsaved tabs together never keep the list from being stored", async () => {
  const store = draftStore(), storage = pageStorage(), texts = Array.from({ length: 7 }, (_, i) => String(i).repeat(900_000));
  const one = await openWindow(store, storage, "w1");
  for (const text of texts) { one.app.newUntitledTab(); one.type(text); }
  await wait(); one.remember(); one.end(); store.crash("w1");
  assert.ok(storage.getItem("ote-tabs-state"));
  const two = await openWindow(store, storage, "w2");
  try { assert.deepEqual(two.app.documentTabs.map((tab) => tab.content).filter(Boolean).sort(), texts); } finally { two.end(); }
});

test("changes to a file are back with the file's encoding and the text they were made to", async () => {
  const store = draftStore(), storage = pageStorage(), files = { [FILE]: "old text" };
  const one = await openWindow(store, storage, "w1", { files });
  await one.app.loadFile(FILE);
  one.type("old text, changed");
  await wait(); one.remember(); one.end(); store.crash("w1");
  files[FILE] = "someone else's text";
  const two = await openWindow(store, storage, "w2", { files });
  try {
    const tab = two.app.documentTabs.find((entry) => entry.path === FILE);
    // originalContent is what the changed-on-disk question compares the file with.
    assert.deepEqual([tab.content, tab.originalContent, tab.dirty, tab.textFormat?.encoding], ["old text, changed", "old text", true, "windows-1252"]);
    assert.equal(two.app.documentTabs.filter((entry) => entry.path === FILE).length, 1);
  } finally { two.end(); }
});

test("typing without a pause is kept too; a full disk is said once", async () => {
  const store = draftStore(), one = await openWindow(store, pageStorage(), "w1", { config: { draftDelayMs: 60, draftLatestMs: 100 } });
  try {
    for (let i = 0; i < 20; i += 1) { one.type(`text ${i}`); await wait(15); }
    assert.ok(store.map.size, "stored while the person was still typing");
    store.database.fail = Object.assign(new Error("full"), { name: "QuotaExceededError" });
    for (let i = 0; i < 2; i += 1) { one.type(`more ${i}`); await wait(120); }
    assert.equal(one.toasts.length, 1);
    assert.match(one.toasts[0], /can't be kept safe/u);
  } finally { one.end(); }
});

const OTHER = "/home/u/Documents/other.txt";
/** The list 0.3.0 wrote: a changed file and a note without a file. */
const oldList = () => {
  const storage = pageStorage();
  storage.setItem("ote-tabs-state", JSON.stringify({ activeIndex: 0, tabs: [
    { path: FILE, title: "brief.txt", content: "text, changed", originalContent: "text", mode: "code", dirty: true },
    { path: null, title: "Untitled", content: "a note", originalContent: "", mode: "code", dirty: true },
  ] }));
  return storage;
};
const unsaved = ({ app }) => app.documentTabs.filter((tab) => tab.dirty).map((tab) => [tab.path, tab.content, tab.originalContent]);

test("unsaved text from before the update is back, whichever way the app is opened first", async () => {
  for (const file of [null, OTHER, FILE]) {
    const store = draftStore(), storage = oldList(), files = { [FILE]: "text", [OTHER]: "other" };
    const one = await openWindow(store, storage, "w1", { files, file });
    const expected = [[FILE, "text, changed", "text"], [null, "a note", ""]];
    try {
      assert.deepEqual(unsaved(one), expected, String(file));
      assert.equal(one.app.documentTabs.length, file === OTHER ? 3 : 2);
      if (file) assert.equal(one.app.currentTab.path, file);
      one.app.unsavedWorkChanged();
      await wait(); one.remember();
    } finally { one.end(); store.crash("w1"); }
    // From here on the drafts hold it: once more opened with a file, nothing is doubled or lost.
    const two = await openWindow(store, storage, "w2", { files, file: OTHER });
    try { assert.deepEqual(unsaved(two).sort(), expected.sort()); } finally { two.end(); }
  }
});

test("unsaved text from before the update survives its file: changed since, or gone", async () => {
  const changed = await openWindow(draftStore(), oldList(), "w1", { files: { [FILE]: "someone else's" } });
  try {
    assert.deepEqual(unsaved(changed)[0], [FILE, "text, changed", "text"]);
    assert.ok(changed.app.documentTabs[0].stamp?.sha256, "a save asks first");
  } finally { changed.end(); }
  const gone = await openWindow(draftStore(), oldList(), "w1");
  try { assert.deepEqual(unsaved(gone)[0], [null, "text, changed", "text"]); } finally { gone.end(); }
});

test("Don't Save gives up a text that was never saved: the next start doesn't show it, only what was typed after", async () => {
  const store = draftStore(), storage = pageStorage(), files = { [FILE]: "x" };
  const one = await openWindow(store, storage, "w1", { files });
  await one.app.loadFile(FILE);
  one.app.newUntitledTab();
  one.type("not wanted");
  await wait(); one.remember();
  const note = one.app.currentTab;
  await one.app.forgetUnsavedWork([{ id: note.id }]);
  one.remember(); one.end(); store.crash("w1");
  const two = await openWindow(store, storage, "w2", { files });
  assert.deepEqual([two.app.documentTabs.filter((tab) => tab.content === "not wanted").length, two.app.documentTabs.some((tab) => tab.path === FILE)], [0, true]);
  two.app.newUntitledTab();
  two.type("first");
  await wait();
  await two.app.forgetUnsavedWork([{ id: two.app.currentTab.id }]);
  two.type("the window stayed open and more was typed");
  await wait(); two.remember(); two.end(); store.crash("w2");
  const three = await openWindow(store, storage, "w3", { files });
  try { assert.ok(three.app.documentTabs.some((tab) => tab.content === "the window stayed open and more was typed")); } finally { three.end(); }
});

test("Don't Save, then Cancel at the next question: the window stays, and a crash loses nothing of it", async () => {
  for (const last of ["another text", "a running program"]) {
    const store = draftStore(), storage = pageStorage();
    const one = await openWindow(store, storage, "w1");
    one.type("still on screen");
    await wait(); one.remember();
    let asked = 0;
    one.app.askUnsaved = async () => {
      if (asked++) return "cancel";
      if (last === "another text") { one.app.newUntitledTab(); one.type("new"); }
      return "discard";
    };
    if (last === "a running program") {
      let looked = 0;
      Object.assign(one.app, { terminalPanels: () => [{}], runningPrograms: async () => (looked++ ? [{ sessionId: "1", program: "make" }] : []), askRunning: async () => "cancel" });
    }
    assert.equal(await one.app.unsavedGuard.confirmClose(), false, last);
    await wait(); one.end(); store.crash("w1");
    const two = await openWindow(store, storage, "w2");
    try { assert.equal(two.app.documentTabs.filter((tab) => tab.content === "still on screen" && tab.dirty).length, 1, last); } finally { two.end(); }
  }
});
