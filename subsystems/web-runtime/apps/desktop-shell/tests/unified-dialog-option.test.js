// The shared dialog's optional checkbox (`option: {label, primary}`): off at first, part of the
// answer, named on the confirm button, and for a person only when the dialog is.
import test from "node:test";
import assert from "node:assert/strict";
import { OsUnifiedDialog } from "../src/client/components/overlays/OsUnifiedDialog.js";
import { DesktopComponentBase } from "../../system-ui-server/src/client/components/DesktopComponentBase.js";

/** Just enough DOM for activate(): elements with attributes, children, dataset, listeners. */
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {}; this.className = ""; this.textContent = ""; this.classList = { add: c => { this.className += ` ${c}`; }, toggle() {} }; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(event, handler) { (this.listeners[event] ||= []).push(handler); }
  removeEventListener() {}
  set innerHTML(value) { this.children = [...String(value).matchAll(/<(\w+)/g)].map(m => new FakeNode(m[1])); }
  querySelector(selector) { return this.all().find(node => matches(node, selector)) || null; }
  querySelectorAll(selector) { return this.all().filter(node => matches(node, selector)); }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  focus() { globalThis.document.activeElement = this; }
  click() { this.onclick?.(); }
}
function matches(node, selector) {
  return selector.split(",").map(s => s.trim()).some(one => {
    const action = one.match(/^\[data-action="([^"]+)"\]$/);
    if (action) return node.dataset.action === action[1];
    if (one.startsWith("button")) return node.tag === "button" && !(one.includes(":not(:disabled)") && node.disabled);
    return node.tag === one;
  });
}

function dialog(t, props) {
  const old = globalThis.document;
  globalThis.document = { activeElement: null, createElement: tag => new FakeNode(tag) };
  t.after(() => { globalThis.document = old; });
  const view = Object.create(OsUnifiedDialog.prototype);
  const finished = [];
  view.t = s => s;
  view.rpc = async (method, params) => { finished.push({ method, action: params.action, payload: params.payload }); };
  view.element = new FakeNode("section");
  view.activate({ requestId: "r1", generation: 1, props });
  const buttons = view.element.all().filter(node => node.tag === "button");
  const card = view.element.all().find(node => node.className === "oud-card");
  const key = k => card.listeners.keydown.forEach(handler => handler({ key: k, preventDefault() {}, stopPropagation() {} }));
  return { view, finished, buttons, key, byAction: a => buttons.find(b => b.dataset.action === a) };
}


const OPTION = { type: "destructive", title: "Delete dee?", message: "m", humanOnly: true,
  labels: { primary: "Delete user", secondary: "Cancel" }, option: { label: "Also erase", primary: "Delete user and erase data" } };

function box(view) { return view.element.all().find(node => node.type === "checkbox"); }
function open(t, props) {
  const opened = dialog(t, props);
  return { ...opened, option: box(opened.view), change(value) { const b = box(opened.view); b.checked = value; b.listeners.change.forEach(fn => fn()); } };
}

test("the checkbox is off at first whatever the caller passes, and a plain confirm answers false", t => {
  const d = open(t, { ...OPTION, option: { ...OPTION.option, checked: true, defaultValue: true } });
  assert.equal(d.option.checked, false);
  d.byAction("confirm").click();
  assert.deepEqual(d.finished.at(-1).payload, { value: { option: false } });
});

test("turned on, the confirm button says so and the answer carries it; off again restores both", t => {
  const d = open(t, OPTION);
  d.change(true);
  assert.equal(d.byAction("confirm").textContent, "Delete user and erase data");
  d.change(false);
  assert.equal(d.byAction("confirm").textContent, "Delete user");
  d.change(true);
  d.byAction("confirm").click();
  assert.deepEqual(d.finished.at(-1).payload, { value: { option: true } });
});

test("Enter on the checkbox never confirms, and Cancel stays a cancel with it on", t => {
  const d = open(t, OPTION);
  d.change(true);
  globalThis.document.activeElement = d.option;
  d.key("Enter");
  assert.equal(d.finished.length, 0);
  d.byAction("cancel").click();
  assert.deepEqual(d.finished.at(-1).payload, { cancelled: true });
});

test("a person-only dialog keeps the Assistant off the checkbox too", t => {
  const row = node => node.className === "oud-option";
  assert.equal(open(t, OPTION).view.element.all().find(row).attributes["data-human-only"], "");
  assert.equal(open(t, { ...OPTION, humanOnly: false }).view.element.all().find(row).attributes["data-human-only"], undefined);
});

test("without the option the dialog answers as before", t => {
  const d = dialog(t, { ...OPTION, option: undefined });
  assert.equal(box(d.view), undefined);
  d.byAction("confirm").click();
  assert.deepEqual(d.finished.at(-1).payload, { value: true });
});

test("destructiveOptionDialog: null, off, on, and a fallback dialog without the checkbox means off", async t => {
  const oldWindow = globalThis.window;
  let answer;
  globalThis.window = { AppMageDialog: { request: async () => answer } };
  t.after(() => { globalThis.window = oldWindow; });
  const base = Object.create(DesktopComponentBase.prototype);
  base.t = s => s;
  base.config = {};
  for (const [value, expected] of [[null, null], [false, null], [true, { option: false }], [{ option: false }, { option: false }], [{ option: true }, { option: true }], [{ option: "yes" }, { option: false }]]) {
    answer = value;
    assert.deepEqual(await base.destructiveOptionDialog("m", { option: { label: "x" } }), expected);
  }
});
