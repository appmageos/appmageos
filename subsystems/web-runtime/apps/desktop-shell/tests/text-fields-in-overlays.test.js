// Keys and selection of a text field in the lock screen, menus, the launcher and lists stay with the field.
// The handlers of the source are run with events whose target is a text field. The rule itself and the
// check for new handlers: system-ui-server/tests/text-field-keys.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HotkeyManager } from "../../system-ui-server/src/client/core/HotkeyManager.js";
import { OfficeShortcutManager } from "../../office/src/client/core/OfficeShortcutManager.js";
import { fieldOwnsKey, textFieldOf } from "../../system-ui-server/src/client/core/TextFieldKeys.js";

globalThis.Element ??= class {};
const input = { tagName: "INPUT", type: "text", matches: (s) => /input/u.test(s), closest: () => null };
const document_ = { tagName: "DIV", isContentEditable: true, matches: () => false, closest: () => null };
const button = { tagName: "BUTTON", matches: () => false, closest: () => null };
const key = (name, target, mods = {}) => ({ key: name, target, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods,
  taken: false, preventDefault() { this.taken = true; }, stopPropagation() {}, stopImmediatePropagation() {} });

test("the lock screen and menus let a person select in their fields, and nothing else", async () => {
  for (const [file, receiver] of [["lock/OsLockScreen.js", "root"], ["overlays/OsContextMenu.js", "this.root"]]) {
    const source = await readFile(new URL(`../src/client/components/${file}`, import.meta.url), "utf8");
    const at = `${receiver}.addEventListener("selectstart", `;
    const start = source.indexOf(at);
    assert.ok(start > 0, file);
    const handler = new Function("textFieldOf", `return ${source.slice(start + at.length, source.indexOf("\n", start)).replace(/\);\s*$/u, "")}`)(textFieldOf);
    const inField = key("", input); handler(inField); assert.equal(inField.taken, false, `${file}: in a field`);
    const outside = key("", { tagName: "DIV" }); handler(outside); assert.equal(outside.taken, true, `${file}: elsewhere`);
  }
});

test("a hotkey on Ctrl+Z leaves undo to a text field and works elsewhere", () => {
  const before = globalThis.document; globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const keys = new HotkeyManager({ appClient: { Logger: class { warn() {} info() {} debug() {} error() {} } } });
    let undone = 0;
    keys.register("undo", { key: "z", ctrlKey: true }, "", () => { undone += 1; });
    keys._onKeyDown(key("z", input, { ctrlKey: true })); assert.equal(undone, 0);
    keys._onKeyDown(key("z", button, { ctrlKey: true })); assert.equal(undone, 1);
  } finally { globalThis.document = before; }
});

test("Office's copy, undo and select all act on the document, never on a text box around it", () => {
  const run = [];
  const office = new OfficeShortcutManager({ commands: { execute: async (id) => run.push(id) }, selectTabByIndex() {} });
  for (const name of ["a", "c", "v", "x", "z", "y"]) {
    const event = key(name, input, { ctrlKey: true }); office.handleKeyDown(event); assert.equal(event.taken, false, `Ctrl+${name}`);
  }
  assert.deepEqual(run, []);
  office.handleKeyDown(key("z", document_, { ctrlKey: true })); assert.equal(run.length, 1, "in the document");
  office.handleKeyDown(key("s", input, { ctrlKey: true })); assert.equal(run.length, 2, "Ctrl+S from a text box still saves");
});

test("the launcher changes the category with Left and Right only from an empty search without modifiers", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");
  const rule = /const choosesCategory = (.*);/u.exec(source)?.[1];
  assert.ok(rule, "the rule");
  const chooses = new Function("fieldOwnsKey", "e", "searchInput", `return ${rule}`);
  assert.equal(chooses(fieldOwnsKey, key("ArrowLeft", input), { value: "" }), true);
  assert.equal(chooses(fieldOwnsKey, key("ArrowLeft", input), { value: "mail" }), false);
  assert.equal(chooses(fieldOwnsKey, key("ArrowLeft", input, { ctrlKey: true, shiftKey: true }), { value: "" }), false);
  assert.equal(chooses(fieldOwnsKey, key("ArrowLeft", button), { value: "mail" }), true);
});
