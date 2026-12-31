// The tree view opens folders in place, and the Trash is named, with its actions on the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import { FileSidebar } from "../src/client/components/FileSidebar.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { outermost } from "../src/client/FolderTree.js";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
class Node {
  constructor(tag, className = "", text = "") { Object.assign(this, { tag, className, textContent: text, children: [], attributes: {}, dataset: {}, style: {}, listeners: {} }); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, listener) { (this.listeners[name] ||= []).push(listener); }
  focus() {} scrollIntoView() {} closest() { return null; }
  all(names) { return this.children.flatMap(child => [...(child.className?.split(" ").some(name => names.includes(name)) ? [child] : []), ...(child.all?.(names) ?? [])]); }
  querySelectorAll(selector) { return this.all(selector.split(",").map(part => part.trim().slice(1))); }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const dir = path => ({ path, name: path.split("/").pop(), isDir: true }), file = path => ({ path, name: path.split("/").pop(), isDir: false, size: 1 });

function open_({ folders, at = "/home/a", view = "tree" }) {
  const told = [], ran = [], selections = [];
  const browser = Object.create(FileBrowser.prototype);
  Object.defineProperty(browser, "log", { value: { error() {}, warn() {} } });
  Object.assign(browser, {
    t: key => key, container: new Node("div"), items: [], selectedIds: new Set(), viewMode: view, focusedIndex: -1, lastSelectedIndex: -1, sortBy: "name", sortOrder: "asc",
    el: (tag, className, text) => new Node(tag, className, text), button: (className, text, click) => { const node = new Node("button", className, text); node.click = click; return node; },
    loadSyncState: async () => false, isPathSynced: () => false, reportNotOpened: async path => { told.push(path); },
    rpc: async (_method, { directoryPath }) => { const found = await folders[directoryPath]; if (!found) throw Object.assign(new Error("no"), { code: "EACCES" }); return { files: found.map(item => ({ ...item })) }; },
    app: { currentPath: at, showHidden: false, currentTab: { readOnly: false }, sidebar: { trashPath: "/home/a/.local/share/Trash/files" }, handleSelectionChanged: items => selections.push(items.map(item => item.path)), execute: async (id, input) => { ran.push([id, input.paths]); } },
  });
  browser.setItems(folders[at].map(item => ({ ...item })));
  const rows = () => browser.container.all(["ofm-tree-item"]);
  return { browser, told, ran, selections, rows, shown: () => rows().map(row => row.dataset.path), arrow: path => rows().find(row => row.dataset.path === path).children[0],
    key: (key, more = {}) => browser.handleKeyDown({ key, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...more }) };
}
const HOME = { "/home/a": [file("/home/a/z.txt"), dir("/home/a/Docs"), dir("/home/a/Locked")], "/home/a/Docs": [file("/home/a/Docs/b.txt"), dir("/home/a/Docs/Old")], "/home/a/Docs/Old": [file("/home/a/Docs/Old/c.txt")] };

test("the arrow of a folder shows what is in it, below it, and hides it again", async () => {
  const { browser, shown, arrow, rows } = open_({ folders: HOME });
  arrow("/home/a/Docs").click(); await tick();
  assert.deepEqual(shown(), ["/home/a/Docs", "/home/a/Docs/Old", "/home/a/Docs/b.txt", "/home/a/Locked", "/home/a/z.txt"]);
  assert.equal(rows()[0].attributes["aria-expanded"], "true");
  assert.equal(rows()[1].attributes["aria-level"], "2");
  arrow("/home/a/Docs/Old").click(); await tick();
  assert.equal(shown()[2], "/home/a/Docs/Old/c.txt");
  browser.setItems(HOME["/home/a"].map(item => ({ ...item }))); await tick(); // read again after a change
  assert.equal(shown().length, 6);
  arrow("/home/a/Docs").click(); await tick();
  assert.deepEqual(shown(), ["/home/a/Docs", "/home/a/Locked", "/home/a/z.txt"]);
  arrow("/home/a/Docs").click(); await tick();
  browser.setViewMode("icon");
  assert.equal(browser.items.length, 3, "the other views show the folder itself");
});

test("a folder that cannot be read says so and stays closed; a late answer for a closed one is dropped", async () => {
  let answer;
  const { told, arrow, shown, browser } = open_({ folders: { ...HOME, "/home/a/Docs": new Promise(resolve => { answer = resolve; }) } });
  arrow("/home/a/Locked").click(); await tick();
  assert.deepEqual(told, ["/home/a/Locked"]);
  assert.equal(browser.tree.isOpen("/home/a/Locked"), false);
  arrow("/home/a/Docs").click(); void browser.tree.set("/home/a/Docs", false);
  answer([file("/home/a/Docs/b.txt")]); await tick();
  assert.equal(shown().length, 3);
});

test("right and left open, enter, leave and close folders", async () => {
  const { browser, key } = open_({ folders: HOME });
  const at = () => browser.items[browser.focusedIndex].path;
  browser.focusIndex(0);
  key("ArrowRight"); await tick();
  assert.equal(browser.tree.isOpen("/home/a/Docs"), true);
  assert.equal(at(), "/home/a/Docs");
  key("ArrowRight"); assert.equal(at(), "/home/a/Docs/Old");
  key("ArrowLeft"); assert.equal(at(), "/home/a/Docs");
  key("ArrowLeft"); await tick();
  assert.equal(browser.tree.isOpen("/home/a/Docs"), false);
});

test("a folder and something in it are never both chosen, so nothing is deleted or moved twice", async () => {
  const { browser, arrow, key, selections } = open_({ folders: HOME });
  arrow("/home/a/Docs").click(); await tick();
  browser.focusIndex(0); browser.focusIndex(3, { extend: true });
  assert.deepEqual(selections.at(-1), ["/home/a/Docs", "/home/a/Locked"]);
  assert.deepEqual([...browser.selectedIds], selections.at(-1));
  key("a", { ctrlKey: true });
  assert.deepEqual([...browser.selectedIds].sort(), ["/home/a/Docs", "/home/a/Locked", "/home/a/z.txt"]);
  assert.deepEqual([...outermost(browser.items, new Set(["/home/a/Docs/b.txt"]))], ["/home/a/Docs/b.txt"]);
});

test("the Assistant opens a folder in the tree with the same arrow, and its list stays the folder's own", async () => {
  const { browser } = open_({ folders: HOME });
  const model = Object.create(FilesModel.prototype);
  Object.assign(model, { app: { browser, currentPath: "/home/a" }, live: () => model.app, notify() {} });
  const result = await model.setFolderOpen({ path: "/home/a/Docs", open: true });
  assert.deepEqual(result, { path: "/home/a/Docs", open: true, entries: ["/home/a/Docs/Old", "/home/a/Docs/b.txt"] });
  assert.equal(model.entries().total, 3);
  await assert.rejects(model.setFolderOpen({ path: "/home/a/z.txt", open: true }));
});

test("the Trash shows Restore and Empty Trash, and Restore needs a choice", async () => {
  const trash = "/home/a/.local/share/Trash/files", { browser, ran } = open_({ at: trash, folders: { [trash]: [file(`${trash}/old.txt`)] }, view: "icon" });
  const [restore, empty] = browser.container.all(["os-btn"]);
  assert.deepEqual([restore.textContent, empty.textContent], ["Restore", "Empty Trash"]);
  assert.equal(restore.disabled, true);
  assert.ok("data-human-only" in empty.attributes);
  browser.focusIndex(0);
  assert.equal(restore.disabled, false);
  restore.click(); await tick();
  assert.deepEqual(ran, [["files.entry.restore", [`${trash}/old.txt`]]]);
  browser.setItems([]);
  assert.equal(browser.container.all(["ofm-empty-state"])[0].children[1].textContent, "The Trash is empty");
  assert.equal(open_({ folders: HOME }).browser.container.all(["ofm-trash-bar"]).length, 0);
});

test("something inside a folder in the Trash is not offered to be restored alone", async () => {
  const trash = "/home/a/.local/share/Trash/files", { browser } = open_({ at: trash, folders: { [trash]: [dir(`${trash}/Old`)], [`${trash}/Old`]: [file(`${trash}/Old/a.txt`)] } });
  await browser.tree.set(`${trash}/Old`, true);
  browser.focusIndex(1);
  assert.equal(browser.restoreBtn.disabled, true);
  browser.focusIndex(0);
  assert.equal(browser.restoreBtn.disabled, false);
});

test("the tab of the Trash is called Trash, not files", () => {
  const sidebar = Object.create(FileSidebar.prototype);
  Object.assign(sidebar, { t: key => key, cloudDrives: [], shortcuts: sidebar.placesFrom({ home: "/home/a", trash: "/home/a/.local/share/Trash/files" }) });
  const app = Object.create(OsFileManagerApp.prototype); let tabs;
  Object.defineProperties(app, { sidebar: { value: sidebar }, _tabs: { value: [{ id: "1", path: "/home/a/.local/share/Trash/files" }] }, t: { value: key => key }, setTabs: { value: list => { tabs = list; } }, activeTabId: { value: "1" } });
  app.updateTabs();
  assert.deepEqual(tabs, [{ id: "1", title: "Trash", icon: "trash" }]);
});

test("the menu key is for the selection: one item, several, or the folder when nothing is selected", () => {
  for (const view of ["tree", "icon", "grid"]) {
    const { browser } = open_({ folders: HOME, view });
    const at = () => {
      const element = browser.menuKeyItem(), all = browser.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item");
      return element && browser.items[all.indexOf(element)].path;
    };
    assert.equal(at(), null, "nothing selected");
    browser.focusIndex(1); assert.equal(at(), browser.items[1].path);
    browser.focusIndex(2, { extend: true }); assert.equal(browser.selectedIds.size, 2); assert.equal(at(), browser.items[2].path, "at the focused one");
    browser.selectedIds.delete(browser.items[2].path); assert.equal(at(), browser.items[1].path, "the focused one was taken out again");
    browser.handleKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} }); assert.equal(at(), null, "Escape selects nothing");
  }
});
