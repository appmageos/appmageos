// Two or more keyboard layouts: what is saved, what the compositor is asked, and shortcuts in a layout without a-z.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyboardLayout, { cleanLayouts, readXkbInput } from "../src/server/helpers/os-config/KeyboardLayout.js";
import { withFileLock } from "../../user-session-server/src/runtime-kit/AtomicPersistence.js";
import { XkbRegistry, parseShortNames } from "../src/server/helpers/xkb-registry.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import AppMageCompositorService from "../src/server/services/AppMageCompositorService.js";
import { CONTROLS_CLI, keyboardList } from "../src/server/ai/commands/cli/controls.js";
import { parseShortcuts } from "../src/server/desktop/ShortcutList.js";
import { installLatinShortcutKeys, latinShortcutKey } from "../src/client/core/LatinShortcutKeys.js";

const HELPER = new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_keyboard.py", import.meta.url).pathname;
const LAYOUTS = [
  { code: "us", name: "English (US)", variants: [] }, { code: "gb", name: "English (UK)", variants: [] },
  { code: "in", name: "Indian", variants: [{ code: "tam", name: "Tamil (InScript)" }] }, { code: "ru", name: "Russian", variants: [] },
];
const SHORT = { "English (US)": "en", "English (UK)": "en", "Tamil (InScript)": "ta", "Russian": "ru" };
const registry = {
  list: async () => LAYOUTS,
  has: async (layout, variant) => LAYOUTS.some((entry) => entry.code === layout && (!variant || entry.variants.some((one) => one.code === variant))),
  named: async (name) => {
    for (const entry of LAYOUTS) {
      if (entry.name === name) return { layout: entry.code, variant: "", name, short: SHORT[name] };
      const variant = entry.variants.find((one) => one.name === name);
      if (variant) return { layout: entry.code, variant: variant.code, name, short: SHORT[name] };
    }
    return { layout: "", variant: "", name, short: name.slice(0, 2) };
  },
};

/** A compositor that holds a layout list as Wayfire does. */
function compositor(names, index = 0) {
  const state = () => ({ layouts: names.map((name) => ({ name, latin: name.startsWith("English") })), index, latinKeys: {} });
  return {
    configured: null,
    keyboard: async (request) => {
      if (request?.next) index = (index + 1) % names.length;
      if (request?.latin) index = names.findIndex((name) => name.startsWith("English"));
      if (request?.index !== undefined) index = request.index;
      return state();
    },
    async configureKeyboard(wanted) {
      this.configured = wanted;
      const variants = wanted.variant.split(",");
      names = wanted.layout.split(",").map((code, at) => { const entry = LAYOUTS.find((one) => one.code === code); return variants[at] ? entry.variants[0].name : entry.name; });
      index = 0;
    },
  };
}

async function service(t, { ini = "[core]\nplugins = a\n\n[input]\ncursor_size = 24\n", stored = {}, screen = compositor(["English (US)"]) } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "kbd-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".config"));
  const file = path.join(home, ".config", "wayfire.ini");
  await writeFile(file, ini);
  let settings = stored;
  const warnings = [];
  const config = Object.create(OSConfigurationService.prototype);
  Object.assign(config, {
    log: { info() {}, warn: (text) => warnings.push(text), error() {} },
    identity: { requireCurrentUser: () => ({ home, username: "person" }) },
    appServer: { getService: async () => screen },
    getSettings: async (name) => (name === "keyboard-layout" ? settings : { language: "en" }),
    chownToUser() {},
    saveSettings: async (_name, next) => {
      settings = next;
      await config.helpers.KeyboardLayout.onSettingsChanged(next, { user: { home } }).catch((error) => warnings.push(error.message));
    },
  });
  config.helpers = { KeyboardLayout: new KeyboardLayout(config, { registry, helper: HELPER }) };
  return { config, file, home, warnings, settings: () => settings, screen };
}

test("two layouts and the switch key reach wayfire.ini, and the answer is what is in it", async (t) => {
  const { config, file, settings } = await service(t);
  const saved = await config.setKeyboardLayouts({ layouts: [{ layout: "us" }, { layout: "in", variant: "tam" }], switchKey: "alt-shift" });
  assert.deepEqual(saved.layouts, [{ layout: "us", variant: "" }, { layout: "in", variant: "tam" }]);
  assert.equal(saved.switchKey, "alt-shift");
  const text = await readFile(file, "utf8");
  assert.deepEqual(readXkbInput(text), { layouts: saved.layouts, options: "grp:alt_shift_toggle" });
  assert.match(text, /cursor_size = 24/u);
  assert.deepEqual([settings().layout, settings().variant], ["us", ""], "older readers find the first layout");
});

test("layouts without a-z get English (US); an unknown one is refused and nothing changes", async (t) => {
  const { config, file } = await service(t);
  assert.deepEqual((await config.setKeyboardLayouts({ layouts: [{ layout: "ru" }] })).layouts.map((entry) => entry.layout), ["ru", "us"]);
  const before = await readFile(file, "utf8");
  await assert.rejects(config.setKeyboardLayouts({ layouts: [{ layout: "zz" }, { layout: "us" }] }), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
  assert.equal(await readFile(file, "utf8"), before);
});

test("a configuration that cannot be written is no success, and stays as it was", { skip: process.getuid() === 0 && "root writes anywhere" }, async (t) => {
  const { config, file, home } = await service(t, { ini: "[input]\nxkb_layout = us\n" });
  const { chmod } = await import("node:fs/promises");
  await chmod(path.join(home, ".config"), 0o500);
  try {
    await assert.rejects(config.setKeyboardLayouts({ layouts: [{ layout: "us" }, { layout: "ru" }] }), { code: "KEYBOARD_NOT_SAVED" });
  } finally { await chmod(path.join(home, ".config"), 0o700); }
  assert.equal(await readFile(file, "utf8"), "[input]\nxkb_layout = us\n");
  assert.deepEqual(await readdir(path.join(home, ".config")), ["wayfire.ini"], "no draft is left");
});

test("a shortcut saved at the same moment is not lost", async (t) => {
  const { config, file } = await service(t);
  let saving;
  await withFileLock(file, async () => {
    const before = await readFile(file, "utf8");
    saving = config.setKeyboardLayouts({ layouts: [{ layout: "us" }, { layout: "ru" }] });
    await new Promise((done) => setTimeout(done, 600));
    await writeFile(file, before.replace("plugins = a", "plugins = b"));
  });
  await saving;
  const text = await readFile(file, "utf8");
  assert.match(text, /plugins = b/u);
  assert.match(text, /xkb_layout = us,ru/u);
});

test("other options and a switch key written by hand stay", async (t) => {
  const { config, file } = await service(t, { ini: "[input]\nxkb_layout = us,ru\nxkb_options = compose:ralt,grp:shifts_toggle\n" });
  assert.equal((await config.getKeyboardState()).switchKey, "other");
  await config.setKeyboardLayouts({ layouts: [{ layout: "ru" }, { layout: "us" }] });
  assert.equal(readXkbInput(await readFile(file, "utf8")).options, "compose:ralt,grp:shifts_toggle");
  await config.setKeyboardLayouts({ layouts: [{ layout: "ru" }, { layout: "us" }], switchKey: "caps-lock" });
  assert.equal(readXkbInput(await readFile(file, "utf8")).options, "compose:ralt,grp:caps_toggle");
});

test("one picked layout counts over an older list, and is the active one at once", async (t) => {
  assert.deepEqual(cleanLayouts({ layout: "ru", layouts: [{ layout: "us" }, { layout: "ru" }] }), [{ layout: "ru", variant: "" }]);
  assert.deepEqual(cleanLayouts({ layout: "us", layouts: [{ layout: "us" }, { layout: "ru" }, { layout: "us" }] }).map((entry) => entry.layout), ["us", "ru"]);
  const { config, screen } = await service(t, { screen: compositor(["Russian", "English (US)"], 1) });
  await config.saveSettings("keyboard-layout", { layout: "ru" });
  assert.equal((await screen.keyboard()).index, 0, "the installer's pick types Russian now");
  await screen.keyboard({ latin: true });
  await config.helpers.KeyboardLayout.onSettingsChanged({ layout: "ru" }, { user: null });
  assert.equal((await screen.keyboard()).index, 1, "the same settings read again change nothing");
});

test("the indicator's labels differ, and a layout can be asked for by code, name or label", async (t) => {
  const { config } = await service(t, { screen: compositor(["English (US)", "English (UK)", "Tamil (InScript)"]) });
  const active = await config.getActiveKeyboard();
  assert.deepEqual(active.layouts.map((entry) => entry.short), ["en1", "en2", "ta"]);
  assert.deepEqual([active.index, active.layouts[2].layout, active.layouts[2].variant, active.layouts[2].latin], [0, "in", "tam", false]);
  for (const [layout, index] of [["in(tam)", 2], ["gb", 1], ["Tamil", 2], ["English (UK)", 1]]) assert.equal((await config.switchKeyboardLayout({ layout })).index, index, layout);
  await assert.rejects(config.switchKeyboardLayout({ layout: "ru" }), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
});

test("a compositor from before the update shows no indicator and refuses to switch in a clear way", async (t) => {
  const { config } = await service(t, { screen: { keyboard: async () => null } });
  assert.deepEqual((await config.getActiveKeyboard()).layouts, []);
  await assert.rejects(config.switchKeyboardLayout({ next: true }), { code: "KEYBOARD_NOT_CHANGED" });
});

test("the login screen takes a layout the computer does not have, and keeps the Latin one", async (t) => {
  const { config, screen } = await service(t);
  const now = await config.useLoginKeyboard({ layout: "in", variant: "tam" });
  assert.deepEqual(screen.configured, { layout: "us,in", variant: ",tam", options: "grp:win_space_toggle" });
  assert.equal(now.layouts[now.index].name, "Tamil (InScript)");
  await assert.rejects(config.useLoginKeyboard({ layout: "zz" }), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
});

test("the compositor's event goes to the pages without a full refresh", () => {
  const sent = [];
  const fake = { appServer: { io: { emit: (...event) => sent.push(event) } }, refresh: () => assert.fail("no refresh"), log: { warn() {} } };
  AppMageCompositorService.prototype.handleEvent.call(fake, { event: "appmage/keyboard-layout#", index: 1, layouts: [{}, {}] });
  assert.deepEqual(sent, [["keyboard-layout-changed", { index: 1, count: 2 }]]);
});

test("a layout's short label comes from the registry", async () => {
  const xml = "<shortDescription>ta</shortDescription>\n <description>Tamil (InScript)</description><shortDescription>x</shortDescription><description>A &amp; B</description>";
  assert.deepEqual([...parseShortNames(xml)], [["Tamil (InScript)", "ta"], ["A & B", "x"]]);
  const read = async (file) => (file === "/xml" ? xml : "! layout\n  in  Indian\n! variant\n  tam  in: Tamil (InScript)\n");
  assert.deepEqual(await new XkbRegistry({ rulesList: "/list", rulesXml: "/xml", read }).named("Tamil (InScript)"), { layout: "in", variant: "tam", name: "Tamil (InScript)", short: "ta" });
});

test("the Assistant and os-cfg have the same actions", () => {
  const { commands } = CONTROLS_CLI;
  assert.deepEqual(keyboardList("us, in(tam)"), [{ layout: "us" }, { layout: "in", variant: "tam" }]);
  assert.equal(keyboardList("us; reboot"), null);
  assert.deepEqual(commands["keyboard-switch"].to({ layout: "Next" }).params, { next: true });
  assert.deepEqual(commands["keyboard-switch"].to({ layout: "ta" }).params, { layout: "ta" });
  assert.deepEqual(commands["keyboard-layouts"].to({ layouts: "us,ru", switchKey: "alt-shift" }).params, { layouts: [{ layout: "us" }, { layout: "ru" }], switchKey: "alt-shift" });
});

test("the shortcut list names the switch key, and only with several layouts", () => {
  assert.equal(parseShortcuts("[input]\nxkb_layout = us,ru\nxkb_options = grp:win_space_toggle\n")[0]?.keys, "Super + Space");
  assert.deepEqual(parseShortcuts("[input]\nxkb_layout = us\nxkb_options = grp:win_space_toggle\n"), []);
});

const press = (key, code, held = {}) => ({ key, code, ...held, getModifierState: (name) => name === "AltGraph" && held.altGraph === true });
test("a shortcut in a layout without a-z has its Latin letter; typing and Latin layouts are left alone", () => {
  assert.equal(latinShortcutKey(press("с", "KeyC", { ctrlKey: true })), "c");
  assert.equal(latinShortcutKey(press("С", "KeyC", { ctrlKey: true, shiftKey: true })), "C");
  assert.equal(latinShortcutKey(press("ம", "KeyC", { metaKey: true })), "c");
  assert.equal(latinShortcutKey(press("ض", "KeyQ", { ctrlKey: true }), { KeyQ: "a" }), "a", "a French keyboard's A");
  assert.equal(latinShortcutKey(press("١", "Digit1", { ctrlKey: true })), "1");
  for (const event of [press("с", "KeyC"), press("é", "Digit2", { ctrlKey: true }), press("c", "KeyC", { ctrlKey: true }), press("Enter", "Enter", { ctrlKey: true }), press("с", "KeyC", { ctrlKey: true, altGraph: true })]) assert.equal(latinShortcutKey(event), null, event.key);
});

test("handlers of the page see the letter, and the keyboard is asked for once", async () => {
  const target = new EventTarget(), seen = [];
  let asked = 0;
  installLatinShortcutKeys(target, async () => { asked += 1; return { latinKeys: { KeyQ: "a" } }; });
  target.addEventListener("keydown", (event) => seen.push(event.key));
  const send = async () => { const event = new Event("keydown"); for (const [name, value] of Object.entries(press("й", "KeyQ", { ctrlKey: true }))) Object.defineProperty(event, name, { value, configurable: true }); target.dispatchEvent(event); await new Promise((done) => setTimeout(done, 5)); };
  await send(); await send(); await send();
  assert.deepEqual(seen, ["q", "a", "a"]);
  assert.equal(asked, 1);
});
