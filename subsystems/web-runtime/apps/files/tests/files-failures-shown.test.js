// FILES-12, FILES-13: what did not work is told to the person in a sentence; one refused action never covers the window.
import test from "node:test";
import assert from "node:assert/strict";
import { FilesModel } from "../src/client/FilesModel.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import { FilePropertiesPanel } from "../src/client/components/FilePropertiesPanel.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

const fill = (key, values) => String(key).replace(/\{(\w+)\}/gu, (m, k) => (values && k in values ? String(values[k]) : m));
const refused = (code) => Object.assign(new Error("raw /proc/self/fd/9 text"), { code });
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
function browserWith({ rpc = async () => ({}), app = {}, confirm = true } = {}) {
  const shown = [];
  const browser = Object.create(FileBrowser.prototype);
  Object.defineProperty(browser, "log", { value: { error() {}, warn() {} } });
  Object.assign(browser, { t: fill, rpc, selectedIds: new Set(), destructiveDialog: async () => confirm, confirmDialog: async () => confirm,
    alertDialog: async (message, options) => { shown.push([options.title, message]); }, app: { currentPath: "/home/a", refreshWorkspace() {}, ...app } });
  return { browser, shown };
}

test("a file that does not open, a Trash that is not emptied: both say so, without raw text", async () => {
  const { browser, shown } = browserWith({ rpc: async () => { throw refused("EACCES"); } });
  browser.handleItemDoubleClick({ name: "a.pdf", path: "/home/a/a.pdf", isDir: false });
  await settle();
  await browser.emptyTrash();
  assert.deepEqual(shown, [
    ["a.pdf could not be opened", "The reason: you do not have permission."],
    ["The Trash could not be emptied", "The reason: you do not have permission."],
  ]);
});

test("a menu action that is refused shows a dialog and leaves no unhandled rejection", async () => {
  const { browser, shown } = browserWith();
  const unhandled = [];
  const note = (error) => unhandled.push(error);
  process.on("unhandledRejection", note);
  try {
    for (const action of [async () => { throw refused("EROFS"); }, () => { throw refused("EROFS"); }]) {
      browser.app = { ...browser.app, openPointerMenu: async (_event, model) => model[0]._fn() };
      await browser.openMenu({}, [{ action: "x", _fn: action }], "file");
      await settle();
    }
  } finally { process.off("unhandledRejection", note); }
  assert.deepEqual(shown, Array(2).fill(["The operation failed", "The reason: the disk is read-only."]));
  assert.deepEqual(unhandled, []);
});

test("Compress asks before it replaces an archive; Compress and Extract are followed to their end", async () => {
  const started = [];
  const app = { startFileTask: async (kind, input, title) => { started.push([kind, input.onConflict, title]); } };
  const rpc = async () => ({ files: [{ name: "a.zip" }] });
  const input = { paths: ["/home/a/a"], archiveName: "a.zip", format: "zip", targetDirectory: "/home/a" };
  await browserWith({ app, rpc, confirm: false }).browser.archiveTask("compress", input);
  assert.deepEqual(started, [], "not replaced without a yes");
  await browserWith({ app, rpc }).browser.archiveTask("compress", input);
  app.model = { extractConflicts: async () => [] };
  await browserWith({ app, rpc }).browser.archiveTask("extract", { archivePath: "/home/a/a.zip", targetDirectory: "/home/a" });
  assert.deepEqual(started, [["compress", "replace", "The archive could not be created"], ["extract", "refuse", "The archive could not be extracted"]]);
  const { browser, shown } = browserWith({ rpc, app: { model: { extractConflicts: async () => { throw new Error("The archive cannot be read"); } } } });
  await browser.archiveTask("extract", {});
  assert.deepEqual(shown, [["The archive could not be extracted", "The archive cannot be read"]]);
});

/** The real model over a folder and an archive, both given as [name, isDir]. */
function modelWith(folders) {
  const model = Object.create(FilesModel.prototype);
  model.rpc = async (_method, { directoryPath }) => ({ files: folders[directoryPath].map(([name, isDir = false]) => ({ name, isDir })) });
  model.homeDirectory = async () => "/home/a";
  return model;
}

test("Extract asks what to do with names that are there: keep both, replace, skip or cancel; a folder is not replaced", async () => {
  const started = [], asked = [];
  const model = modelWith({ "/home/a/Trip": [["a.txt"], ["b.txt"], ["sub", true]], "/home/a/Trip/x.zip": [["a.txt"], ["new.txt"]], "/home/a/Trip/y.zip": [["sub/deep.txt"], ["a.txt"]], "/home/a/Trip/z.zip": [["new.txt"]] });
  const { browser } = browserWith({ app: { model, startFileTask: async (_kind, input) => { started.push(input.onConflict); } } });
  let answer;
  browser.choiceDialog = async (message, { actions }) => { asked.push([message, actions.map(({ value }) => value)]); return answer; };
  for (const [archive, said] of [["x", "keep-both"], ["x", "replace"], ["x", "skip"], ["x", "cancel"], ["y", "skip"], ["z", null]]) { answer = said; await browser.archiveTask("extract", { archivePath: `/home/a/Trip/${archive}.zip`, targetDirectory: "/home/a/Trip" }); }
  assert.deepEqual(started, ["keep-both", "replace", "skip", "skip", "refuse"], "nothing starts after Cancel, and nothing is asked when no name is taken");
  assert.deepEqual(asked[0], ['"a.txt" is already in this folder. What do you want to do?', ["cancel", "skip", "replace", "keep-both"]]);
  assert.deepEqual([asked.length, asked[4]], [5, ['2 items are already in this folder: "sub", "a.txt". What do you want to do?', ["cancel", "skip", "keep-both"]]]);
});

test("several files compressed together get their folder's name, with a number when it is taken", async () => {
  const model = modelWith({ "/home/a/Trip": [["a.txt"], ["b.txt"], ["Trip.zip"], ["Trip (2).zip"]], "/home/a": [["a.txt"], ["b.txt"]] });
  const named = async (currentPath, ...selected) => {
    const { browser } = browserWith({ rpc: async () => ({ files: [] }), app: { model, currentPath } }), made = [];
    browser.selectedIds = new Set(selected); browser.app.startFileTask = async (_kind, input) => { made.push(input.archiveName); };
    await browser.compressSelected({ name: "a.txt" });
    return made[0];
  };
  assert.equal(await named("/home/a/Trip", "/home/a/Trip/a.txt", "/home/a/Trip/b.txt"), "Trip (3).zip");
  assert.equal(await named("/home/a", "/home/a/a.txt", "/home/a/b.txt"), "Compressed files.zip", "not the name of the home folder");
  assert.equal(await named("/home/a/Trip", "/home/a/Trip/a.txt"), "a.txt.zip");
});

function appWith(over) {
  const told = [];
  const app = Object.create(OsFileManagerApp.prototype);
  Object.defineProperty(app, "log", { value: { error() {}, warn() {} } });
  Object.assign(app, { browser: { reportNotOpened: async (path, error) => told.push([path, error.code]) }, ...over });
  return { app, told };
}

test("a folder that does not open is named with its reason; a navigation that was overtaken says nothing", async () => {
  let code = "TARGET_NOT_FOUND";
  const { app, told } = appWith({ rejectedNavigation: { code: "ENOENT" }, execute: async () => { throw refused(code); } });
  assert.equal(await app.navigateTo("/home/a/gone"), null);
  code = "STALE_TARGET";
  await app.navigateTo("/home/a/other");
  assert.deepEqual(told, [["/home/a/gone", "ENOENT"]]);
});

test("an unhandled rejection covers only a window that never got ready", () => {
  const handlers = {}, covered = [];
  const previous = globalThis.window;
  globalThis.window = { addEventListener: (name, run) => { handlers[name] = run; }, removeEventListener() {} };
  try {
    const { app } = appWith({ _started: true, showCrashScreen: message => covered.push(message) });
    app.setupCrashRecovery();
    handlers.unhandledrejection({ reason: new Error("one refused thing") });
    assert.deepEqual(covered, []);
    app._started = false;
    handlers.unhandledrejection({ reason: new Error("did not start") });
    assert.deepEqual(covered, ["did not start"]);
  } finally { globalThis.window = previous; }
});

test("a folder or file that is not created says why, and the row for its name goes away", async () => {
  const model = Object.create(FilesModel.prototype);
  Object.assign(model, { live: () => ({ currentPath: "/home/a" }), absolute: async value => value, requireWritableDirectory: async () => ({ files: [{ name: "Taken" }] }) });
  const answers = [
    [await model.createEntry({ kind: "folder", name: "Taken" }).catch(error => error), "Nothing was changed: an item with this name already exists there."],
    [await model.createEntry({ kind: "folder", name: "a/b" }).catch(error => error), "Nothing was changed: a name can't be empty, contain a slash or be longer than 255 characters."],
    [refused("ENOSPC"), "The reason: there is not enough free space."]
  ];
  for (const [error, sentence] of answers) for (const [create, title] of [["createNewFolder", "The folder could not be created"], ["createNewFile", "The file could not be created"]]) {
    const { browser, shown } = browserWith({ app: { execute: async () => { throw error; } } });
    const listeners = {}, removed = [];
    const element = () => ({ dataset: {}, style: {}, append() {}, appendChild() {}, addEventListener: (type, run) => { listeners[type] = run; }, focus() {}, select() {}, setSelectionRange() {}, remove() { removed.push(1); } });
    Object.assign(browser, { container: element(), el: element, _inlineCreationHost: () => ({ parentGrid: { insertBefore() {} }, release() {} }) });
    await browser[create]();
    listeners.keydown({ key: "Enter", stopPropagation() {}, preventDefault() {} });
    await settle();
    assert.deepEqual(shown, [[title, sentence]]);
    assert.ok(removed.length);
  }
});

test("permissions that are not changed: a sentence, no raw text", async () => {
  const shown = [], panel = Object.create(FilePropertiesPanel.prototype);
  Object.defineProperty(panel, "log", { value: { warn() {} } });
  Object.assign(panel, { t: fill, rpc: async () => { throw refused("EPERM"); }, app: { refreshWorkspace() {} }, alertDialog: async (message, options) => { shown.push([options.title, message]); } });
  await panel.applyPermissions("/home/a/x", "600");
  assert.deepEqual(shown, [["The permissions could not be changed", "The reason: you do not have permission."]]);
});
