// A shortcut chosen in Settings is in the person's wayfire.ini at once and after every session start, in a form
// Wayfire reads, and keys that something else has are refused by name. Before 0.3.2 the settings page stored
// { shortcuts: {...} }, the server read the top level, and nothing a person chose was ever applied.
// The keys themselves are pressed in a real Wayfire by tests/compositor/global-shortcuts/run.sh.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import KeyboardShortcuts from "../src/server/helpers/os-config/KeyboardShortcuts.js";

const ROOT = path.resolve(import.meta.dir, "../../../../..");
const SKEL = path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini");
const DEFAULTS = path.join(import.meta.dir, "../src/server/defaults");
const METADATA = `<?xml version="1.0"?><wayfire><plugin name="PLUGIN">OPTIONS</plugin></wayfire>`;
const activator = (name, value) => `<option name="${name}" type="activator"><_short>x</_short><default>${value.replace(/</gu, "&lt;").replace(/>/gu, "&gt;")}</default></option>`;
const user = { username: "me", uid: 1000 };

let home, service, helper, warnings;
let letters = {}; // what the compositor says is printed on the keys

async function start() {
  const appServer = { io: { emit() {}, to: () => ({ emit() {} }) }, getService: async () => ({ keyboard: async () => ({ layouts: [], index: 0, latinKeys: letters }) }) };
  service = new OSConfigurationService(appServer, { systemConfigDir: DEFAULTS });
  service.identity = { requireCurrentUser: () => user, getDaemonUser: () => user };
  service.getCurrentUserConfigDir = () => path.join(home, ".config/appmage");
  service.chownToUser = () => {};
  service.watchSettingsFile = () => {};
  service.contextManager = { get: () => null };
  helper = new KeyboardShortcuts(service);
  helper.shippedFile = SKEL;
  helper.metadataDir = path.join(home, "metadata");
  Object.defineProperty(helper, "log", { value: { info() {}, warn: (message, data) => warnings.push({ message, ...data }) } });
  service.helpers = { KeyboardShortcuts: helper };
  await helper.onInitialize(service);
}

beforeEach(async () => {
  letters = {};
  warnings = [];
  home = await fs.mkdtemp(path.join(os.tmpdir(), "global-shortcuts-"));
  user.home = home;
  await fs.mkdir(path.join(home, ".config/appmage"), { recursive: true });
  await fs.mkdir(path.join(home, "metadata"));
  await fs.writeFile(path.join(home, "metadata/core.xml"), METADATA.replace("PLUGIN", "core").replace("OPTIONS", activator("close_top_view", "<super> KEY_Q | <alt> KEY_F4")));
  await fs.writeFile(path.join(home, "metadata/grid.xml"), METADATA.replace("PLUGIN", "grid").replace("OPTIONS",
    [activator("slot_l", "<super> KEY_LEFT | <super> KEY_KP4"), activator("slot_c", "<super> KEY_UP | <super> KEY_KP5"), activator("slot_r", "<super> KEY_RIGHT | <super> KEY_KP6")].join("")));
  await fs.writeFile(path.join(home, "metadata/expo.xml"), METADATA.replace("PLUGIN", "expo").replace("OPTIONS", activator("toggle", "<super> KEY_J")));
  await fs.copyFile(SKEL, path.join(home, ".config/wayfire.ini"));
  await start();
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

const ini = () => fs.readFile(path.join(home, ".config/wayfire.ini"), "utf8");
const line = async (name) => new RegExp(`^${name} = (.*)$`, "mu").exec(await ini())?.[1];
const stored = async () => JSON.parse(await fs.readFile(path.join(home, ".config/appmage/keyboard.json"), "utf8"));

test("what the old settings page stored is applied, and its untouched defaults are not", async () => {
  await service.saveSettings("keyboard", { shortcuts: { files: "<super> KEY_J", screenshot: "KEY_SYSRQ", terminal: "<super> KEY_ENTER" }, nativeShortcuts: { minimizeWindow: "Meta+M", snapLeft: "Meta+H" } }, user);
  expect(await line("binding_files")).toBe("<super> KEY_J");
  expect(await line("binding_screenshot")).toBe("<super> <shift> KEY_S");
  expect(await line("minimize")).toBe("<super> KEY_DOWN");
  expect(await line("binding_window_snap_left")).toBe("<super> KEY_H");
});

test("a name the old page got wrong becomes the key that was pressed", async () => {
  await expect(service.saveSettings("keyboard", { shortcuts: { files: "<alt> <super> KEY_ARROWUP", terminal: "<super> KEY_ ", lock: "<super> KEY_/" } }, user))
    .rejects.toMatchObject({ code: "SETTINGS_NOT_APPLIED", details: { reason: "SHORTCUT_NOT_POSSIBLE", saved: true } });
  expect(await line("binding_files")).toBe("<alt> <super> KEY_UP");
  expect(await line("binding_terminal")).toBe("<super> KEY_SPACE");
  expect(await line("binding_lock")).toBe("<super> KEY_L"); // Super+/ is the shortcut sheet's
  expect(warnings.at(-1)?.refused).toEqual([{ id: "lock", code: "used", by: "shortcuts" }]);
});

test("setting a shortcut changes only that option, and it is still there after the next session start", async () => {
  const before = await ini();
  expect(await helper.setShortcut({ id: "files", keys: "<super> KEY_J" })).toEqual({ ok: true, id: "files", value: "<super> KEY_J", keys: "Super + J" });
  expect(await ini()).toBe(before.replace("binding_files = <super> KEY_E", "binding_files = <super> KEY_J"));
  expect((await stored()).bindings).toEqual({ files: "<super> KEY_J" });
  await start();
  expect(await line("binding_files")).toBe("<super> KEY_J");
  await fs.copyFile(SKEL, path.join(home, ".config/wayfire.ini")); // an update that starts the file again
  await start();
  expect(await line("binding_files")).toBe("<super> KEY_J");
});

test("window keys go to the plugin's own option, and back to its default", async () => {
  expect((await helper.setShortcut({ id: "snap_left", keys: "Super + H" })).ok).toBe(true);
  expect([await line("binding_window_snap_left"), await line("slot_l")]).toEqual(["<super> KEY_H", "<super> KEY_KP4"]);
  expect((await helper.setShortcut({ id: "close_window", keys: "Super + X" })).ok).toBe(true);
  expect(await line("close_top_view")).toBe("<super> KEY_X");
  expect(await helper.setShortcut({ id: "snap_left", keys: null })).toMatchObject({ ok: true, value: "<super> KEY_LEFT" });
  expect([await line("binding_window_snap_left"), await line("slot_l")]).toEqual(["<super> KEY_LEFT", "<super> KEY_KP4"]);
  expect((await helper.getShortcuts()).shortcuts.find((s) => s.id === "close_window")).toEqual({ id: "close_window", name: "core:close_top_view", value: "<super> KEY_X", keys: "Super + X", changed: true });
});

test("an account from before gets the display keys and the snap keys once, and no key does two things", async () => {
  const file = path.join(home, ".config/wayfire.ini");
  const old = (await ini()).replace(/^(?:release_|repeatable_)?(?:binding|command)_(?:window_(?:snap|monitor)_\w+|displays\w*) = .*\n/gmu, "").replace(/^slot_[lr] = .*\n/gmu, "")
    .replace("binding_dialer = <super> <shift> KEY_D", "binding_dialer = <super> KEY_P");
  await fs.writeFile(file, old);
  await start();
  expect([await line("binding_dialer"), await line("binding_displays"), await line("binding_window_snap_left"), await line("slot_l"), await line("slot_r")])
    .toEqual(["<super> <shift> KEY_D", "<super> KEY_P", "<super> KEY_LEFT", "<super> KEY_KP4", "<super> KEY_KP6"]);
  const text = await ini();
  await start();
  expect(await ini()).toBe(text);
});

test("the second option that maximizes gives up the old key too", async () => {
  expect((await helper.setShortcut({ id: "maximize_window", keys: "Super + X" })).ok).toBe(true);
  expect([await line("toggle_maximize"), await line("slot_c")]).toEqual(["<super> KEY_X", "<super> KEY_KP5"]);
  expect((await helper.setShortcut({ id: "maximize_window", keys: null })).ok).toBe(true);
  expect([await line("toggle_maximize"), await line("slot_c")]).toEqual(["<super> KEY_UP", undefined]);
});

test("keys in use are refused and named, also when only a plugin's default or its code has them", async () => {
  const before = await ini();
  const refused = async (keys) => { const r = await helper.setShortcut({ id: "files", keys }); return [r.ok, r.code, r.usedBy?.id]; };
  expect(await refused("Super + L")).toEqual([false, "SHORTCUT_USED", "command:lock"]);
  expect(await refused("Super + 3")).toEqual([false, "SHORTCUT_USED", "command:dock_3"]);
  expect(await refused("Alt + F4")).toEqual([false, "SHORTCUT_USED", "core:close_top_view"]);
  expect(await refused("Super + Left")).toEqual([false, "SHORTCUT_USED", "command:window_snap_left"]);
  expect(await refused("<alt> <super> KEY_EQUAL")).toEqual([false, "SHORTCUT_USED", "appmage-a11y:zoom_in"]);
  expect(await refused("Alt + M")).toEqual([false, "SHORTCUT_USED", "app_menu"]);
  expect(await refused("Ctrl + C")).toEqual([false, "SHORTCUT_TEXT", undefined]);
  expect(await refused("Ctrl + Alt + F3")).toEqual([false, "SHORTCUT_SYSTEM", undefined]);
  expect(await refused("Super + Nonsense")).toEqual([false, "SHORTCUT_INVALID", undefined]);
  expect((await helper.setShortcut({ id: "nothing", keys: "Super + J" })).code).toBe("UNKNOWN_SHORTCUT");
  expect(await ini()).toBe(before);
  expect((await helper.setShortcut({ id: "files", keys: "Super + J" })).ok).toBe(true); // expo has it, but is not loaded
});

test("a freed key can be used, and the shipped one is refused while something else has it", async () => {
  expect((await helper.setShortcut({ id: "lock", keys: "Super + J" })).ok).toBe(true);
  expect((await helper.setShortcut({ id: "files", keys: "Super + L" })).ok).toBe(true);
  expect(await helper.setShortcut({ id: "lock", keys: null })).toMatchObject({ ok: false, code: "SHORTCUT_USED", usedBy: { id: "command:files" } });
  // Undo and account sync change the settings without asking: then the shortcut has no keys, never two owners.
  await service.saveSettings("keyboard", { bindings: { files: "<super> KEY_L" } }, user);
  expect([await line("binding_lock"), await line("binding_files")]).toEqual(["none", "<super> KEY_L"]);
  await service.saveSettings("keyboard", { bindings: { files: "<super> KEY_J" } }, user);
  expect([await line("binding_lock"), await line("binding_files")]).toEqual(["<super> KEY_L", "<super> KEY_J"]);
  await service.saveSettings("keyboard", { bindings: { files: "<super> KEY_L", lock: "<super> KEY_J" } }, user);
  await service.saveSettings("keyboard", { bindings: { files: "<super> KEY_L" } }, user);
  expect(await line("binding_lock")).toBe("none");
  expect(await helper.resetShortcuts()).toEqual({ ok: true });
  expect([await line("binding_lock"), await line("binding_files")]).toEqual(["<super> KEY_L", "<super> KEY_E"]);
});

test("two shortcuts can change places in one save", async () => {
  await service.saveSettings("keyboard", { bindings: { files: "<super> KEY_L", lock: "<super> KEY_E" } }, user);
  expect([await line("binding_files"), await line("binding_lock")]).toEqual(["<super> KEY_L", "<super> KEY_E"]);
  expect(warnings).toEqual([]);
});

test("the layout switch is a conflict only while there are two layouts", async () => {
  const file = path.join(home, ".config/wayfire.ini");
  const base = await ini();
  await fs.writeFile(file, base.replace(/^\[input\]$/mu, "[input]\nxkb_layout = us,ru\nxkb_options = grp:win_space_toggle"));
  expect((await helper.setShortcut({ id: "files", keys: "Super + Space" })).code).toBe("SHORTCUT_LAYOUT");
  await fs.writeFile(file, base.replace(/^\[input\]$/mu, "[input]\nxkb_layout = us,ir\nxkb_options = compose:ralt,grp:alt_shift_toggle"));
  expect((await helper.setShortcut({ id: "files", keys: "Super + Alt + Shift + J" })).code).toBe("SHORTCUT_LAYOUT");
  await fs.writeFile(file, base.replace(/^\[input\]$/mu, "[input]\nxkb_layout = us\nxkb_options = grp:win_space_toggle"));
  expect((await helper.setShortcut({ id: "files", keys: "Super + Space" })).ok).toBe(true);
});

test("gestures stay with the overview, volume keys change in both of their options", async () => {
  expect((await helper.setShortcut({ id: "workspace_overview", keys: "Super + J" })).ok).toBe(true);
  expect(await line("binding_workspace_overview")).toBe("<super> KEY_J | swipe up 3 | swipe up 4");
  expect((await helper.setShortcut({ id: "volume_up", keys: "Super + F9" })).ok).toBe(true);
  expect([await line("binding_volume_up"), await line("repeatable_binding_volume_up"), await line("release_binding_volume_up")]).toEqual(["<super> KEY_F9", "<super> KEY_F9", "none"]);
  expect((await helper.setShortcut({ id: "workspace_overview", keys: null })).ok).toBe(true);
  expect(await line("binding_workspace_overview")).toBe("<super> KEY_W | swipe up 3 | swipe up 4");
});

test("a line somebody edited by hand is left alone until they reset it", async () => {
  const file = path.join(home, ".config/wayfire.ini");
  await fs.writeFile(file, (await ini()).replace("binding_files = <super> KEY_E", "binding_files = <super> KEY_X"));
  await start();
  await helper.setShortcut({ id: "lock", keys: "Super + J" });
  expect(await line("binding_files")).toBe("<super> KEY_X");
  expect((await helper.setShortcut({ id: "files", keys: null })).ok).toBe(true);
  expect(await line("binding_files")).toBe("<super> KEY_E");
});

test("an account from before this version gets the recorder's plugin once", async () => {
  const file = path.join(home, ".config/wayfire.ini");
  await fs.writeFile(file, (await ini()).replace("  shortcuts-inhibit \\\n", "").replace(/\[shortcuts-inhibit\]\nignore_views.*\n/u, ""));
  await start();
  const text = await ini();
  expect(text.match(/shortcuts-inhibit/gu).length).toBe(2);
  expect(text).toContain('[shortcuts-inhibit]\nignore_views = !(title contains "AppMageOS - org.appmage.Settings")');
  await start();
  expect(await ini()).toBe(text);
});

test("the app menu key is kept for the apps and never written to the compositor's file", async () => {
  const before = await ini();
  expect((await helper.setShortcut({ id: "app_menu", keys: "Alt + J" })).ok).toBe(true);
  expect(await ini()).toBe(before);
  expect((await helper.setShortcut({ id: "files", keys: "Alt + J" })).usedBy.id).toBe("app_menu");
});

test("on a French keyboard shortcuts have the names printed on it, and a written name is the key that has it", async () => {
  letters = { KeyQ: "a", KeyA: "q", KeyW: "z", KeyZ: "w", Semicolon: "m", KeyM: ",", Comma: ";", Period: ":", Slash: "!" };
  const names = async () => Object.fromEntries((await helper.getShortcuts()).shortcuts.map((shortcut) => [shortcut.id, shortcut]));
  expect(await helper.setShortcut({ id: "files", keys: "Super + Shift + W" })).toEqual({ ok: true, id: "files", value: "<shift> <super> KEY_Z", keys: "Shift + Super + W" });
  expect(await line("binding_files")).toBe("<shift> <super> KEY_Z");
  // Apps open their menu with the letter M, wherever it is.
  expect((await names()).app_menu).toMatchObject({ value: "<alt> KEY_SEMICOLON", keys: "Alt + M", changed: false });
  expect((await helper.setShortcut({ id: "files", keys: "Alt + M" })).usedBy.id).toBe("app_menu");
  // "/" is on no key without Shift here.
  expect((await helper.setShortcut({ id: "files", keys: "Super + /" })).code).toBe("SHORTCUT_INVALID");
});
