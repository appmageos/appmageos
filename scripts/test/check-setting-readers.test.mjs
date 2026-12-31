import test from "node:test";
import assert from "node:assert/strict";
import { storedNames, unread, usedNames } from "../check-setting-readers.mjs";

const apps = "subsystems/web-runtime/apps";
const files = (reader) => new Map([
  [`${apps}/settings/tests/qualification/part-x.json`, JSON.stringify({ jobs: [{ execution: { input: { preferences: { restartAlone: true } } } }] })],
  [`${apps}/system-ui-server/src/server/defaults/panel.json`, JSON.stringify({ showLamp: true, neverOffered: 1 })],
  [`${apps}/settings/src/client/components/panels/Panel.js`, "save({ restartAlone, showLamp });"],
  ["mkosi.extra/usr/lib/appmage/update.py", `DEFAULTS = {\n    "restartAlone": False,\n}\n${reader}`],
  [`${apps}/system-ui-server/src/server/rpc/UpdateRpc.js`, "    restartAlone: z.boolean().optional(),\n"],
  [`${apps}/desktop-shell/src/client/Lamp.js`, "if (panel.showLamp) light();"],
]);

test("a setting that is only declared and stored is found, one that is used is not", () => {
  assert.deepEqual(unread(files("")), ["restartAlone"]);
  assert.deepEqual(unread(files('if prefs.get("restartAlone"): restart()\n')), []);
});

test("a value that only the page knows of, with no default and no job, is found too", () => {
  const page = `const dockSettings = { ...currentDockSettings, style: "nested", iconSize: slider ? Number(slider.value) : 36, presetMode };\nshell.settings.lampSize = 3;`;
  assert.deepEqual([...storedNames(page)], ["style", "iconSize", "presetMode", "lampSize"]);
  assert.deepEqual([...storedNames('const dockSettings = {\n  style: "nested",\n  iconSize: 36,\n  pinned: old?.pinned || [\n "a", ')], ["style", "iconSize", "pinned"]);
  const all = files("").set(`${apps}/settings/src/client/components/panels/Dock.js`, page).set(`${apps}/desktop-shell/src/client/Dock.js`, "draw(dock.style, dock.presetMode);");
  assert.deepEqual(unread(all), ["iconSize", "lampSize", "restartAlone"]);
});

test("a declaration is not a use", () => {
  assert.equal(usedNames('  "restartAlone": True,').has("restartAlone"), false);
  assert.equal(usedNames("  restartAlone: configured.restartAlone,").has("restartAlone"), true);
});
