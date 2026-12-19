import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsApp } from "../src/client/components/OsSettingsApp.js";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import { settingsComponent } from "./helpers/settings-component-fixture.js";

function appWithPanel(phase = "ready") {
  const app = Object.create(OsSettingsApp.prototype);
  const shell = {
    panelsMetadata: [{ id: "wifi" }, { id: "security", adminOnly: true }],
    _settingsLoadId: 0, activeTab: "appearance",
    panelLoadState: { panelId: "appearance", loadId: 0, phase: "ready" },
    isPanelVisible: () => true,
    openPanel(panelId) {
      this.activeTab = panelId;
      setTimeout(() => {
        this._settingsLoadId += 1;
        this.panelLoadState = { panelId, loadId: this._settingsLoadId, phase };
      }, 5);
    }
  };
  app.settingsShell = shell;
  return { app, shell };
}

test("Settings semantic panel navigation waits for exact load and verifies its state", async () => {
  const { app, shell } = appWithPanel();
  const opened = await app.openPanel("wifi");
  assert.deepEqual(opened, { panelId: "wifi", loadId: 1, phase: "ready" });
  assert.equal(app.verifyPanel("wifi", opened).passed, true);
  shell.panelLoadState = { ...opened, phase: "failed" };
  assert.equal(app.verifyPanel("wifi", opened).passed, false);
  await assert.rejects(app.openPanel("missing"), error => error.code === "PANEL_NOT_FOUND");
  await assert.rejects(app.openPanel("../wifi"), error => error.code === "INVALID_PANEL_ID");
});

test("Settings typed panel command uses the real root helper and strict schema", async () => {
  const { shell } = appWithPanel();
  const app = settingsComponent(); app.settingsShell = shell; app.initializeCapabilities(); app.markCapabilitiesReady();
  try {
    const outcome = await app.openSettingsPanel({ panelId: "wifi" });
    assert.equal(outcome.verification.passed, true);
    assert.equal(shell.activeTab, "wifi");
    await assert.rejects(app.openSettingsPanel("wifi"), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(app.openSettingsPanel({ panelId: "wifi", extra: true }), { code: "INVALID_COMMAND_INPUT" });
  } finally { app.destroy(); }
});

test("Settings command reports locked panels and fails closed on load failure or changed selection", async () => {
  const locked = appWithPanel("locked");
  assert.equal((await locked.app.openPanel("security")).phase, "locked");
  const failed = appWithPanel("failed");
  await assert.rejects(failed.app.openPanel("wifi"), error => error.code === "PANEL_LOAD_FAILED");
  const changed = appWithPanel();
  changed.shell.openPanel = function () {
    this._settingsLoadId += 1;
    this.activeTab = "security";
    this.panelLoadState = { panelId: "security", loadId: this._settingsLoadId, phase: "ready" };
  };
  await assert.rejects(changed.app.openPanel("wifi"), error => error.code === "STALE_TARGET");
});

test("Settings shell exposes locked and failed internal panel readiness without changing URL routes", async () => {
  const shell = Object.create(OsSettingsShell.prototype);
  shell.activeTab = "security";
  shell._settingsLoadId = 0;
  shell.elevationToken = null;
  shell.panelsMetadata = [{ id: "security", adminOnly: true, label: "Security" }];
  shell.setPanelLoading = () => {};
  shell.t = value => value;
  shell.escapeHtml = value => value;
  const container = { innerHTML: "", querySelector: () => null };
  const root = { querySelector: selector => selector === ".settings-content" ? container : null };
  await shell.loadTabSettings(root);
  assert.deepEqual(shell.panelLoadState, { panelId: "security", loadId: 1, phase: "locked" });
  assert.match(container.innerHTML, /Locked/u);

  shell.activeTab = "wifi";
  shell.panelsMetadata = [{ id: "wifi", adminOnly: false, fileName: "WifiPanel.js" }];
  shell.rpc = async () => { throw new Error("offline"); };
  shell.log = { warn: () => {} };
  await shell.loadTabSettings(root);
  assert.deepEqual(shell.panelLoadState, { panelId: "wifi", loadId: 2, phase: "failed" });
  assert.match(container.innerHTML, /Failed to load panel/u);
});
