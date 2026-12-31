import test from "node:test";
import assert from "node:assert/strict";
import { FileBrowser } from "../src/client/components/FileBrowser.js";

// New Folder / New File from the empty-area menu must work in a truly empty folder, where only the empty state is rendered.
class Node {
  constructor(tag, className = "", text = "") {
    this.tag = tag; this.className = className; this.textContent = text; this.children = []; this.parent = null; this.style = {}; this.dataset = {};
    this.listeners = {}; this.value = ""; this.type = "";
  }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { const list = this.parent?.children || []; return list[list.indexOf(this) + 1] || null; }
  appendChild(node) { node.parent?.removeChild?.(node); node.parent = this; this.children.push(node); return node; }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  insertBefore(node, ref) {
    node.parent?.removeChild?.(node);
    node.parent = this;
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
    return node;
  }
  removeChild(node) { const index = this.children.indexOf(node); if (index >= 0) this.children.splice(index, 1); node.parent = null; }
  remove() { this.parent?.removeChild(this); }
  replaceChildren() { for (const child of this.children) child.parent = null; this.children = []; }
  hasClass(name) { return this.className.split(/\s+/u).includes(name); }
  querySelector(selector) {
    const name = selector.replace(/^\./u, "");
    for (const child of this.children) {
      if (child.hasClass(name)) return child;
      const deep = child.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  setSelectionRange() {}
  setAttribute() {}
}
function browser({ items = [], withGrid = false, execute } = {}) {
  const instance = Object.create(FileBrowser.prototype);
  const container = new Node("div", "ofm-browser");
  if (items.length === 0) container.appendChild(new Node("div", "ofm-empty-state", "No files found"));
  else if (withGrid) { const grid = new Node("div", "ofm-browser-grid"); grid.appendChild(new Node("div", "ofm-browser-item")); container.appendChild(grid); }
  const executed = [];
  Object.assign(instance, {
    container, items, _isEditingInline: false, t: value => value, alertDialog: async () => {}, el: (tag, className = "", text = "") => new Node(tag, className, text),
    log: { error() {}, warn() {} },
    app: { execute: async (id, input) => { executed.push([id, input]); if (execute) return execute(id, input); return {}; } }
  });
  container.focus = () => {};
  return { instance, container, executed };
}
const enter = input => input.fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
const escape = input => input.fire("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
const editor = container => container.querySelector(".ofm-inline-editor-input");

test("an empty folder gets an inline New Folder row, the empty state hidden while it is edited", async () => {
  const { instance, container, executed } = browser();
  await instance.createNewFolder();
  const input = editor(container);
  assert.ok(input, "the inline editor exists in an empty folder");
  assert.equal(input.value, "New Folder");
  assert.ok(container.firstChild.hasClass("ofm-inline-host"), "a temporary host holds the row");
  assert.equal(container.querySelector(".ofm-empty-state").style.display, "none");
  input.value = "Projects";
  enter(input);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(executed, [["files.entry.create", { kind: "folder", name: "Projects" }]]);
});

test("an empty folder gets an inline New File row with the same command", async () => {
  const { instance, container, executed } = browser();
  await instance.createNewFile();
  const input = editor(container);
  assert.ok(input);
  assert.equal(input.value, "untitled.txt");
  input.value = "notes.txt";
  enter(input);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(executed, [["files.entry.create", { kind: "file", name: "notes.txt" }]]);
});

test("cancelling or failing restores the exact empty state and clears the editing flag", async () => {
  for (const mode of ["escape", "error", "blank"]) {
    const { instance, container, executed } = browser({ execute: mode === "error" ? async () => { throw new Error("exists"); } : undefined });
    await instance.createNewFolder();
    const input = editor(container);
    if (mode === "escape") escape(input);
    else if (mode === "blank") { input.value = "   "; enter(input); }
    else { input.value = "Taken"; enter(input); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(editor(container), null, `${mode}: no editor is left`);
    assert.equal(container.querySelector(".ofm-inline-host"), null, `${mode}: the temporary host is gone`);
    assert.equal(container.querySelector(".ofm-empty-state").style.display, "", `${mode}: the empty state is visible again`);
    assert.equal(instance._isEditingInline, false, `${mode}: a second create can start`);
    assert.equal(executed.length, mode === "error" ? 1 : 0);
  }
});

test("a populated folder is unchanged: the row goes into the existing grid and no host is added", async () => {
  const { instance, container } = browser({ items: [{ name: "a.txt", path: "/x/a.txt" }], withGrid: true });
  await instance.createNewFolder();
  const grid = container.querySelector(".ofm-browser-grid");
  assert.ok(grid.firstChild.hasClass("ofm-inline-new-item"), "the new row is first in the existing grid");
  assert.equal(container.querySelector(".ofm-inline-host"), null);
  escape(editor(container));
  assert.equal(grid.children.length, 1, "cancel removes only the new row");
  assert.equal(instance._isEditingInline, false);
});

// ---- the rename editor tears itself down when the backend refuses -----------------------------------------------------------
function renameFixture({ execute }) {
  const instance = Object.create(FileBrowser.prototype);
  const container = new Node("div", "ofm-browser");
  const row = new Node("div", "ofm-browser-item");
  const name = new Node("span", "ofm-item-name", "a.txt");
  row.append(name);
  container.append(row);
  const nodes = [container, row, name];
  const connected = node => { for (let at = node; at; at = at.parent) if (at === container) return true; return false; };
  for (const node of [container, row, name]) Object.defineProperty(node, "isConnected", { get: () => connected(node), configurable: true });
  container.querySelector = () => row;
  row.querySelector = () => name;
  const created = [];
  const executed = [];
  globalThis.CSS = { escape: value => value };
  globalThis.document = { createElement: tag => { const node = new Node(tag); Object.defineProperty(node, "isConnected", { get: () => connected(node), configurable: true }); created.push(node); return node; } };
  name.parentNode = row;
  Object.defineProperty(name, "parentNode", { get: () => row, configurable: true });
  row.insertBefore = (node, ref) => Node.prototype.insertBefore.call(row, node, ref);
  Object.assign(instance, {
    container, items: [], _isEditingInline: false, t: value => value, log: { error() {}, warn() {} },
    app: { execute: async (id, input) => { executed.push([id, input]); return execute(id, input); } },
    confirmDialog: async () => { throw new Error("a native confirmation must not be reached"); }
  });
  container.focus = () => {};
  return { instance, container, row, name, executed, created, nodes };
}
const editorOf = created => created.find(node => node.tag === "input");

test("a refused rename tears the editor down, shows the original name again and frees the next edit (old code left the dead input)", async () => {
  const { instance, name, executed, created } = renameFixture({ execute: async () => { throw Object.assign(new Error("The new name is not a single file name"), { code: "INVALID_COMMAND_INPUT" }); } });
  await instance.renameSelected({ path: "/x/a.txt", name: "a.txt", isDir: false });
  const input = editorOf(created);
  assert.ok(input, "the editor opened");
  assert.equal(name.style.display, "none");
  input.value = "bad/a.txt";
  enter(input);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(executed, [["files.entry.rename", { path: "/x/a.txt", newName: "bad/a.txt" }]]);
  assert.equal(input.isConnected, false, "the dead input is gone");
  assert.equal(name.style.display, "", "the original name is visible again");
  assert.equal(instance._isEditingInline, false, "a second edit can start");
});

test("a refused rename never clears a newer editor's flag or touches a replaced row", async () => {
  let release;
  const { instance, container, row, name, created } = renameFixture({ execute: () => new Promise((_, reject) => { release = () => reject(Object.assign(new Error("refused"), { code: "INVALID_COMMAND_INPUT" })); }) });
  await instance.renameSelected({ path: "/x/a.txt", name: "a.txt", isDir: false });
  const input = editorOf(created);
  input.value = "other.txt";
  enter(input);                                   // commit starts and awaits the backend
  await new Promise(resolve => setImmediate(resolve));
  // meanwhile a re-render replaces the row and a newer editor starts
  container.replaceChildren();
  instance._inlineEditToken = Symbol("newer");
  instance._isEditingInline = true;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(instance._isEditingInline, true, "the newer editor's flag is untouched");
  assert.equal(name.style.display, "none", "the stale, detached name node was not restored (inert)");
  assert.equal(row.isConnected, false);
});

test("a stale teardown never steals focus, the flag or the hidden label of a newer editor on the SAME row", async () => {
  let release;
  const { instance, container, name, created } = renameFixture({ execute: () => new Promise((_, reject) => { release = () => reject(Object.assign(new Error("refused"), { code: "INVALID_COMMAND_INPUT" })); }) });
  let focusCalls = 0;
  container.focus = () => { focusCalls += 1; };
  await instance.renameSelected({ path: "/x/a.txt", name: "a.txt", isDir: false });
  const first = editorOf(created);
  first.value = "other.txt";
  enter(first);                                   // commit awaits the backend; the editing flag is released at commit start
  await new Promise(resolve => setImmediate(resolve));
  focusCalls = 0;
  // a newer editor opens on the SAME row while the first command is still in flight, and hides the same label
  await instance.renameSelected({ path: "/x/a.txt", name: "a.txt", isDir: false });
  const second = created.filter(node => node.tag === "input")[1];
  assert.ok(second && second.isConnected, "the newer editor is open");
  assert.equal(name.style.display, "none");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.isConnected, false, "the stale editor removed its own input");
  assert.equal(second.isConnected, true, "the newer editor's input is untouched");
  assert.equal(name.style.display, "none", "the newer editor's hidden label is not revealed");
  assert.equal(instance._isEditingInline, true, "the newer editor's flag is not cleared");
  assert.equal(focusCalls, 0, "no focus is stolen");
});

test("a stale create teardown keeps a newer create editor's hidden empty state and focus", async () => {
  let release;
  const { instance, container } = browser({ execute: () => new Promise((_, reject) => { release = () => reject(new Error("exists")); }) });
  let focusCalls = 0;
  container.focus = () => { focusCalls += 1; };
  await instance.createNewFolder();
  const first = editor(container);
  first.value = "Taken";
  enter(first);
  await new Promise(resolve => setImmediate(resolve));
  focusCalls = 0;
  await instance.createNewFolder();                // a newer create editor while the first command is in flight
  assert.notEqual(editor(container), first, "a distinct newer editor is open");
  const emptyState = container.querySelector(".ofm-empty-state");
  assert.equal(emptyState.style.display, "none");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(emptyState.style.display, "none", "the newer editor still has the empty state hidden");
  assert.equal(instance._isEditingInline, true);
  assert.equal(focusCalls, 0, "no focus is stolen");
});
