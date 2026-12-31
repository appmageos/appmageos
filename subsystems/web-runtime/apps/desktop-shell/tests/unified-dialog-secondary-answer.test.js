// The shared dialog keeps a dismissal (Escape, close, timeout) apart from its secondary button when
// the caller opts in (`secondaryAnswers: true`, used by DesktopComponentBase.askDialog): the button
// answers "secondary" with false, a dismissal stays a cancel (null). Without the option the
// secondary button is Cancel, exactly as every existing caller expects. Coordinator, 2026-12-16:
// closing "Continue without your AppMage Account?" is not a choice to continue.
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
  return { finished, buttons, key, byAction: a => buttons.find(b => b.dataset.action === a) };
}

test("by default the secondary button is Cancel, as before", t => {
  const { finished, byAction } = dialog(t, { type: "confirm", title: "Delete?", message: "Sure?", labels: { primary: "Delete", secondary: "Keep" } });
  assert.ok(byAction("cancel"), "the secondary button cancels");
  assert.equal(byAction("secondary"), undefined);
  byAction("cancel").click();
  assert.deepEqual(finished.at(-1), { method: "DesktopWindowRpc.triggerTransientAction", action: "cancel", payload: { cancelled: true } });
});

test("opted in, the secondary button answers false and Escape stays a dismissal", t => {
  const props = { type: "confirm", title: "Continue without?", message: "a\n• b", secondaryAnswers: true, labels: { primary: "Sign in", secondary: "Continue without" } };
  const one = dialog(t, props);
  assert.equal(one.byAction("cancel"), undefined);
  one.byAction("secondary").click();
  assert.deepEqual(one.finished.at(-1), { method: "DesktopWindowRpc.triggerTransientAction", action: "secondary", payload: { value: false } });
  const two = dialog(t, props);
  two.key("Escape");
  assert.deepEqual(two.finished.at(-1), { method: "DesktopWindowRpc.triggerTransientAction", action: "cancel", payload: { cancelled: true } });
  const three = dialog(t, props);
  three.byAction("confirm").click();
  assert.deepEqual(three.finished.at(-1).payload, { value: true });
});

test("opted in, Enter on the focused secondary button is that button, not the primary", t => {
  const { finished, byAction, key } = dialog(t, { type: "confirm", title: "x", message: "y", secondaryAnswers: true });
  globalThis.document.activeElement = byAction("secondary");
  key("Enter");
  assert.equal(finished.length, 0, "the primary is not pressed; the browser's own Enter presses the focused button");
});

test("askDialog tells primary, secondary and a dismissal apart; confirmDialog is unchanged", async t => {
  const oldWindow = globalThis.window;
  const requests = [];
  let answer;
  globalThis.window = { AppMageDialog: { request: async payload => { requests.push(payload); return answer; } } };
  t.after(() => { globalThis.window = oldWindow; });
  const base = Object.create(DesktopComponentBase.prototype);
  base.t = s => s;
  base.config = {};
  for (const [value, expected] of [[true, "primary"], [false, "secondary"], [null, "dismissed"], [undefined, "dismissed"]]) {
    answer = value;
    assert.equal(await base.askDialog("m", { title: "T" }), expected);
  }
  assert.equal(requests[0].type, "confirm");
  assert.equal(requests[0].secondaryAnswers, true);
  answer = null;
  assert.equal(await base.confirmDialog("m", { title: "T" }), false);
  assert.equal(requests.at(-1).secondaryAnswers, undefined, "existing callers do not opt in");
});

test("the page's AppMageDialog resolves a managed secondary answer as false and a dismissal as null", () => {
  // bridge.rs: only "cancel"/"dismiss" (or no action) are cancels; any other pressed button
  // resolves with its payload value, so { action: "secondary", payload: { value: false } } is false.
  const bridge = new URL("../../../shell/src/bridge.rs", import.meta.url);
  return import("node:fs/promises").then(fs => fs.readFile(bridge, "utf8")).then(source => {
    assert.match(source, /!\["cancel", "dismiss"\]\.includes\(result\.action\)/);
    assert.match(source, /window\.__appmageDialogResolve\(id, \{ value: result\.payload\?\.value \?\? true \}\)/);
    // The native fallback dialog honours the same opt-in.
    assert.match(source, /request\["secondaryAnswers"\]\.as_bool\(\)\.unwrap_or\(false\)/);
  });
});

test("focusCancel: a plain confirmation opens with Cancel focused, so Enter never starts the action", async t => {
  const plain = dialog(t, { type: "confirm", title: "Install?", message: "On QEMU HARDDISK · 34.4 GB.", labels: { primary: "Install" } });
  await new Promise(r => queueMicrotask(r));
  assert.equal(globalThis.document.activeElement?.dataset.action, "confirm", "without the option the primary button is focused, as before");
  const asked = dialog(t, { type: "confirm", title: "Install?", message: "On QEMU HARDDISK · 34.4 GB.", labels: { primary: "Install" }, focusCancel: true });
  await new Promise(r => queueMicrotask(r));
  assert.equal(globalThis.document.activeElement, asked.byAction("cancel"));
  asked.key("Enter");
  assert.equal(asked.finished.length, 0, "Enter on Cancel does not confirm");
  void plain;
});

test("a question with a countdown says the seconds left and is dismissed at zero", async t => {
  const { finished, byAction } = dialog(t, { type: "choice", title: "Keep?", message: "x", focusCancel: true, countdown: { seconds: 0.3, text: "Back in {seconds} s" },
    actions: [{ id: "cancel", label: "Revert" }, { id: "keep", label: "Keep", primary: true }] });
  await Promise.resolve();
  assert.equal(globalThis.document.activeElement, byAction("cancel"));
  assert.equal(finished.length, 0);
  await new Promise(resolve => { setTimeout(resolve, 900); });
  assert.deepEqual(finished.map(({ action }) => action), ["cancel"], "once");
});
