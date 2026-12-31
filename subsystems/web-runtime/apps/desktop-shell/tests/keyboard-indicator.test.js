// The keyboard layout indicator: in the panel, on the login and lock screens and beside a passphrase.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { KeyboardLayoutButton } from "@appmage/app-sdk/component";
import { MiniDocument } from "../../installer/tests/helpers/mini-dom.js";

const TWO = { layouts: [{ name: "English (US)", short: "en", layout: "us", variant: "", latin: true }, { name: "Tamil (InScript)", short: "ta", layout: "in", variant: "tam", latin: false }], index: 0, latinKeys: {} };

async function button(t, options = {}, answers = {}) {
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = new MiniDocument();
  globalThis.window = Object.assign(new EventTarget(), {});
  t.after(() => Object.assign(globalThis, saved));
  const calls = [], handlers = new Map();
  const socket = { on: (name, run) => handlers.set(name, run), off: (name) => handlers.delete(name) };
  const one = new KeyboardLayoutButton({ appClient: { socket, events: null }, ...options });
  one.applyStyles = () => {};
  one.t = (key, values) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  let state = answers.state === undefined ? TWO : answers.state;
  one.rpc = async (method, params) => {
    calls.push([method, params]);
    if (answers.fail && method.endsWith("switchKeyboardLayout")) throw Object.assign(new Error("no"), { code: "KEYBOARD_NOT_CHANGED" });
    if (method.endsWith("switchKeyboardLayout")) state = { ...state, index: params.index ?? (state.index + 1) % state.layouts.length };
    return state;
  };
  const element = one.render();
  await new Promise((done) => setTimeout(done, 0));
  return { one, element, calls, handlers, set: (next) => { state = next; } };
}

test("it shows the active layout, and a click goes to the next one", async (t) => {
  let back = 0;
  const { one, element, calls } = await button(t, { returnFocus: () => { back += 1; } });
  assert.equal(element.hidden, false);
  assert.equal(one.labelEl.textContent, "en");
  await one.press();
  assert.deepEqual(calls.at(-1), ["OSConfigurationRpc.switchKeyboardLayout", { next: true, language: "en" }]);
  assert.equal(one.labelEl.textContent, "ta");
  assert.match(one.buttonEl.getAttribute("aria-label"), /Tamil \(InScript\)/u);
  assert.equal(back, 1, "the typing position goes back to the field");
});

test("the switch key pressed anywhere shows here", async (t) => {
  const { one, handlers, set } = await button(t);
  set({ ...TWO, index: 1 });
  await handlers.get("keyboard-layout-changed")();
  assert.equal(one.labelEl.textContent, "ta");
  one.destroy();
  assert.equal(handlers.size, 0);
});

test("hidden with one layout and when the compositor cannot say; the login screen shows one layout too", async (t) => {
  const single = { ...TWO, layouts: TWO.layouts.slice(0, 1) };
  assert.equal((await button(t, {}, { state: single })).element.hidden, true);
  assert.equal((await button(t, {}, { state: { layouts: [], index: 0 } })).element.hidden, true);
  assert.equal((await button(t, { addsLayouts: true }, { state: single })).element.hidden, false);
});

test("a switch that failed says so and keeps the shown layout", async (t) => {
  const { one } = await button(t, {}, { fail: true });
  await one.press();
  assert.equal(one.labelEl.textContent, "en");
  assert.equal(one.buttonEl.title, "The keyboard layout could not be changed. Try again.");
});

test("a search on the login screen puts the layout itself before variants of others: Enter takes the first", async () => {
  const { matchingLayouts } = await import("../../system-ui-server/src/client/components/KeyboardLayoutButton.js");
  const all = [["by", "", "Belarusian"], ["by", "ru", "Russian (Belarus)"], ["kz", "kazrus", "Kazakh (with Russian)"], ["ru", "", "Russian"], ["ru", "phonetic", "Russian (phonetic)"]].map(([layout, variant, name]) => ({ layout, variant, name }));
  assert.deepEqual(matchingLayouts(all, "russ").map((entry) => entry.name), ["Russian", "Russian (Belarus)", "Russian (phonetic)", "Kazakh (with Russian)"]);
  assert.equal(matchingLayouts(all, "by")[0].name, "Belarusian");
  assert.equal(matchingLayouts(all, "").length, all.length);
});

test("every place that asks for a password has it, and the panel in every style", async () => {
  for (const file of ["login/OsLoginShell.js", "lock/OsLockScreen.js", "overlays/OsKeyringPrompt.js"]) {
    const source = await readFile(new URL(`../src/client/components/${file}`, import.meta.url), "utf8");
    assert.match(source, /new KeyboardLayoutButton\(/u, file);
    assert.match(source, /_keyboardButton\?\.destroy\(\)/u, file);
  }
  const { withSystemApplets } = await import("../src/client/components/panel/OsDesktopPanel.js");
  assert.deepEqual(withSystemApplets({ left: [], center: [], right: ["clock"] }).right.at(-2), "keyboardindicator");
});
