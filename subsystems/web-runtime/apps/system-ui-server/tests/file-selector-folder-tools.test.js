// The open and save window: a new folder, a search in the shown folder, when each file was changed, and a folder that
// cannot be read says so instead of looking empty.
import test from "node:test";
import assert from "node:assert/strict";
import { FileSelectorDialog } from "../src/client/components/file-manager/FileSelectorDialog.js";

/** As much of a page element as the window uses. */
class Node {
  constructor(tag, className = "", html = "") { Object.assign(this, { tag, className, html, children: [], attributes: {}, dataset: {}, style: {}, listeners: {}, value: "" }); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  focus() { Node.focused = this; }
  select() {} scrollIntoView() {} closest() { return null; }
  set textContent(value) { this.html = String(value); this.children = []; }
  get text() { return this.html + this.children.map((child) => child.text ?? "").join("|"); }
  all(name) { return [...(this.className.split(" ").includes(name) ? [this] : []), ...this.children.flatMap((child) => child.all?.(name) ?? [])]; }
  querySelectorAll(selector) { return this.all(selector.slice(1)); }
  fire(name, event = {}) { const sent = { target: this, stopped: false, preventDefault() {}, stopPropagation() { this.stopped = true; }, ...event }; this.listeners[name]?.(sent); return sent; }
}
globalThis.document = { createElement: (tag) => new Node(tag) }; // so the window's own el() builds the page
const tick = () => new Promise((done) => setTimeout(done, 0));
const files = [{ path: "/home/u/Pictures", name: "Pictures", isDir: true, mtime: 1000 }, { path: "/home/u/old.txt", name: "old.txt", isDir: false, size: 1, mtime: 2000 }, { path: "/home/u/Report.txt", name: "Report.txt", isDir: false, size: 2, mtime: 90_000_000_000 }];

async function open({ mode = "save-file", rpc = {} } = {}) {
  const calls = [], dialog = Object.create(FileSelectorDialog.prototype);
  Object.assign(dialog, {
    mode, items: [], listed: null, searchText: "", newFolder: null, filters: [], filterGroups: [], multiSelect: false, selectedItem: null, selectedItems: new Map(), currentPath: "/home/u",
    _history: ["/home/u"], _historyIndex: 0, _sortBy: "name", _sortAsc: true, container: new Node("div"), log: { warn() {}, error() {} },
    t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]),
    button: (className, html, click) => { const node = new Node("button", className, html); node.click = click; return node; },
    rpc: async (method, input) => { calls.push([method, input]); if (rpc[method]) return rpc[method](input); return method.endsWith("listDirectory") ? { files } : {}; },
  });
  await dialog.updateBrowser(false);
  const names = () => dialog.container.all("ofm-browser-item").map((row) => row.all("ofm-item-name")[0].text);
  const button = (label) => dialog.container.all("ofm-dialog-btn").concat(dialog.container.all("ofm-dialog-nav-btn"), dialog.container.all("ofm-dialog-col-btn")).find((node) => node.text === label || node.title === label);
  return { dialog, calls, names, button };
}

test("a new folder is made in the shown folder and then opened", async () => {
  const { dialog, calls, button } = await open({ rpc: { "FileManagerRpc.createDirectory": ({ parentPath, name }) => ({ path: `${parentPath}/${name}` }) } });
  button("New Folder").click();
  dialog.newFolderInput.value = " Trip "; dialog.newFolderInput.fire("input");
  const row = dialog.container.all("ofm-dialog-new-folder")[0];
  assert.equal(row.fire("keydown", { key: "Enter", target: dialog.newFolderInput }).stopped, true, "Enter does not also choose a file");
  await tick();
  assert.deepEqual(calls.find(([method]) => method.endsWith("createDirectory"))[1], { parentPath: "/home/u", name: "Trip" });
  assert.equal(dialog.currentPath, "/home/u/Trip");
  assert.equal(dialog.newFolder, null);
});

test("a folder that cannot be made says why, and the name stays; Escape closes only that row", async () => {
  const { dialog, button } = await open({ rpc: { "FileManagerRpc.createDirectory": () => { throw Object.assign(new Error("raw text"), { code: "EEXIST" }); } } });
  button("New Folder").click();
  dialog.newFolderInput.value = "Pictures"; dialog.newFolderInput.fire("input");
  await dialog.createFolder();
  const row = dialog.container.all("ofm-dialog-new-folder")[0];
  assert.match(row.text, /The folder was not created: an item with this name already exists there\./u);
  assert.doesNotMatch(row.text, /raw text/u);
  assert.equal(dialog.newFolderInput.value, "Pictures");
  assert.equal(dialog.currentPath, "/home/u");
  assert.equal(row.fire("keydown", { key: "Escape" }).stopped, true, "the window stays");
  assert.equal(dialog.container.all("ofm-dialog-new-folder").length, 0);
});

test("a window that only opens files has no New Folder", async () => {
  assert.equal((await open({ mode: "open-file" })).button("New Folder"), undefined);
  assert.ok((await open({ mode: "open-folder" })).button("New Folder"));
});

test("the search shows the names that have the text, and the keyboard goes through those only", async () => {
  const { dialog, names } = await open(), field = dialog.container.all("ofm-dialog-search")[0];
  field.value = "REP"; field.fire("input");
  assert.deepEqual(names(), ["Report.txt"]);
  assert.equal("data-i18n-skip" in dialog.container.all("ofm-item-name")[0].attributes, true, "a file's name is never translated");
  dialog.selectIndex(0);
  assert.equal(dialog.selectedItem.path, "/home/u/Report.txt");
  field.value = "nothing"; field.fire("input");
  assert.match(dialog.container.text, /Nothing in this folder has that name/u);
  assert.equal(field.fire("keydown", { key: "Escape" }).stopped, true, "the first Escape clears the search");
  assert.equal(names().length, 3);
});

test("the date of each file is shown and sorts the list", async () => {
  const { dialog, names, button } = await open();
  assert.match(dialog.container.all("ofm-item-date").at(-1).text, /19\d\d/u);
  button("Date Modified").click();
  assert.deepEqual(names().slice(1), ["old.txt", "Report.txt"]);
  button("Date Modified").click();
  assert.deepEqual(names().slice(1), ["Report.txt", "old.txt"]);
});

test("a folder that cannot be read says so, and a slow answer for an earlier folder is not shown", async () => {
  const denied = await open({ rpc: { "FileManagerRpc.listDirectory": () => { throw Object.assign(new Error("raw"), { code: "EACCES" }); } } });
  assert.match(denied.dialog.container.text, /This folder could not be opened: you do not have permission\./u);
  assert.equal(denied.button("New Folder").disabled, true);

  let answer;
  const { dialog, names } = await open({ rpc: { "FileManagerRpc.listDirectory": ({ directoryPath }) => directoryPath === "/slow" ? new Promise((done) => { answer = done; }) : { files } } });
  dialog.currentPath = "/slow"; const slow = dialog.updateBrowser(false);
  dialog.currentPath = "/home/u"; await dialog.updateBrowser(false);
  answer({ files: [{ path: "/slow/x", name: "x", isDir: false }] }); await slow;
  assert.equal(names().length, 3);
});

test("a file that the search hides is no longer chosen; a name to save under stays", async () => {
  for (const mode of ["open-file", "save-file"]) {
    const { dialog } = await open({ mode }), field = dialog.container.all("ofm-dialog-search")[0];
    dialog.selectIndex(1);
    assert.equal(dialog.selectedItem.path, "/home/u/old.txt");
    field.value = "report"; field.fire("input");
    assert.equal(dialog.selectedItem, null);
    assert.equal(dialog.nameInput.value, mode === "save-file" ? "old.txt" : "");
  }
});

test("Save without a name, and Open without a file, say what is missing", async () => {
  for (const [mode, label, words] of [["save-file", "Save", "Enter a name for the file."], ["open-file", "Open", "Choose a file first."]]) {
    const { dialog, calls, button } = await open({ mode });
    dialog.nameInput.value = "  ";
    button(label).click();
    await tick();
    const said = dialog.container.all("ofm-dialog-selection-error")[0];
    assert.equal(said?.text, words, mode);
    assert.equal(calls.some(([method]) => method.endsWith("validatePickerSelection")), false, "nothing is chosen");
  }
});
