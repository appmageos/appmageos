import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { settingsComponent } from "./helpers/settings-component-fixture.js";
import { searchShell } from "./helpers/settings-search-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

function controllerFixture() {
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "settings-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  return controller;
}
function prepare() {
  const component = settingsComponent(), { shell, buttons, input } = searchShell();
  Object.assign(shell, { activeTab: "appearance", panelLoadState: { panelId: "appearance", loadId: 1, phase: "ready" },
    panelsMetadata: [{ id: "appearance" }, { id: "wifi" }, { id: "security", adminOnly: true }],
    config: { onStateChange() { for (const listener of component._stateListeners) listener(); } },
    isPanelVisible: () => true, destroy() {} });
  component.settingsShell = shell; component.uiController = controllerFixture(); component.rpc = async () => ({});
  component.initializeCapabilities();
  return { component, shell, buttons, input, contract: component.applicationContract };
}

test("Settings helpers register once, gate readiness, reject duplicate owners and dispose", async () => {
  const { component, shell } = prepare();
  const controller = component.uiController;
  const state = { kind: "command", id: "app.state.read", value: { id: "settings.state" } };
  try {
    assert.equal(component.initializeCapabilities(), component.applicationContract);
    await assert.rejects(controller.executeSemantic(state), { code: "TARGET_NOT_READY" });
    component.markCapabilitiesReady();
    assert.equal((await controller.executeSemantic(state)).result.value.activePanel, "appearance");
    shell.activeTab = "wifi";
    assert.equal(component.applicationContract.read("settings.state").value.activePanel, "wifi", "reads actual shell, no cached Domain");
    const sibling = settingsComponent(); sibling.settingsShell = shell; sibling.uiController = controller; sibling.rpc = async () => ({});
    sibling.initializeCapabilities(); sibling.markCapabilitiesReady();
    try { await assert.rejects(controller.executeSemantic(state), { code: "AMBIGUOUS_TARGET" }); }
    finally { sibling.destroy(); }
  } finally { component.destroy(); }
  assert.equal(controller.commands.size, 0); assert.equal(component._stateListeners.size, 0);
});

test("Settings search is verified against actual rendered state and emits subscriptions", async () => {
  const { component, contract, buttons, shell } = prepare(); component.markCapabilitiesReady();
  // The title bar shows the shell's query after its sync, like AppTitlebar's search item.
  let shown = "";
  component.titlebar = { shownValue: (id) => (id === "settings.search.set" ? shown : null), sync: () => { shown = shell.searchQuery; }, destroy() {} };
  try {
    const outcome = await contract.execute("settings.search.set", { query: "Wi-Fi" });
    assert.equal(outcome.verification.passed, true); assert.equal(shown, "Wi-Fi");
    assert.deepEqual(buttons.map(button => button.style.display), ["none", "flex", "none"]);
    assert.equal(contract.read("settings.state").value.searchQuery, "Wi-Fi");
    assert.ok(contract.events({}).events.length > 0, "real shell changes notify the shared event journal");
    shown = "wrong";
    assert.equal(contract.commands.get("settings.search.set").verify({ query: "Wi-Fi" }).passed, false);
    for (const value of ["wifi", { query: "x", extra: true }, { query: "x".repeat(257) }])
      await assert.rejects(contract.execute("settings.search.set", value), { code: "INVALID_COMMAND_INPUT" });
  } finally { component.destroy(); }
});

test("Settings admin command awaits actual approval result, not a dispatched click", async () => {
  const { component, shell, contract } = prepare(); component.markCapabilitiesReady();
  try {
    shell.toggleAdmin = async () => { shell.elevationToken = "synthetic-test-token"; };
    assert.equal((await contract.execute("settings.admin.toggle", {})).verification.passed, true);
    shell.toggleAdmin = async () => { throw new Error("approval cancelled"); };
    await assert.rejects(contract.execute("settings.admin.toggle", {}), /approval cancelled/);
    shell.toggleAdmin = async () => {};
    await assert.rejects(contract.execute("settings.admin.toggle", {}), { code: "VERIFICATION_FAILED" });
  } finally { component.destroy(); }
});

test("Settings helper schemas are deterministically extracted and equal runtime validation", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const source = fileURLToPath(new URL("../src/client/components/OsSettingsApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(source, root, { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  assert.deepEqual(extracted.gaps, []);
  const { component, contract } = prepare();
  try {
    const actual = contract.describe();
    for (const kind of ["commands", "states"]) {
      assert.deepEqual(extracted[kind].map(row => row.id).sort(), actual[kind].map(row => row.id).sort());
      for (const row of extracted[kind]) assert.deepEqual(row.inputSchema, actual[kind].find(item => item.id === row.id).inputSchema, row.id);
    }
    assert.equal(extracted.commands.length, 5); assert.equal(extracted.states.length, 2);
  } finally { component.destroy(); }
});
