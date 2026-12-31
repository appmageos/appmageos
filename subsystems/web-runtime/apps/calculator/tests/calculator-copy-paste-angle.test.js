// Copy, paste, % and the degree/radian switch as a person uses them: keyboard, keypad, menu, and what is said.
import test from "node:test";
import assert from "node:assert/strict";
import { CalculatorModel } from "../src/client/CalculatorModel.js";
import { CalculatorShortcutManager } from "../src/client/CalculatorShortcutManager.js";
import { OsCalculatorApp } from "../src/client/components/OsCalculatorApp.js";

const flush = () => new Promise(setImmediate);

function build({ clipboard = {}, rpc = async () => null } = {}) {
  const prior = Object.fromEntries(["document", "window", "__appmageUiController"].map(name => [name, globalThis[name]]));
  Object.assign(globalThis, { document: { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } }, window: undefined, __appmageUiController: undefined });
  let app;
  try { app = new OsCalculatorApp(); } finally { Object.assign(globalThis, prior); }
  app.model = new CalculatorModel({ loadHistory: false });
  app.uiController = null;
  app.commands = app.initializeCapabilities();
  app.markCapabilitiesReady();
  const said = [];
  app.t = key => key;
  app.appClient = { notifier: { toast: (text, options) => said.push([text, options.type]) } };
  app.rpc = rpc;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard } });
  return { app, said, model: app.model };
}

test("Ctrl+C and Ctrl+V reach the calculator; a text field and selected text keep their own", async () => {
  const target = new EventTarget(), did = [];
  const keys = new CalculatorShortcutManager(new CalculatorModel({ loadHistory: false }), null, null, { onCopy: () => did.push("copy"), onPaste: text => did.push(text) });
  keys.attach(target);
  const send = (type, extra = {}) => { const event = Object.assign(new Event(type, { cancelable: true }), extra); target.dispatchEvent(event); return event.defaultPrevented; };
  assert.equal(send("copy"), true);
  assert.equal(send("paste", { clipboardData: { getData: () => "42" } }), true);
  const before = globalThis.getSelection;
  globalThis.getSelection = () => "marked";
  try { assert.equal(send("copy"), false); } finally { globalThis.getSelection = before; }
  assert.deepEqual(did, ["copy", "42"]);
  send("keydown", { key: "%" });
  keys.detach();
  send("copy");
  assert.equal(did.length, 2);
});

test("the % key works from the keyboard", () => {
  const target = new EventTarget(), model = new CalculatorModel({ loadHistory: false });
  const keys = new CalculatorShortcutManager(model, null, null);
  keys.attach(target);
  for (const key of ["2", "0", "0", "+", "1", "0", "%", "Enter"]) target.dispatchEvent(Object.assign(new Event("keydown"), { key }));
  assert.equal(model.currentInput, "220");
});

test("a result is copied, and only said to be when the clipboard took it", async () => {
  const taken = [];
  const good = build({ clipboard: { writeText: async text => { taken.push(text); } } });
  good.model.evaluate("6×7");
  await good.app.copyFromPerson();
  assert.deepEqual([taken, good.said], [["42"], [["Copied", "info"]]]);

  const bad = build({ clipboard: { writeText: async () => { throw new Error("denied"); } } });
  await bad.app.copyFromPerson();
  assert.deepEqual(bad.said, [["The result could not be copied.", "warning"]]);

  good.model.currentInput = "Error";
  await good.app.copyFromPerson();
  assert.equal(taken.length, 1, "the word Error is no result");
  assert.equal(good.said.at(-1)[1], "warning");
});

test("a number is pasted; anything else is said and changes nothing", async () => {
  const { app, model, said } = build({ clipboard: { readText: async () => "1,250.5" } });
  await app.pasteFromPerson();
  assert.equal(model.currentInput, "1250.5");
  await app.pasteFromPerson("hello");
  assert.equal(model.currentInput, "1250.5");
  assert.match(said.at(-1)[0], /doesn't hold a number/u);
  const closed = build({ clipboard: { readText: async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); } } });
  await closed.app.pasteFromPerson();
  assert.deepEqual(closed.said, [["Press Ctrl+V to paste.", "info"]]);
  await flush();
});

test("the Assistant's commands do the same", async () => {
  const taken = [];
  const { app, model } = build({ clipboard: { writeText: async text => { taken.push(text); } } });
  const run = async (id, input) => (await app.applicationContract.execute(id, input)).result;
  assert.deepEqual(await run("calculator.paste", { text: "2+3" }), { formula: "", value: "2+3" });
  assert.deepEqual(await run("calculator.copy", {}), { copied: true, value: "2+3" });
  await assert.rejects(run("calculator.paste", { text: "hello" }));
  assert.deepEqual(await run("calculator.angle.set", "rad"), { unit: "rad" });
  assert.equal(app.applicationContract.read("calculator.state", {}).value.angleUnit, "rad");
  assert.equal((await run("calculator.input", { action: "percent" })).value, "2+3%");
  assert.equal(model.angleUnit, "rad");
});

test("the keypad has % and a key that names the unit in use", () => {
  const { app } = build();
  const made = [];
  app.button = (cls, label, binding) => { const el = { cls, textContent: label, binding, setAttribute() {} }; made.push(el); return el; };
  app.standardGrid = { innerHTML: "", appendChild() {} };
  app.sciGrid = { innerHTML: "", appendChild() {} };
  app.angleEl = {};
  app.renderStandardKeys();
  app.renderScientificKeys();
  assert.deepEqual([made.length, made.filter(el => /wide/u.test(el.cls)).length], [32, 0]);
  assert.deepEqual(made.find(el => el.textContent === "%").binding.input, { action: "percent" });
  const angle = made.find(el => el.cls.includes("angle"));
  assert.equal(angle.textContent, "Deg");
  assert.equal(angle.binding.input(), "rad");
  assert.equal(app.angleEl.hidden, true, "plain sums say nothing about angles");
  app.model.setAngleUnit("rad");
  app.model.appendFunction("sin(");
  app.updateAngle();
  assert.deepEqual([angle.textContent, app.angleEl.textContent, app.angleEl.hidden, angle.binding.input()], ["Rad", "Rad", false, "deg"]);
});
