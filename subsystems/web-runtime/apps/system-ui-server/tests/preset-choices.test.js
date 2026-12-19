// Settings > Dock & Panel lists the panel presets from OS_PRESETS (one source), with
// translated names, so a new preset needs no Settings code. Before, Settings hand-listed six of
// them and the Windows 11 centred taskbar preset never appeared there.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OS_PRESETS, presetChoices, DEFAULT_PRESET_ID, getEffectivePanelSettings } from "../src/client/core/Presets.js";

const dockPanel = new URL("../../settings/src/client/components/panels/DockPanel.js", import.meta.url);

test("the chooser offers every OS preset exactly once, the default first", () => {
  const ids = presetChoices().map((p) => p.id);
  assert.deepEqual([...ids].sort(), Object.keys(OS_PRESETS).sort());
  assert.equal(ids[0], DEFAULT_PRESET_ID);
  assert.ok(ids.includes("windows11"));
  for (const p of presetChoices()) assert.ok(p.name && p.description, p.id);
});

test("a preset added to OS_PRESETS appears with no other change", () => {
  const ids = presetChoices({ ...OS_PRESETS, "centred-test": { name: "Centred test", description: "d", panels: [] } }).map((p) => p.id);
  assert.ok(ids.includes("centred-test"));
});

test("Settings builds its list from presetChoices and hand-lists no preset", async () => {
  const src = await readFile(dockPanel, "utf8");
  assert.match(src, /presetChoices\(\)/u);
  for (const id of Object.keys(OS_PRESETS)) {
    assert.doesNotMatch(src, new RegExp(`<option value="${id}"`, "u"), `${id} is hand-written in DockPanel`);
  }
  for (const preset of Object.values(OS_PRESETS)) {
    assert.ok(!src.includes(`"${preset.name}"`), `${preset.name} is hand-written in DockPanel`);
  }
});

test("every preset name and description is translated in all five languages", async () => {
  for (const lang of ["en", "ar", "es", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const p of presetChoices()) {
      for (const key of [p.name, p.description]) {
        assert.ok(typeof dict[key] === "string" && dict[key].trim(), `${lang}: "${key}" missing`);
        if (lang !== "en") assert.notEqual(dict[key], key, `${lang}: "${key}" left in English`);
      }
    }
  }
});

test("saved presetMode values keep working", () => {
  for (const id of ["orion", "cupertino", "redmond", "chromeos", "ubuntu", "classic", "windows11"]) {
    assert.ok(OS_PRESETS[id], `saved value ${id} still a preset`);
    assert.equal(getEffectivePanelSettings({}, id).presetMode, id);
  }
});
