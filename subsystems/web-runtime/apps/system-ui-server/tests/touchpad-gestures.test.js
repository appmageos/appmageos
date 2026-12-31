// Touchpad gestures (3 fingers sideways = workspaces, 3/4 up = overview) follow the
// Settings switch through the person's own wayfire.ini, and ship on by default.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import InputDevices, { readPlugins } from "../src/server/helpers/os-config/InputDevices.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const shipped = path.join(repo, "mkosi.extra/etc/skel/.config/wayfire.ini");

async function helperWith(content) {
  const home = await mkdtemp(path.join(tmpdir(), "gestures-"));
  await mkdir(path.join(home, ".config"), { recursive: true });
  const file = path.join(home, ".config", "wayfire.ini");
  await writeFile(file, content);
  const service = {
    identity: { requireCurrentUser: () => ({ name: "me" }) },
    getCurrentUserPath: (_user, ...parts) => path.join(home, ...parts),
    log: { info() {}, error() {} }
  };
  return { helper: new InputDevices(service), file };
}

function section(text, name) {
  const match = text.match(new RegExp(`\\[${name}\\]\\n([\\s\\S]*?)(?=\\n\\[|$)`, "u"));
  return match ? match[1] : "";
}

test("the shipped config turns gestures on", async () => {
  const text = await readFile(shipped, "utf8");
  assert.ok(readPlugins(section(text, "core").split("\n")).names.includes("vswipe"));
  assert.match(section(text, "vswipe"), /fingers = 3/u);
  assert.match(section(text, "vswipe"), /enable_vertical = false/u);
  assert.match(text, /binding_workspace_overview = <super> KEY_W \| swipe up 3 \| swipe up 4/u);
  const factory = await readFile(path.join(repo, "mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini"), "utf8");
  assert.equal(factory, text, "the factory copy matches the skeleton");
});

test("turning gestures off unloads the swipe plugin and the overview swipes, keeping the keys", async () => {
  const { helper, file } = await helperWith(await readFile(shipped, "utf8"));
  assert.equal((await helper.getInputDevicesState()).touchpad_gestures, true);
  await helper.onSettingsChanged({ touchpad_gestures: false });
  const text = await readFile(file, "utf8");
  const plugins = readPlugins(section(text, "core").split("\n")).names;
  assert.ok(!plugins.includes("vswipe"));
  assert.ok(plugins.includes("vswitch") && plugins.includes("wm-actions"), "the other plugins stay");
  assert.match(text, /binding_workspace_overview = <super> KEY_W\n/u);
  assert.equal((await helper.getInputDevicesState()).touchpad_gestures, false);
});

test("turning gestures on in an older config adds the plugin, its section and the overview swipes", async () => {
  const old = "[core]\nplugins = \\\n  animate \\\n  vswitch\n\n[command]\nbinding_workspace_overview = <super> KEY_W\ncommand_workspace_overview = true\n\n[input]\nnatural_scroll = true\n";
  const { helper, file } = await helperWith(old);
  assert.equal((await helper.getInputDevicesState()).touchpad_gestures, false);
  await helper.onSettingsChanged({ touchpad_gestures: true });
  const text = await readFile(file, "utf8");
  assert.deepEqual(readPlugins(section(text, "core").split("\n")).names, ["animate", "vswitch", "vswipe"]);
  assert.match(section(text, "vswipe"), /fingers = 3\nenable_horizontal = true\nenable_vertical = false\nenable_smooth_transition = true/u);
  assert.match(text, /binding_workspace_overview = <super> KEY_W \| swipe up 3 \| swipe up 4/u);
  assert.match(text, /natural_scroll = true/u);
  await helper.onSettingsChanged({ touchpad_gestures: true });
  assert.equal(await readFile(file, "utf8"), text, "turning it on twice changes nothing");
});

test("other input settings leave gestures alone", async () => {
  const { helper, file } = await helperWith(await readFile(shipped, "utf8"));
  await helper.onSettingsChanged({ touchpad_natural_scroll: false });
  assert.ok(readPlugins(section(await readFile(file, "utf8"), "core").split("\n")).names.includes("vswipe"));
});

test("saving keyboard shortcuts keeps the overview swipes (and a new overview key replaces only the key)", async () => {
  const { default: KeyboardShortcuts } = await import("../src/server/helpers/os-config/KeyboardShortcuts.js");
  const { helper, file } = await helperWith(await readFile(shipped, "utf8"));
  const home = path.dirname(path.dirname(file));
  const service = { identity: { requireCurrentUser: () => ({ name: "me" }) }, getCurrentUserPath: (_user, ...parts) => path.join(home, ...parts), getCurrentUserConfigDir: () => path.join(home, ".config") };
  const keys = new KeyboardShortcuts(service);
  Object.defineProperty(keys, "log", { value: { info() {}, warn() {} } });
  keys.shippedFile = shipped;
  keys.metadataDir = path.join(home, "none");
  await keys.onSettingsChanged({ bindings: { workspace_overview: "<super> KEY_O" } });
  assert.match(await readFile(file, "utf8"), /^binding_workspace_overview = <super> KEY_O \| swipe up 3 \| swipe up 4$/mu);
  await keys.onSettingsChanged({});
  assert.match(await readFile(file, "utf8"), /^binding_workspace_overview = <super> KEY_W \| swipe up 3 \| swipe up 4$/mu);
});

test("a first choice for mouse and touchpad that is undone gives the shipped values back, not the choice", async () => {
  const { SHIPPED_INPUT } = await import("../src/server/helpers/os-config/InputDevices.js");
  const { helper, file } = await helperWith(await readFile(shipped, "utf8"));
  const before = await helper.getInputDevicesState();
  assert.deepEqual(SHIPPED_INPUT, before, "the values of the shipped file");
  const chosen = { left_handed_mode: true, touchpad_natural_scroll: false, touchpad_tap_to_click: false, mouse_cursor_speed: 0.9, touchpad_cursor_speed: 0.1, touchpad_gestures: false };
  await helper.onSettingsChanged(chosen, { previous: {} });
  assert.equal((await helper.getInputDevicesState()).left_handed_mode, true);
  await helper.onSettingsChanged({}, { previous: chosen });
  assert.deepEqual(await helper.getInputDevicesState(), before);
  assert.match(section(await readFile(file, "utf8"), "input"), /left_handed_mode = false/u);
});
