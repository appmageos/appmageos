// Language & Region: the keyboard layouts with their variants, their order, the switch key, and a failed save.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { KeyboardLayoutsSection } from "../src/client/components/panels/KeyboardLayoutsSection.js";

const ALL = [{ code: "us", name: "English (US)", variants: [] }, { code: "in", name: "Indian", variants: [{ code: "tam", name: "Tamil (InScript)" }] }, { code: "ru", name: "Russian", variants: [] }];

async function section(save) {
  const calls = [];
  let changed = 0;
  const shell = { t: (key, values) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values[name]), changed: () => { changed += 1; }, rpc: async (method, params) => {
    calls.push({ method, params });
    if (method.endsWith("getKeyboardState")) return { layout: "in", variant: "tam", layouts: [{ layout: "in", variant: "tam" }, { layout: "us", variant: "" }], switchKey: "super-space", layoutsList: ALL };
    return save(params);
  } };
  const one = new KeyboardLayoutsSection({ shell, panel: { log: { warn() {} } } });
  await one.load();
  const picks = {};
  one.host = { innerHTML: "", querySelector: (selector) => picks[selector] || null };
  one.draw();
  return { one, calls, picks, changes: () => changed };
}

test("a save keeps the variant, the order and the key", async () => {
  const { one, calls, picks, changes } = await section(async (params) => params);
  assert.match(one.host.innerHTML, /Tamil \(InScript\)/u);
  picks["#keyboard-layout-add-select"] = { value: "ru" };
  one.act("add");
  one.act("up", 2);
  assert.equal(changes(), 2);
  await one.save();
  assert.deepEqual(calls.at(-1), { method: "OSConfigurationRpc.setKeyboardLayouts", params: { layouts: [{ layout: "in", variant: "tam" }, { layout: "ru", variant: "" }, { layout: "us", variant: "" }], switchKey: "super-space" } });
  const count = calls.length;
  await one.save();
  assert.equal(calls.length, count, "another setting of the page does not save the keyboards again");
});

test("the last layout cannot be removed, and what was added for a-z shows after the save", async () => {
  const { one } = await section(async () => ({ layouts: [{ layout: "in", variant: "tam" }, { layout: "us", variant: "" }], switchKey: "super-space" }));
  one.act("remove", 1);
  one.act("remove", 0);
  assert.equal(one.state.layouts.length, 1);
  await one.save();
  assert.match(one.host.innerHTML, /English \(US\)/u);
});

test("a failed save is said in plain words", async () => {
  const { one } = await section(async () => { throw Object.assign(new Error("EACCES: /home/x"), { code: "KEYBOARD_NOT_SAVED" }); });
  one.act("remove", 1);
  await assert.rejects(one.save(), { message: "The keyboard layouts could not be saved. Try again." });
});

test("the page saves the added layout, also when a new language draws it again meanwhile", async () => {
  const select = { value: "en" };
  ownGlobals({ localStorage: { getItem: () => null, setItem() {} }, document: { querySelector: () => select, documentElement: { setAttribute() {} } }, window: { dispatchEvent() {} } });
  const { default: LanguagePanel } = await import("../src/client/components/panels/LanguagePanel.js");
  const panel = new LanguagePanel(), calls = [];
  const shell = { log: { warn() {}, info() {} }, t: (key) => key, changed() {}, appClient: { tx: { getAvailableLanguages: () => [{ code: "en", name: "English" }, { code: "es", name: "Español" }], getCurrentLanguage: () => "en",
    setLanguage: () => panel.render(shell, {}) } },
  rpc: async (method, params) => { calls.push({ method, params }); return method.endsWith("getKeyboardState") ? { layouts: [{ layout: "us", variant: "" }], switchKey: "", layoutsList: ALL } : method.endsWith("setKeyboardLayouts") ? params : {}; } };
  for (const language of ["en", "es"]) {
    calls.length = 0;
    select.value = "en";
    await panel.render(shell, {});
    panel.keyboards.host = { innerHTML: "", querySelector: (selector) => (selector === "#keyboard-layout-add-select" ? { value: "ru" } : null) };
    panel.keyboards.act("add");
    select.value = language;
    await panel.save(shell);
    assert.deepEqual(calls.filter((call) => call.method.endsWith("setKeyboardLayouts")).map((call) => call.params.layouts), [[{ layout: "us", variant: "" }, { layout: "ru", variant: "" }]], language);
    assert.equal(calls.some((call) => call.params?.key === "language"), language === "es", "the language is saved only when it was changed");
  }
});

test("nothing is chosen to add until a layout is picked", async () => {
  const { one, picks } = await section(async (params) => params);
  assert.match(one.host.innerHTML, /<option value="">Choose…<\/option>/u);
  const add = picks['[data-keyboard-action="add"]'] = {};
  picks["#keyboard-layout-add-select"] = { value: "" };
  picks["#keyboard-layout-add-variant"] = {};
  one.drawVariants();
  assert.equal(add.disabled, true);
  picks["#keyboard-layout-add-select"].value = "ru";
  one.drawVariants();
  assert.equal(add.disabled, false);
});
