import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";

// Only the unlocked extensions panel needs the remote inventory.

ownGlobals({ window: { addEventListener() {}, removeEventListener() {} } });

const PANELS = [
  { id: "appearance", label: "Appearance" },
  { id: "subsystems", label: "Subsystems" }
];

function shellWith({ activeTab }) {
  const shell = Object.create(OsSettingsShell.prototype);
  const calls = { requested: [], loaded: [] };
  const root = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  Object.assign(shell, {
    activeTab, config: {}, settings: {},
    log: { warn() {}, info() {}, error() {} },
    applyStyles() {}, el: () => root, t: key => key, escapeHtml: value => String(value),
    renderSidebarSections: () => "", updateElevationHeader() {}, bindSidebarNavigation() {},
    bindSettingsRealtimeEvents() {}, filterPanels() {}, on() {},
    loadTabSettings: async () => { calls.loaded.push(shell.activeTab); },
    rpc: async method => {
      calls.requested.push(method);
      if (method === "OSConfigurationRpc.getSettingsPanels") return PANELS;
      throw new Error(`unexpected ${method}`);
    }
  });
  return { shell, calls, root };
}

test("Settings does not request extension inventory on open", async () => {
  const { shell, calls } = shellWith({ activeTab: "appearance" });
  await shell.render();
  assert.deepEqual(calls.loaded, ["appearance"]);
  assert.deepEqual(calls.requested, ["OSConfigurationRpc.getSettingsPanels"]);
  assert.equal(shell.isPanelVisible(PANELS[1]), true);
});

test("a locked extensions panel cannot repaint the previously selected panel", async () => {
  const { shell, root } = shellWith({ activeTab: "subsystems" });
  const content = { cloneNode: () => content, replaceWith() {}, addEventListener() {}, querySelector: () => null };
  root.querySelector = selector => selector === ".settings-content" ? content : null;
  Object.assign(shell, { panelsMetadata: [{ id: "subsystems", adminOnly: true }], _settingsLoadId: 0,
    notifyStateChange() {}, setPanelLoading() {},
    activePanelInstance: { render() { assert.fail("previous panel rendered over the lock screen"); } }
  });
  await OsSettingsShell.prototype.loadTabSettings.call(shell, root);
  await shell.refreshActivePanel(root);
  assert.equal(shell.panelLoadState.phase, "locked");
  assert.match(content.innerHTML, /btn-tab-unlock/);
  assert.equal(shell.activePanelInstance, null);
});
