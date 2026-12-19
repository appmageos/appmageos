// Installer "What comes with you": portable settings carried from the live session are applied
// once at first login, only for what the schema declares portable, and the file is removed.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises";
import { portableSnapshot, applyCarriedSettings, CARRIED_SETTINGS_RELATIVE, carriedSettingsPath } from "../src/server/helpers/portable-settings-carry-over.js";

const schema = {
  groups: {
    locale: { sync: { category: "language" }, settings: { language: {}, use24h: {}, secret: { portable: false } } },
    display: { settings: { scale: {} } },
  },
  syncGroups: { keyboard: { category: "keyboard" } },
};

function store(initial) {
  const values = structuredClone(initial);
  const applied = [];
  return { values, applied, access: { get: async (group) => values[group], apply: async (group, changes) => { applied.push([group, changes]); Object.assign(values[group] ||= {}, changes); } } };
}

test("the snapshot holds only portable settings", async () => {
  const { access } = store({ locale: { language: "de", use24h: false, secret: "x", version: 3 }, display: { scale: 2 }, keyboard: { lock: "<super> KEY_L" } });
  assert.deepEqual(await portableSnapshot(schema, access), { locale: { language: "de", use24h: false }, keyboard: { lock: "<super> KEY_L" } });
});

test("first login applies the carried file once, portable keys only, and removes it", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "carried-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = carriedSettingsPath(home);
  assert.equal(file, path.join(home, CARRIED_SETTINGS_RELATIVE));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, settings: { locale: { language: "fr", secret: "nope" }, display: { scale: 3 }, keyboard: { lock: "x" } } }));
  const { access: settings, applied } = store({ locale: { language: "en" } });
  const result = await applyCarriedSettings({ file, schema, access: settings });
  assert.deepEqual(result.applied, ["locale", "keyboard"]);
  assert.deepEqual(applied, [["locale", { language: "fr" }], ["keyboard", { lock: "x" }]]);
  await assert.rejects(access(file), { code: "ENOENT" });
  assert.equal(await applyCarriedSettings({ file, schema, access: settings }), null);
});

test("a file in an unknown form changes nothing and is removed", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "carried-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = carriedSettingsPath(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "<html>not json</html>");
  const { access: settings, applied } = store({});
  assert.deepEqual(await applyCarriedSettings({ file, schema, access: settings }), { applied: [] });
  assert.deepEqual(applied, []);
  await assert.rejects(access(file), { code: "ENOENT" });
});
