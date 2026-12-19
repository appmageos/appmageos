// Settings acceptance ("Per app: Settings"):
// back (settings.panel.back, hidden with no history), the `Section › Page` breadcrumb, the
// always-visible search (settings.search.set) and a human-only administrator lock. Every other item is
// bound to a command. No Apply button or settings.apply command; every change saves at once.
import test from "node:test";
import assert from "node:assert/strict";
import { settingsComponent } from "./helpers/settings-component-fixture.js";
import { searchShell } from "./helpers/settings-search-fixture.js";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

function controllerFixture() {
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "settings-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  return controller;
}

function shellStub(extra = {}) {
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, { activeTab: "appearance", panelsMetadata: [{ id: "appearance", label: "Appearance" }, { id: "wifi", label: "Wi-Fi" }, { id: "security", label: "Security", adminOnly: true }],
    panelHistory: [], searchQuery: "", config: {}, isPanelVisible: (p) => Boolean(p) && !p.adminOnly, destroy() {}, ...extra });
  return shell;
}

test("every title bar item is bound to a Settings command, except the human-only lock", () => {
  const component = settingsComponent();
  try {
    component.initializeCapabilities();
    const commands = new Set(component.applicationContract.describe().commands.map((c) => c.id));
    const spec = component.titlebarSpec();
    const items = [...spec.leading, spec.center, ...spec.trailing];
    for (const item of items) {
      if (item.humanOnly) { assert.equal(typeof item.onActivate, "function"); assert.equal(item.command, undefined); continue; }
      assert.ok(commands.has(item.command), `${item.id} -> ${item.command}`);
    }
    assert.deepEqual(items.map((i) => i.id), ["settings.panel.back", "settings.search.set", "settings.admin"]);
    assert.equal(spec.center.kind, "search");
    assert.equal(commands.has("settings.apply"), false, "no Apply command");
  } finally { component.destroy(); }
});

test("Back shows only when there is somewhere to go back to; the title is the breadcrumb", () => {
  const component = settingsComponent();
  try {
    component.settingsShell = shellStub();
    component.initializeCapabilities();
    const spec = component.titlebarSpec();
    const back = spec.leading[0];
    assert.equal(back.hidden(), true);
    component.settingsShell.panelHistory = ["wifi"];
    assert.equal(back.hidden(), false);
    assert.deepEqual(spec.trailing.map((item) => item.id), ["settings.admin"], "no Apply in the title bar");
    assert.deepEqual(spec.title.crumbs(), ["Personalization", "Appearance"]);
  } finally { component.destroy(); }
});

test("Back skips pages that are no longer shown and does not record itself", async () => {
  const opened = [];
  const shell = shellStub({ panelHistory: ["wifi", "security"], openPanel(tab) { opened.push({ tab, back: this._navigatingBack }); } });
  assert.equal(await shell.goBack(), "wifi");
  assert.deepEqual(opened, [{ tab: "wifi", back: true }]);
  assert.deepEqual(shell.panelHistory, []);
  assert.equal(await shell.goBack(), null);
});

test("settings.search.open opens the highlighted search result, as Enter does, and refuses with no match", async () => {
  const component = settingsComponent();
  try {
    const { shell } = searchShell();
    shell.destroy = () => {};
    component.settingsShell = shell; component.rpc = async () => ({});
    component.openPanel = async (id) => { shell.activeTab = id; return { panelId: id }; };
    component.uiController = controllerFixture();
    component.initializeCapabilities(); component.markCapabilitiesReady();
    shell.filterPanels("wi");
    assert.deepEqual(component.applicationContract.read("settings.state").value.searchResults, ["wifi"]);
    assert.equal(component.applicationContract.read("settings.state").value.searchHighlight, "wifi");
    const outcome = await component.applicationContract.execute("settings.search.open", {});
    assert.equal(outcome.verification.passed, true);
    assert.equal(shell.activeTab, "wifi");
    shell.filterPanels("nothing here");
    await assert.rejects(component.applicationContract.execute("settings.search.open", {}), { code: "TARGET_NOT_FOUND" });
  } finally { component.destroy(); }
});
