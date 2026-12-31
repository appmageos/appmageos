// What a person presses becomes the name of that physical key, whatever the keyboard layout types with it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { KEY_OF_CODE, appMenuKeys, desktopPageShortcuts, isSuperKey, keysOf, normalizeShortcut, ShortcutRecorder, sameKeys, shortcutProblem } from "../src/client/core/ShortcutKeys.js";
import { SHORTCUT_LABELS } from "../src/client/core/ShortcutNames.js";
import { GLOBAL_SHORTCUTS, PLUGIN_DEFAULTS, bindingName, currentValue, readIni } from "../src/server/desktop/GlobalShortcuts.js";
import { bindingTakesTextKey } from "../src/client/core/TextFieldKeys.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const press = (code, key, mods = {}) => new ShortcutRecorder().keydown({ code, key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

test("the same key gives the same shortcut in every layout, with and without Shift", () => {
  for (const key of ["e", "у", "ث", "E", "."]) assert.equal(press("KeyE", key, { metaKey: true }).shortcut, "<super> KEY_E", key);
  assert.equal(press("Slash", "?", { metaKey: true, shiftKey: true }).shortcut, "<shift> <super> KEY_SLASH");
  assert.equal(press("ArrowLeft", "ArrowLeft", { ctrlKey: true, altKey: true }).shortcut, "<ctrl> <alt> KEY_LEFT");
  assert.equal(press("PrintScreen", "PrintScreen").shortcut, "KEY_SYSRQ");
  assert.deepEqual(press("MetaLeft", "Meta", { metaKey: true }), { waiting: true });
  assert.deepEqual(press("OSLeft", "Meta", { metaKey: true }), { waiting: true });
  assert.deepEqual(press("Unidentified", "BrightnessUp"), { unknown: true });
});

test("Super counts while it is held, although our WebKit never sets metaKey for it", () => {
  const recorder = new ShortcutRecorder();
  const plain = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  recorder.keydown({ code: "OSLeft", key: "Super", ...plain });
  assert.equal(recorder.keydown({ code: "KeyE", key: "e", ...plain }).shortcut, "<super> KEY_E");
  recorder.keyup({ code: "OSLeft" });
  assert.equal(recorder.keydown({ code: "KeyE", key: "e", ...plain }).shortcut, "KEY_E");
});

test("every key that can be recorded reads back as itself, from its name on screen as well", () => {
  const shown = new Map();
  for (const name of new Set(Object.values(KEY_OF_CODE))) {
    const shortcut = `<super> KEY_${name}`;
    assert.equal(normalizeShortcut(shortcut), shortcut);
    const keys = keysOf(shortcut);
    assert.ok(keys && !shown.has(keys), `${name} and ${shown.get(keys)} both read "${keys}"`);
    shown.set(keys, name);
    assert.equal(normalizeShortcut(keys), shortcut, keys);
  }
});

test("shortcuts compare by their keys, not by their text", () => {
  assert.ok(sameKeys("<shift><super> KEY_E", "<super> <shift> KEY_E | swipe up 3"));
  assert.ok(!sameKeys("<super> KEY_E", "<super> <shift> KEY_E"));
  assert.ok(!sameKeys("none", "none"));
  assert.equal(normalizeShortcut("Win+Shift+e"), "<shift> <super> KEY_E");
  for (const wrong of ["", null, "Super", "Super +", "Hyper + E", "<hyper> KEY_E", "<super> KEY_E KEY_F", "<super> BTN_LEFT"]) assert.equal(normalizeShortcut(wrong), null, String(wrong));
});

test("a shortcut nobody could type around is refused before it is saved", () => {
  const code = (shortcut, now) => shortcutProblem(shortcut, now)?.code ?? null;
  assert.equal(code("KEY_ESC"), "text");
  assert.equal(code("<shift> KEY_A"), "text");
  assert.equal(code("KEY_F9"), null);
  assert.equal(code("<super> KEY_M", { id: "app_menu" }), "app");
  assert.equal(code("<super> KEY_KBDILLUMUP"), "invalid");
  assert.equal(code("<ctrl> <alt> KEY_F2"), "system");
  assert.equal(code("<ctrl> <alt> <shift> KEY_F2"), null);
  assert.equal(shortcutProblem("<super> KEY_E", { id: "lock", used: [{ id: "files", value: "<super> KEY_E" }] }).by.id, "files");
  assert.equal(code("<super> KEY_E", { id: "files", used: [{ id: "files", value: "<super> KEY_E" }] }), null);
});

test("every shortcut Settings offers exists in the shipped file or a plugin, is valid and has a translated name", async () => {
  const ini = readIni(await readFile(path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8"));
  for (const [id, where] of Object.entries(GLOBAL_SHORTCUTS)) {
    assert.ok(SHORTCUT_LABELS[bindingName(id)], `${id} has a name`);
    if (where.section === "core" || where.section === "grid") continue; // Wayfire's own metadata, checked in the compositor test
    const value = currentValue(ini, id);
    assert.equal(normalizeShortcut(value.split("|")[0].trim()) && !bindingTakesTextKey(value), true, `${id}: ${value}`);
  }
});

test("the keys our compositor plugins bind in code are the ones conflicts are checked against", async () => {
  const src = path.join(ROOT, "subsystems/wayfire-remote/src");
  const found = {};
  for (const file of await readdir(src, { recursive: true })) {
    if (!file.endsWith(".cpp")) continue;
    for (const [, plugin, option, value] of (await readFile(path.join(src, file), "utf8")).matchAll(/activator\("([\w-]+)\/(\w+)",\s*"([^"]+)"\)/gu)) (found[plugin] ||= {})[option] = value;
  }
  assert.deepEqual(found, structuredClone(PLUGIN_DEFAULTS));
});

test("the desktop page gives up the old keys of a changed shortcut", () => {
  const desktopShortcuts = { closeOverlay: ["Escape"], closeWindow: ["Alt+F4"], switchNext: ["Alt+Tab"] };
  assert.deepEqual(desktopPageShortcuts({ desktopShortcuts, bindings: { close_window: "<super> KEY_J" } }), { ...desktopShortcuts, closeWindow: [] });
  assert.deepEqual(desktopPageShortcuts({ desktopShortcuts }), desktopShortcuts);
});

test("pages wait for no shortcut with Super, which WebKitGTK never reports, and know the Super key by its own name", async () => {
  assert.ok(isSuperKey({ code: "OSLeft", key: "Super" }), "as our WebKitGTK sends it");
  assert.ok(isSuperKey({ code: "MetaRight", key: "Meta" }));
  assert.ok(!isSuperKey({ code: "KeyS", key: "s", metaKey: true }));
  const { superKeyProblems } = await import("../../../../../scripts/check-text-field-keys.mjs");
  for (const bad of [`if (e.metaKey && e.key >= "1") go();`, `hotkeys.register("x", { key: "a", metaKey: true });`, `const KEYS = { lock: ["Meta+L"] };`, `if (event.metaKey) go();`])
    assert.equal(superKeyProblems(bad).length, 1, bad);
  for (const good of [`if ((e.ctrlKey || e.metaKey) && e.key === "f") find();`, `if (!e.metaKey && e.key.length === 1) type();`, `const held = event.metaKey === wanted;`])
    assert.deepEqual(superKeyProblems(good), [], good);
  const { desktopShortcuts } = JSON.parse(await readFile(new URL("../src/server/defaults/keyboard.json", import.meta.url), "utf8"));
  assert.ok(!JSON.stringify(desktopShortcuts).includes("Meta"));
});

test("the app menu key is passed on the way apps compare keys", () => {
  assert.equal(appMenuKeys("<alt> KEY_M"), "Alt+M");
  assert.equal(appMenuKeys("<ctrl> <alt> KEY_LEFT"), "Ctrl+Alt+ArrowLeft");
  assert.equal(appMenuKeys("<super> KEY_SPACE"), "Meta+Space");
  assert.equal(appMenuKeys("<alt> KEY_COMMA"), "Alt+,");
});

const FRENCH = { KeyQ: "a", KeyA: "q", KeyW: "z", KeyZ: "w", KeyM: ",", Semicolon: "m", Comma: ";", Period: ":", Slash: "!", Quote: "ù", Minus: ")", BracketLeft: "^", BracketRight: "$", Backslash: "*", Backquote: "²" };
const GERMAN = { KeyY: "z", KeyZ: "y", Semicolon: "ö", Quote: "ä", BracketLeft: "ü", BracketRight: "+", Minus: "ß", Equal: "´", Backslash: "#", Slash: "-", Backquote: "^" };

test("a shortcut is named by what is printed on the person's keyboard, and the name reads back as the same key", () => {
  assert.equal(keysOf("<super> KEY_Q", FRENCH), "Super + A");
  assert.equal(keysOf("<super> KEY_1", FRENCH), "Super + 1", "the digit row keeps its digits");
  assert.equal(keysOf("<ctrl> KEY_MINUS", GERMAN), "Ctrl + ß");
  assert.equal(keysOf("<super> KEY_LEFT", FRENCH), "Super + Left");
  for (const letters of [FRENCH, GERMAN]) {
    const shown = new Map();
    for (const name of new Set(Object.values(KEY_OF_CODE))) {
      const shortcut = `<super> KEY_${name}`, keys = keysOf(shortcut, letters);
      assert.ok(!shown.has(keys), `${name} and ${shown.get(keys)} both read "${keys}"`);
      shown.set(keys, name);
      assert.equal(normalizeShortcut(keys, letters), shortcut, keys);
      assert.equal(normalizeShortcut(shortcut, letters), shortcut, "a stored key is never moved");
    }
  }
});

test("a written name that is on no key, or on two, is refused instead of guessed", () => {
  assert.equal(normalizeShortcut("Super + /", FRENCH), null);
  assert.equal(normalizeShortcut("Super + /"), "<super> KEY_SLASH");
  assert.equal(normalizeShortcut("Super + m", { Semicolon: "m" }), null, "M is still on its US key too");
  assert.equal(normalizeShortcut("Super + Shift + z", GERMAN), "<shift> <super> KEY_Y");
  assert.equal(normalizeShortcut("Super + ArrowLeft", GERMAN), "<super> KEY_LEFT");
});

test("the app menu key is the character the key types", () => {
  assert.equal(appMenuKeys("<alt> KEY_SEMICOLON", FRENCH), "Alt+M");
  assert.equal(appMenuKeys("<alt> KEY_Y", GERMAN), "Alt+Z");
  assert.equal(appMenuKeys("<alt> KEY_LEFT", GERMAN), "Alt+ArrowLeft");
});
