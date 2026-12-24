// The shared dialog's optional checkbox (`option: {label, primary}`): off at first, part of the
// answer, named on the confirm button, and for a person only when the dialog is.
import test from "node:test";
import assert from "node:assert/strict";
import { DesktopComponentBase } from "../../system-ui-server/src/client/components/DesktopComponentBase.js";
import { dialog } from "./helpers/dialog-fixture.js";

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

test("a question with switches starts them as it says, answers with all of them, and Enter on one answers nothing", t => {
  const props = { type: "choice", title: "Pair this device?", message: "m", humanOnly: true, actions: [{ id: "deny", label: "Don't allow", primary: true }, { id: "allow", label: "Allow" }],
    switches: [{ id: "desktop", label: "Remote desktop", on: true }, { id: "assistant", label: "Assistant", on: true }, { id: "remember", label: "Remember", on: false }] };
  const d = dialog(t, props);
  const boxes = d.view.element.all().filter(node => node.type === "checkbox");
  assert.deepEqual(boxes.map(b => b.checked), [true, true, false]);
  assert.equal(d.view.element.all().filter(node => node.className.includes("oud-switch")).every(row => row.attributes["data-human-only"] === ""), true);
  boxes[1].checked = false;
  globalThis.document.activeElement = boxes[1];
  d.key("Enter");
  assert.equal(d.finished.length, 0);
  d.buttons.find(b => b.textContent === "Allow").click();
  assert.deepEqual([d.finished.at(-1).action, d.finished.at(-1).payload.switches], ["allow", { desktop: true, assistant: false, remember: false }]);
  assert.equal(dialog(t, { ...props, actions: undefined }).view.element.all().filter(node => node.type === "checkbox").length, 0, "only a question with its own answers has switches");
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
