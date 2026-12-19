// Spec: project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md,
// "Saving settings and concurrent writers", point 6, and docs/index.md "Saving and changes made
// elsewhere": a page saves only what it changed; another writer's change to other options is kept;
// a change to the same option is refused, named, and the page reloads with the current values.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import OSConfigurationService from "../../system-ui-server/src/server/services/OSConfigurationService.js";

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "settings-shell-rev-"));
  const service = new OSConfigurationService({ io: { emit() {}, to: () => ({ emit() {} }) }, getService: async () => ({}) }, { systemConfigDir: path.join(dir, "defaults") });
  Object.assign(service, {
    identity: { requireCurrentUser: () => ({ username: "t", home: dir }) }, getCurrentUserConfigDir: () => dir,
    chownToUser() {}, watchSettingsFile() {}, contextManager: { get: () => null }, getGreeterSettings: async () => null,
  });
  // The RPC methods as OSConfigurationRpc maps them.
  const rpcClient = { call: async (method, p) => {
    if (method === "OSConfigurationRpc.getSettings") return p.withRevision ? service.getSettingsWithRevision(p.name) : service.getSettings(p.name);
    if (method === "OSConfigurationRpc.saveSettings") return p.expectedRevision === undefined ? service.saveSettings(p.name, p.settings) : service.saveSettings(p.name, p.settings, undefined, { expectedRevision: p.expectedRevision, base: p.base });
    throw new Error(`unexpected ${method}`);
  } };
  const shell = Object.create(OsSettingsShell.prototype);
  const statuses = [];
  let refreshed = 0;
  Object.assign(shell, { appClient: { rpcClient }, config: {}, activeTab: "appearance", settings: {}, _settingsRevisions: new Map(),
    log: { warn() {}, info() {}, error() {} }, t: (key, p) => key.replace("{keys}", p?.keys ?? ""), element: {},
    showStatus: (text, type) => statuses.push({ text, type }), refreshActivePanel: async () => { refreshed += 1; } });
  const stored = async () => JSON.parse(await fs.readFile(path.join(dir, "appearance.json"), "utf8"));
  return { dir, service, shell, statuses, stored, refreshed: () => refreshed };
}

test("a page's Apply keeps another writer's change to a different option", async (t) => {
  const { dir, service, shell, stored } = await setup();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await service.saveSettings("appearance", { theme: "light", accent: "#111111" });
  shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "appearance" }); // page opens
  assert.deepEqual(shell.settings, { theme: "light", accent: "#111111" });
  await service.setAppearanceTheme("dark").catch(() => null); // the Assistant switches to dark meanwhile
  shell.settings.accent = "#ff0000"; // the page edits its copy in place, as AppearancePanel does
  assert.equal(await shell.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings: shell.settings }), true);
  assert.deepEqual(await stored(), { theme: "dark", accent: "#ff0000" });
});

test("the same option changed elsewhere is refused, named, and the page reloads", async (t) => {
  const { dir, service, shell, statuses, stored, refreshed } = await setup();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await service.saveSettings("appearance", { theme: "light", accent: "#111111" });
  shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "appearance" });
  await service.saveSettings("appearance", { theme: "light", accent: "#00ff00" }); // another window
  shell.settings.accent = "#ff0000";
  const error = await shell.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings: shell.settings }).catch((e) => e);
  assert.equal(error.code, "SETTINGS_CONFLICT");
  assert.deepEqual(error.keys, ["accent"]);
  assert.deepEqual(await stored(), { theme: "light", accent: "#00ff00" });
  assert.deepEqual(shell.settings, { theme: "light", accent: "#00ff00" }, "the page shows the current values");
  assert.equal(refreshed(), 1);
  assert.match(statuses.at(-1).text, /accent/);
  // Applying again after the reload is a deliberate choice and succeeds.
  shell.settings.accent = "#ff0000";
  assert.equal(await shell.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings: shell.settings }), true);
  assert.equal((await stored()).accent, "#ff0000");
});

test("a group the page never read saves the old way", async (t) => {
  const { dir, shell } = await setup();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(await shell.rpc("OSConfigurationRpc.saveSettings", { name: "keyboard-layout", settings: { layout: "us" } }), true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "keyboard-layout.json"), "utf8")), { layout: "us" });
});
