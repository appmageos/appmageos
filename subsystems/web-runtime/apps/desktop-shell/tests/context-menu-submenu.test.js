// A submenu used with the pointer, with a finger and with the arrow keys.
import test from "node:test";
import assert from "node:assert/strict";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";

/** As much of a page as a menu needs. */
class Node {
  constructor(tag = "div", names = "") {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], listeners: {}, attributes: {}, dataset: {}, style: { setProperty() {} }, parent: null });
    const set = new Set(names.split(" ").filter(Boolean));
    this.classList = { contains: name => set.has(name), add: name => set.add(name), remove: name => set.delete(name), toggle: (name, on) => (on ? set.add(name) : set.delete(name)) };
  }
  set innerHTML(_html) { this.children = []; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, run) { (this.listeners[name] ||= []).push(run); }
  removeEventListener() {}
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  querySelectorAll(selector) { return selector.startsWith(".menu-item") ? this.all().filter(node => node.classList.contains("menu-item")) : []; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest() { return null; }
  getBoundingClientRect() { return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 }; }
  focus() { document.activeElement = this; }
  /** An event at this node, going up as in a page. */
  fire(type, detail = {}) {
    let stopped = false;
    const event = { type, target: this, preventDefault() {}, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; }, ...detail };
    for (let node = this; node && !stopped; node = type.startsWith("mouse") ? null : node.parent) for (const run of node.listeners[type] || []) run(event);
  }
  dispatchEvent(event) { this.fire(event.type); }
  click() { this.fire("click", { detail: 0 }); }
}

function open(t) {
  const prior = Object.fromEntries(["window", "document", "getComputedStyle", "requestAnimationFrame", "CustomEvent"].map(name => [name, globalThis[name]]));
  t.after(() => Object.assign(globalThis, prior));
  Object.assign(globalThis, {
    window: { innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {} }, document: { activeElement: null, createElement: tag => new Node(tag) },
    getComputedStyle: () => ({ direction: "ltr" }), requestAnimationFrame: run => { run(); return 1; }, CustomEvent: class { constructor(type) { this.type = type; } }
  });
  const ran = [], overlay = Object.create(OsContextMenu.prototype), root = new Node();
  Object.assign(overlay, { root, t: key => key, log: { debug() {}, info() {}, warn() {} }, el: (tag, names) => new Node(tag, names), escapeHtml: String, escapeAttr: String,
    button: (names, _label, run) => { const node = new Node("button", names); node.addEventListener("click", run); return node; },
    renderActionItem: item => { const node = new Node("button", "menu-item"); node.addEventListener("click", () => ran.push(item.label)); return node; }, placeMenu() {} });
  overlay.renderMenu({ type: "app", x: 0, y: 0, items: [{ type: "submenu", label: "New", children: [{ label: "Folder" }, { label: "File" }] }, { type: "action", label: "Open" }] });
  const menu = root.children[0];
  const row = menu.all().find(node => node.classList.contains("menu-item-submenu"));
  return { root, menu, row, ran, panel: () => root.children[1], key: key => (document.activeElement || menu).fire("keydown", { key }) };
}

test("a click on the entry the pointer has opened leaves it open", t => {
  const { row, panel } = open(t);
  row.fire("mouseenter");
  assert.ok(panel(), "open under the pointer");
  row.fire("click", { detail: 1 });
  assert.ok(panel(), "still open");
  assert.equal(row.getAttribute("aria-expanded"), "true");
});

test("the arrow goes into the submenu the pointer has opened, and back", t => {
  const { row, menu, panel, key, ran } = open(t);
  menu.focus();
  row.fire("mouseenter");
  key("ArrowRight");
  assert.equal(document.activeElement, panel().children[0]);
  key("ArrowDown"); key("Enter");
  assert.deepEqual(ran, ["File"]);
  key("ArrowLeft");
  assert.equal(panel(), undefined, "closed");
  assert.equal(document.activeElement, row);
  key("ArrowRight");
  assert.equal(document.activeElement, panel().children[0], "and open again from its row");
  key("Escape");
  assert.equal(panel(), undefined);
});
