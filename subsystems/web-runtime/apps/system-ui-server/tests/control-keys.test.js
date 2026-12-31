// Enter and Space press the button or link that has the focus. A shortcut of the app on the same key took
// it: Enter on a focused toolbar button in Photos did nothing, Space in Camera took a picture instead.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { controlOwnsKey } from "../src/client/core/TextFieldKeys.js";
import { keyHandlerProblems } from "../../../../../scripts/check-text-field-keys.mjs";

const APPS = path.resolve(import.meta.dirname, "../..");
const element = (tagName, more = {}) => ({ tagName, getAttribute: (name) => (name === "role" ? more.role ?? null : null), ...more });
const press = (key, target, extra = {}) => ({ key, target, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra });
const CONTROLS = [element("BUTTON"), element("A", { href: "https://example.org/" }), element("SUMMARY"), element("SELECT"), element("INPUT", { type: "checkbox" }), element("DIV", { role: "button" }), element("DIV", { role: "menuitem" })];

test("a focused control owns Enter and Space, and nothing else", () => {
  for (const target of CONTROLS) {
    for (const key of ["Enter", " "]) assert.equal(controlOwnsKey(press(key, target)), true, `${target.tagName} ${key}`);
    for (const key of ["Escape", "Delete", "s"]) assert.equal(controlOwnsKey(press(key, target)), false, key);
    for (const held of ["ctrlKey", "altKey", "metaKey"]) assert.equal(controlOwnsKey(press("Enter", target, { [held]: true })), false, held);
  }
  for (const target of [element("BODY"), element("CANVAS"), element("A"), element("INPUT", { type: "text" }), element("DIV", { role: "grid" }), null]) assert.equal(controlOwnsKey(press("Enter", target)), false);
  assert.equal(controlOwnsKey({ ...press("Enter", element("X-APP")), composedPath: () => [element("BUTTON")] }), true, "inside a shadow root");
});

test("the keys that move a slider or choose a radio button are the control's; Space on a slider is the app's", () => {
  const arrows = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"], ends = ["Home", "End", "PageUp", "PageDown"];
  const owned = (target) => [...arrows, ...ends, " ", "Enter"].filter((key) => controlOwnsKey(press(key, target)));
  assert.deepEqual(owned(element("INPUT", { type: "range" })), [...arrows, ...ends]);
  assert.deepEqual(owned(element("DIV", { role: "slider" })), [...arrows, ...ends]);
  assert.deepEqual(owned(element("SELECT")), [...arrows, ...ends, " ", "Enter"]);
  assert.deepEqual(owned(element("INPUT", { type: "radio" })), [...arrows, " ", "Enter"]);
  assert.deepEqual(owned(element("BUTTON")), [" ", "Enter"]);
  assert.deepEqual(owned(element("BODY")), []);
  assert.equal(controlOwnsKey(press("ArrowLeft", element("INPUT", { type: "range" }), { shiftKey: true })), true, "a longer step is a step too");
  assert.equal(controlOwnsKey(press("ArrowLeft", element("INPUT", { type: "range" }), { altKey: true })), false);
});

async function manager() {
  let handler = null;
  const before = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, Element: globalThis.Element };
  globalThis.Element = class {};
  const page = { addEventListener(type, fn) { if (type === "keydown") handler = fn; }, removeEventListener() {}, activeElement: null, querySelector: () => null };
  globalThis.window = Object.assign(globalThis.window || {}, page);
  globalThis.document = page;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { HotkeyManager } = await import("../src/client/core/HotkeyManager.js");
  const hotkeys = new HotkeyManager({});
  return { hotkeys, send: (event) => (handler || ((e) => hotkeys._onKeyDown(e)))(event), close() { Object.assign(globalThis, before); } };
}

const sources = async () => {
  const found = [];
  for (const app of await readdir(APPS)) {
    const folder = path.join(APPS, app, "src/client");
    for (const file of await readdir(folder, { recursive: true }).catch(() => [])) {
      if (!file.endsWith(".js") || /(?:^|\/)vendors?\//u.test(file) || file.includes(".generated.")) continue;
      found.push({ app, file: path.join(folder, file), text: await readFile(path.join(folder, file), "utf8") });
    }
  }
  return found;
};

test("in every app with a shortcut on Enter or Space, the focused button gets the key", async () => {
  const apps = new Map();
  for (const { app, text } of await sources()) {
    for (const [shortcut] of text.matchAll(/\{[^{}]*\bkey:\s*["'](?:Enter| )["'][^{}]*\}/gu)) {
      if (/\b(?:ctrl|alt|meta)Key:\s*true/u.test(shortcut)) continue;
      apps.set(app, (apps.get(app) || new Set()).add(/["']Enter["']/u.test(shortcut) ? "Enter" : " "));
    }
  }
  for (const app of ["photos", "camera", "studio"]) assert.ok(apps.has(app), `${app} has such a shortcut`);
  for (const [app, keys] of apps) for (const key of keys) {
    const { hotkeys, send, close } = await manager();
    try {
      let ran = 0;
      hotkeys.register(`${app}.shortcut`, { key }, "Shortcut", () => { ran += 1; });
      for (const target of CONTROLS) {
        const event = press(key, target);
        send(event);
        assert.equal(ran, 0, `${app}: ${target.tagName}`);
        assert.equal(event.defaultPrevented, false, `${app}: ${target.tagName} is pressed`);
      }
      send(press(key, element("BODY")));
      assert.equal(ran, 1, `${app}: the shortcut works when no control has the focus`);
    } finally { close(); }
  }
});

test("a handler of an app's own that takes Enter on the document is found", () => {
  const taking = 'document.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); go(); } });';
  assert.equal(keyHandlerProblems(taking).length, 1);
  assert.equal(keyHandlerProblems(taking.replace("{ if", "{ if (controlOwnsKey(event)) return; if")).length, 0);
  assert.equal(keyHandlerProblems(taking.replace("document.add", "list.add")).length, 0, "a list has its own keys");
});
