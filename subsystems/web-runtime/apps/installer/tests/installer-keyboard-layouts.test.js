// TASK-897: the installer offers every keyboard layout of the system (with its variants) and every
// language the OS is translated into, applies a pick at once (the password fields use it), and
// hands the layout and variant to the install.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument, MiniEvent } from "./helpers/mini-dom.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { languageList, keyboardList, keyboardLabel, localeFor, KEYBOARDS } from "../src/client/components/BeforeYouStart.js";

const LAYOUTS = [
  { code: "de", name: "German", variants: [{ code: "nodeadkeys", name: "German (no dead keys)" }, { code: "neo", name: "German (Neo 2)" }] },
  { code: "us", name: "English (US)", variants: [{ code: "intl", name: "English (US, intl., with dead keys)" }] },
  { code: "gb", name: "English (UK)", variants: [] },
  { code: "in", name: "Indian", variants: [{ code: "tam", name: "Tamil (InScript)" }] },
  { code: "fr", name: "French", variants: [] },
  { code: "br", name: "Portuguese (Brazil)", variants: [] },
  { code: "ru", name: "Russian", variants: [] },
  { code: "kr", name: "Korean", variants: [] },
  { code: "th", name: "Thai", variants: [] },
  { code: "ua", name: "Ukrainian", variants: [] },
];

async function setup(t, { rpc } = {}) {
  const saved = { document: globalThis.document, window: globalThis.window, FormData: globalThis.FormData, getComputedStyle: globalThis.getComputedStyle, localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage") };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  globalThis.window = Object.assign(new EventTarget(), { addEventListener() {}, removeEventListener() {} });
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  const kept = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: k => kept.delete(k) } });
  globalThis.FormData = class { constructor(form) { this.m = new Map((form?.elements || []).filter(e => e.name).map(e => [e.name, e.value])); } get(k) { return this.m.get(k) ?? null; } };
  const { OsInstallerApp } = await import("../src/client/components/OsInstallerApp.js");
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  const doc = new MiniDocument();
  globalThis.document = doc;
  const host = doc.createElement("div");
  host.parentNode = doc.body; doc.body.children.push(host);
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = host;
  app.calls = [];
  app.rpc = async (method, params) => { app.calls.push({ method, params }); return rpc ? rpc(method, params) : true; };
  app.status = { available: true, portableSetupAvailable: false };
  app.view = "language";
  t.after(() => {
    try { app.destroy(); } catch { /* already gone */ }
    if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
    Object.assign(globalThis, { document: saved.document, window: saved.window, FormData: saved.FormData, getComputedStyle: saved.getComputedStyle });
    if (saved.localStorage) Object.defineProperty(globalThis, "localStorage", saved.localStorage); else delete globalThis.localStorage;
  });
  return { app, host };
}

const options = (select) => select.querySelectorAll("option").map(o => o.getAttribute("value"));
const change = (select, value) => { select.value = value; select.dispatchEvent(new MiniEvent("change")); };
const saved = (app) => app.calls.filter(c => c.method === "OSConfigurationRpc.saveSettings" && c.params.name === "keyboard-layout").map(c => c.params.settings);

test("the keyboard list is the system's full list, named in the chosen language", async t => {
  const { app, host } = await setup(t, { rpc: (method, params) => (method === "OSConfigurationRpc.getKeyboardState" ? { layout: "us", variant: "", layoutsList: LAYOUTS, language: params.language } : true) });
  app.profile.language = "es_ES.UTF-8";
  assert.equal(await app.loadKeyboards(), true);
  assert.deepEqual(app.calls.find(c => c.method === "OSConfigurationRpc.getKeyboardState").params, { language: "es" }, "names in the page's language");
  app.render();
  const layouts = options(host.querySelector("#installer-keyboard-select"));
  assert.equal(layouts.length, LAYOUTS.length);
  assert.ok(layouts.length > KEYBOARDS.length, "more than the old short list");
  assert.ok(layouts.includes("ua") && layouts.includes("th"));
  assert.equal(await app.loadKeyboards(), false, "read once per language");
});

test("picking a layout applies it at once, and its variants are offered; a variant applies too", async t => {
  const { app, host } = await setup(t);
  app.keyboards = LAYOUTS; app.keyboardsLanguage = "en";
  app.render();
  assert.equal(host.querySelector("#installer-keyboard-variant-select") === null, false, "us has variants");
  change(host.querySelector("#installer-keyboard-select"), "gb");
  assert.deepEqual(saved(app).at(-1), { layout: "gb" }, "the live session gets the layout before the next key press");
  assert.equal(host.querySelector("#installer-keyboard-variant-select"), null, "gb has no variants");
  change(host.querySelector("#installer-keyboard-select"), "de");
  const variant = host.querySelector("#installer-keyboard-variant-select");
  assert.deepEqual(options(variant), ["", "nodeadkeys", "neo"], "the layout's own first, then its variants");
  change(variant, "nodeadkeys");
  assert.deepEqual(saved(app).at(-1), { layout: "de", variant: "nodeadkeys" });
  assert.equal(app.profile.keyboardVariant, "nodeadkeys");
  change(host.querySelector("#installer-keyboard-select"), "fr");
  assert.equal(app.profile.keyboardVariant, "", "a new layout starts with its own variant");
  assert.deepEqual(saved(app).at(-1), { layout: "fr" });
});

test("the layout and variant go into the install and show on Review", async t => {
  const { app } = await setup(t);
  app.keyboards = LAYOUTS;
  Object.assign(app.profile, { keyboard: "in", keyboardVariant: "tam" });
  assert.equal(app.planProfile().keyboardVariant, "tam");
  assert.equal(keyboardLabel("in", "tam", app.keyboardChoices()), "Tamil (InScript)");
  assert.equal(keyboardLabel("in", "", app.keyboardChoices()), "Indian");
});

test("without the system's list the short list is offered, never an empty picker", () => {
  assert.equal(keyboardList(null).length, KEYBOARDS.length);
  assert.equal(keyboardList([]).length, KEYBOARDS.length);
  assert.equal(keyboardList(LAYOUTS).length, LAYOUTS.length);
});

test("the languages are the OS's translated languages, each with a locale the system has", () => {
  const translated = [{ code: "en", name: "English" }, { code: "es", name: "Español" }, { code: "fr", name: "Français" }, { code: "pt", name: "Português" }, { code: "xx", name: "None" }];
  const generated = ["en_US.UTF-8", "es_ES.UTF-8", "fr_FR.UTF-8", "pt_BR.UTF-8"];
  const list = languageList(translated, generated);
  assert.deepEqual(list.map(l => [l.code, l.locale]), [["en", "en_US.UTF-8"], ["es", "es_ES.UTF-8"], ["fr", "fr_FR.UTF-8"], ["pt", "pt_BR.UTF-8"]],
    "xx has no locale on this system and is left out");
  assert.equal(list.find(l => l.code === "fr").label(), "Français");
  assert.equal(localeFor("pt", list), "pt_BR.UTF-8");
  assert.deepEqual(languageList(null, null).map(l => l.code), ["en", "es", "ar", "ta", "hi"], "unknown: the five UI languages");
});

test("a keyboard that could not be turned on is said, on the account step too, until Try again works (INST-3)", async t => {
  let works = false;
  const { app, host } = await setup(t, { rpc: (method) => {
    if (method === "OSConfigurationRpc.getActiveKeyboard") return { layouts: [{ name: "English (US)", layout: "us" }], index: 0 };
    // The save itself answers well also when the compositor never got the layout.
    if (method === "OSConfigurationRpc.switchKeyboardLayout" && !works) throw Object.assign(new Error("ENOSPC: /home/x"), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
    return true;
  } });
  app.keyboards = LAYOUTS; app.keyboardsLanguage = "en";
  app.render();
  const problem = () => host.querySelector("[data-installer-keyboard-problem]").textContent;
  assert.equal(problem(), "");
  change(host.querySelector("#installer-keyboard-select"), "fr");
  await app.keyboardApplied;
  assert.match(problem(), /This keyboard could not be turned on\./);
  assert.doesNotMatch(problem(), /ENOSPC|KEYBOARD_/);
  app.view = "who"; app.render();
  assert.match(problem(), /could not be turned on/, "where the password is typed");
  works = true;
  host.querySelector("[data-keyboard-retry]").click();
  await app.keyboardApplied;
  assert.equal(problem(), "");
  assert.deepEqual(app.calls.filter(c => c.method === "OSConfigurationRpc.switchKeyboardLayout").at(-1).params, { layout: "fr" });
});

test("only the last picked keyboard's answer counts", async t => {
  const { app, host } = await setup(t, { rpc: async (method, params) => {
    if (method !== "OSConfigurationRpc.switchKeyboardLayout") return true;
    if (params.layout === "ru") { await new Promise(done => setTimeout(done, 30)); throw Object.assign(new Error("late"), { code: "KEYBOARD_NOT_CHANGED" }); }
    return true;
  } });
  app.keyboards = LAYOUTS; app.keyboardsLanguage = "en";
  app.render();
  change(host.querySelector("#installer-keyboard-select"), "ru");
  const first = app.keyboardApplied;
  change(host.querySelector("#installer-keyboard-select"), "gb");
  await Promise.all([first, app.keyboardApplied]);
  assert.equal(app.keyboardProblem, null);
});

test("the short list names what each layout types: 'in' is Devanagari, not English (INST-4)", () => {
  assert.equal(keyboardLabel("in", "", keyboardList(null)), "Indian (Devanagari)");
});
