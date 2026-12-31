// The keys of a text field reach the field: Ctrl+A, Ctrl+Shift+Left and the others were taken by a
// compositor binding, app-wide hotkeys and container key handlers. One rule (TextFieldKeys.js), one check
// (scripts/check-text-field-keys.mjs). Real key presses in WebKit: tests/browser/text-field-keys/run.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { bindingTakesTextKey, fieldOwnsKey, textFieldOf } from "../src/client/core/TextFieldKeys.js";
import { bindingProblems, keyHandlerProblems, nativeShortcutProblems, quotedBindingProblems } from "../../../../../scripts/check-text-field-keys.mjs";
import KeyboardShortcuts from "../src/server/helpers/os-config/KeyboardShortcuts.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const input = { tagName: "INPUT", type: "text" };
const area = { tagName: "TEXTAREA" };
const press = (chord, target = input, extra = {}) => {
  const parts = chord.split("+");
  const key = parts.pop();
  return { key, target, ctrlKey: parts.includes("Ctrl"), shiftKey: parts.includes("Shift"), altKey: parts.includes("Alt"), metaKey: parts.includes("Super"), ...extra };
};

test("every usual text editing key belongs to the field", () => {
  for (const chord of ["Ctrl+a", "Ctrl+c", "Ctrl+x", "Ctrl+v", "Ctrl+z", "Ctrl+y", "Ctrl+Shift+Z", "Ctrl+Shift+V", "ArrowLeft", "Ctrl+ArrowLeft", "Ctrl+ArrowRight",
    "Shift+ArrowLeft", "Ctrl+Shift+ArrowLeft", "Ctrl+Shift+ArrowRight", "Home", "End", "Shift+Home", "Shift+End", "Ctrl+Home", "Backspace", "Delete",
    "Ctrl+Backspace", "Ctrl+Delete", "Shift+Insert", "a", " ", "7", "#"]) assert.equal(fieldOwnsKey(press(chord)), true, chord);
});

test("an app keeps its own keys while a person types", () => {
  for (const chord of ["Escape", "Tab", "Enter", "F5", "ArrowDown", "Ctrl+s", "Ctrl+f", "Ctrl+Tab", "Alt+ArrowLeft", "Super+ArrowLeft"]) assert.equal(fieldOwnsKey(press(chord)), false, chord);
  assert.equal(fieldOwnsKey(press("ArrowDown", area)), true, "a field with lines moves up and down");
  assert.equal(fieldOwnsKey(press("Enter", area)), true);
});

test("a field is found inside a shadow root and an editor; a checkbox and a button are not one", () => {
  assert.equal(textFieldOf({ target: { tagName: "X-APP" }, composedPath: () => [input] }), input);
  assert.ok(textFieldOf({ target: { tagName: "SPAN", isContentEditable: true } }));
  for (const target of [{ tagName: "INPUT", type: "checkbox" }, { tagName: "INPUT", type: "range" }, { tagName: "BUTTON" }, null]) assert.equal(fieldOwnsKey(press("Home", target)), false);
});

test("a read-only field keeps selecting and copying, not typing", () => {
  const target = { ...input, readOnly: true };
  for (const chord of ["Ctrl+a", "Ctrl+c", "Shift+End"]) assert.equal(fieldOwnsKey(press(chord, target)), true, chord);
  for (const chord of ["x", "Ctrl+v", "Delete"]) assert.equal(fieldOwnsKey(press(chord, target)), false, chord);
});

test("characters typed with AltGr belong to the field", () => {
  assert.equal(fieldOwnsKey(press("Ctrl+Alt+@", input, { getModifierState: (name) => name === "AltGraph" })), true);
});

test("a compositor binding on a text key is recognised", () => {
  for (const binding of ["<ctrl> <shift> KEY_RIGHT", "<ctrl> KEY_A", "KEY_HOME", "<shift> KEY_LEFT", "<super> KEY_W | <ctrl> KEY_Z", "KEY_B"]) assert.equal(bindingTakesTextKey(binding), true, binding);
  for (const binding of ["<super> <alt> KEY_RIGHT", "<ctrl> <alt> KEY_LEFT", "KEY_SYSRQ", "KEY_VOLUMEUP", "<super> KEY_A", "none", "<super> BTN_LEFT"]) assert.equal(bindingTakesTextKey(binding), false, binding);
});

test("the shipped compositor bindings take no text key", async () => {
  for (const file of ["mkosi.extra/etc/skel/.config/wayfire.ini", "mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini"]) {
    const ini = await readFile(path.join(ROOT, file), "utf8");
    assert.deepEqual(bindingProblems(ini), [], file);
    assert.match(ini, /^binding_media_seek_fwd = <super> <alt> KEY_RIGHT$/mu);
  }
  assert.equal(bindingProblems("[command]\nbinding_x = <ctrl> <shift> KEY_LEFT\n# binding_y = KEY_A").length, 1);
  assert.equal(quotedBindingProblems('const a = { x: "<ctrl> <shift> KEY_LEFT", y: "<super> KEY_LEFT" };').length, 1);
});

const OLD_INI = "[command]\nbinding_media_seek_fwd = <ctrl> <shift> KEY_RIGHT\ncommand_media_seek_fwd = seek 10\nbinding_media_seek_back = <ctrl><shift> KEY_LEFT\nbinding_mine = <ctrl> <shift> KEY_UP\n";

// What every login runs before Wayfire reads the file.
async function login(ini) {
  const home = await mkdtemp(path.join(os.tmpdir(), "text-keys-login-"));
  try {
    await mkdir(path.join(home, ".config"));
    const file = path.join(home, ".config/wayfire.ini");
    await writeFile(file, ini);
    await promisify(execFile)("bash", [path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare")],
      { env: { ...process.env, HOME: home, APPMAGE_WAYFIRE_SKEL: path.join(home, "none"), APPMAGE_KEYBOARD_HELPER: "/dev/null" } });
    return await readFile(file, "utf8");
  } finally { await rm(home, { recursive: true, force: true }); }
}

test("an existing account's file has the new seek keys before Wayfire reads it, and keeps the person's own choices", async () => {
  const moved = await login(OLD_INI);
  assert.match(moved, /^binding_media_seek_fwd = <super> <alt> KEY_RIGHT$/mu);
  assert.match(moved, /^binding_media_seek_back = <super> <alt> KEY_LEFT$/mu);
  assert.match(moved, /^command_media_seek_fwd = seek 10$/mu);
  assert.match(moved, /^binding_mine = <ctrl> <shift> KEY_UP$/mu);
  assert.equal(await login(moved), moved);
  assert.match(await login(`${OLD_INI}binding_other = <super> <alt> KEY_RIGHT\n`), /^binding_media_seek_fwd = none$/mu, "the new keys are taken");
  const own = "[command]\nbinding_media_seek_fwd = <super> KEY_F9\n";
  assert.equal(await login(own), own);
});

test("the session never binds a text key from the settings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "text-keys-"));
  try {
    await mkdir(path.join(home, ".config"));
    const file = path.join(home, ".config/wayfire.ini");
    await writeFile(file, `${OLD_INI}binding_files = <super> KEY_E\nbinding_terminal = <super> KEY_ENTER\n`);
    const part = Object.create(KeyboardShortcuts.prototype);
    Object.defineProperty(part, "log", { value: { info() {}, warn(message, data) { if (data?.error) assert.fail(`${message} ${data.error}`); } } });
    part.service = { getCurrentUserPath: (_user, ...parts) => path.join(home, ...parts), getCurrentUserConfigDir: () => home };
    part.shippedFile = part.metadataDir = path.join(home, "none");
    await part.onSettingsChanged({ files: "<ctrl> KEY_C", terminal: "<super> KEY_T" }, { user: { home } });
    const saved = await readFile(file, "utf8");
    assert.match(saved, /^binding_files = <super> KEY_E$/mu);
    assert.match(saved, /^binding_terminal = <super> KEY_T$/mu);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("the check reports a handler that can take a field's keys, however it is written", () => {
  for (const code of [
    "window.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 'a') { e.preventDefault(); all(); } }, true);",
    "class A { on() { this.root.addEventListener('keydown', (e) => this._onKey(e)); } _onKey(e) { if (e.key === 'Home') { e.preventDefault(); } } }",
    "class A { on() { this._b = this._onKey.bind(this); document.addEventListener('keydown', this._b); } _onKey(e) { const m = { ArrowLeft: -1 }[e.key]; if (m) e.stopPropagation(); } }",
    "document.addEventListener('keydown', (e) => { if (e.key.length === 1) { e.preventDefault(); dial(e.key); } });",
    "document.addEventListener('keydown', (e) => { const id = keymap.get(e.key); if (id) { e.preventDefault(); run(id); } });",
    "document.onkeydown = (e) => { if (e.key === 'Backspace') e.preventDefault(); };",
    "class A { on() { this.listen(window, 'keydown', (e) => { if (e.key === ' ') e.preventDefault(); }); } }",
    "root.addEventListener('selectstart', (e) => e.preventDefault());",
  ]) assert.equal(keyHandlerProblems(code).filter(([, text]) => !text.includes("controlOwnsKey")).length, 1, code);
});

test("a handler that asks, the field's own handler, other keys and a stated reason pass", () => {
  for (const code of [
    "window.addEventListener('keydown', (e) => { if (fieldOwnsKey(e)) return; if (e.key === 'Home') e.preventDefault(); });",
    "class A { on() { this.root.addEventListener('keydown', (e) => this._onKey(e)); } _onKey(e) { if (fieldOwnsKey(e)) return; if (e.key === 'Home') e.preventDefault(); } }",
    "this.searchInput.addEventListener('keydown', (e) => { if (e.key === 'Home') e.preventDefault(); });",
    "document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });",
    "document.addEventListener('keydown', (e) => { note(e.key === 'Home'); });",
    "// not-a-text-field: a drawn box\nbox.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') e.preventDefault(); });",
    "root.addEventListener('selectstart', (e) => { if (!textFieldOf(e)) e.preventDefault(); });",
    "root.removeEventListener('keydown', (e) => { if (e.key === 'Home') e.preventDefault(); });",
  ]) assert.deepEqual(keyHandlerProblems(code), [], code);
});

test("the Browser window's native shortcuts name no text key", async () => {
  const rust = await readFile(path.join(ROOT, "subsystems/web-runtime/shell/src/browser.rs"), "utf8");
  assert.deepEqual(nativeShortcutProblems(rust), []);
  const start = rust.indexOf("fn chrome_shortcut_script");
  const arm = /"t"(?: \| "T")? =>/u.exec(rust.slice(start));
  assert.ok(arm, "a Ctrl+T arm to replace");
  const at = start + arm.index;
  assert.equal(nativeShortcutProblems(`${rust.slice(0, at)}"a" =>${rust.slice(at + arm[0].length)}`).length, 1);
});
