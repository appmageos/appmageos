import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { ComponentBase } from "../../system-ui-server/src/client/core/ComponentBase.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

function controller() {
  const live = Object.assign(Object.create(UiController.prototype), {
    instanceId: "quick-controller", generation: 1, commands: new Map(), controls: new Map(), readinessPhase: "ready", register() {}
  });
  live.runtimeContext = () => ({ controllerInstanceId: live.instanceId, generation: live.generation, readinessPhase: live.readinessPhase });
  return live;
}

test("Quick Settings owns its scope, gates shared readiness and closes without destroying its parent", async () => {
  const live = controller(), parent = new ApplicationContract();
  parent.addFeature({ id: "fixture.parent", states: [{ id: "fixture.parent.state", description: "Parent fixture", inputSchema: { type: "object", additionalProperties: false }, read: () => ({ retained: true }) }] });
  parent.connectUi(live);
  let view = "main";
  const owner = new OsQuickSettings({ appClient: {}, applicationContract: parent });
  owner.uiController = live;
  owner.active = true; owner.container = { isConnected: true };
  owner.showPowerView = () => {};
  owner.readAgentView = () => ({ active: owner.active, view });
  owner.selectQuickView = async selected => { view = selected; };
  owner.initializeCapabilities();
  assert.notEqual(owner.applicationContract, parent);
  const first = owner._componentCapabilityInstanceId;
  const operation = { kind: "command", id: "desktop.quick.view.select", componentInstanceId: first, value: { view: "power" } };
  await assert.rejects(live.executeSemantic(operation), { code: "TARGET_NOT_READY" });
  // The actual shared initialization boundary, without starting network/audio
  // producers. Full Quick Settings mount is covered by the native live proof.
  await ComponentBase.prototype.initialize.call(owner);
  assert.equal((await live.executeSemantic(operation)).verification.passed, true);
  assert.equal(view, "power");
  const observed = await live.executeSemantic({ kind: "command", id: "app.state.read", value: { id: "desktop.quick.state", input: {} } });
  assert.equal(observed.result.value.view, "power");
  owner.container = null; owner.destroy();
  assert.equal(live.commands.size, 2, "Only the parent's state/events adapters remain");
  assert.notEqual(parent.destroyed, true);
  assert.equal(parent.read("fixture.parent.state").value.retained, true);
  assert.throws(() => owner.selectView({ view: "main" }), { code: "CONTRACT_CLOSED" });
  const replacement = new OsQuickSettings({ appClient: {} }); replacement.uiController = live;
  await ComponentBase.prototype.initialize.call(replacement);
  assert.notEqual(replacement._componentCapabilityInstanceId, first);
  await assert.rejects(live.executeSemantic(operation), { code: "COMMAND_NOT_FOUND" });
  replacement.destroy(); parent.destroy();
  assert.equal(live.commands.size, 0);
});

test("Quick Settings fields generate exact schemas, identity and verifier metadata without a Feature factory", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const component = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsQuickSettings.js");
  const result = await extractComponentCapabilities(component, root, { packageRoot: path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client") });
  assert.deepEqual(result.commands.map(item => item.id), ["desktop.quick.account.device.remote.open", "desktop.quick.account.devices.manage", "desktop.quick.account.devices.refresh", "desktop.quick.account.link.retry",
    "desktop.quick.audio.mute.set", "desktop.quick.audio.read", "desktop.quick.audio.volume.set", "desktop.quick.view.select"]);
  assert.deepEqual(result.states.map(item => item.id), ["desktop.quick.account.devices.state", "desktop.quick.audio.state", "desktop.quick.state"]);
  // Opening remote desktop to another computer leaves this machine; the Assistant asks first.
  assert.equal(result.commands.find(item => item.id === "desktop.quick.account.device.remote.open").risk, "outward");
  assert.equal(result.commands.find(item => item.id === "desktop.quick.account.devices.refresh").risk, "read");
  assert.ok(result.commands.every(item => item.component === "OsQuickSettings" && item.verification && item.inputSchema));
  assert.equal(result.commands.find(item => item.id.endsWith("volume.set")).inputSchema.properties.value.maximum, 100);
  assert.deepEqual(result.gaps, []);
});

test("Launcher and Notifications also derive complete owner-field schemas with stable identities", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  for (const [name, commands, states] of [["OsAppLauncher", 3, 1], ["OsNotificationCenter", 3, 2]]) {
    const result = await extractComponentCapabilities(path.join(root, `subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/${name}.js`), root, { packageRoot: path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client") });
    assert.equal(result.commands.length, commands); assert.equal(result.states.length, states);
    assert.ok(result.commands.every(item => item.component === name && item.verification && item.inputSchema));
    assert.deepEqual(result.gaps, []);
  }
});

test("nested popup owners derive their fields within the real shared source boundary", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const components = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client");
  for (const [module, commands, gaps] of [["CloudSyncOverlay", 4, []], ["AgentTriggerOverlay", 5, []],
    ["SystemMonitorOverlay", 5, ["desktop.monitor.widget.move", "desktop.monitor.widget.visibility.set"]],
    ["TaskRunnerOverlay", 4, ["desktop.tasks.interaction.respond", "desktop.tasks.job.control"]]]) {
    const result = await extractComponentCapabilities(path.join(components, "components/overlays", `${module}.js`), root, { packageRoot: components });
    assert.equal(result.commands.length, commands); assert.equal(result.states.length, 1);
    assert.ok(result.commands.every(item => item.verification));
    // Imported shared-core schemas/dynamic metric projection are deliberately
    // unknown in static extraction, not guessed; full runtime schemas remain.
    assert.deepEqual(result.gaps.map(item => item.id), gaps);
  }
});

// The account detail showed "Control channel: Offline" while the user was connected through it:
// it drew the status cached when the menu opened (2026-12-04). Opening it asks again.
test("the AppMage Account detail asks for fresh status when it opens", async () => {
  const el = () => ({ classList: { add() {}, remove() {}, contains: () => false, toggle() {} }, dataset: {}, querySelector: () => null });
  const parts = { "#quick-detail": el(), ".os-sliders-container": el(), ".os-quick-grid": el(), "#quick-pro-account": el() };
  const root = { querySelector: (sel) => parts[sel] || null };
  const qs = Object.create(OsQuickSettings.prototype);
  const drawn = [];
  qs.renderProAccountDetail = (_root, status) => drawn.push(status.agentConnected);
  qs.rpc = async (method) => (method === "SupernetRpc.getStatus" ? { agentConnected: true } : null);
  qs.showProAccountDetail(root, { agentConnected: false }, () => {});
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(drawn.at(-1), true, "the detail ends on the fresh status");
  assert.equal(qs.proStatus?.agentConnected, true);
});

// 0.3.0 test laptop: the mesh tile appeared while the panel was drawn; render() built the new panel with the old one
// still connected, the power button's control id collided, and the redraw stopped (power dead, mesh stale).
test("a redraw releases the old panel's controls before the new buttons take their ids", () => {
  const qs = new OsQuickSettings({ appClient: {} });
  const node = parent => ({ isConnected: true, parent, setAttribute() {}, removeAttribute() {} });
  const oldRoot = { contains: el => el?.parent === oldRoot };
  const newRoot = { contains: el => el?.parent === newRoot };
  qs.registerAgentControl(node(oldRoot), { id: "desktop.quick.view.power" });
  assert.throws(() => qs.registerAgentControl(node(newRoot), { id: "desktop.quick.view.power" }), /Duplicate connected agent control/);
  qs.releaseControlsIn(oldRoot);
  assert.doesNotThrow(() => qs.registerAgentControl(node(newRoot), { id: "desktop.quick.view.power" }));
  const other = { contains: () => false };
  qs.releaseControlsIn(other);
  assert.throws(() => qs.registerAgentControl(node(oldRoot), { id: "desktop.quick.view.power" }), /Duplicate/, "controls outside the old panel stay");
});

test("render() releases the previous panel before building the new one", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  assert.match(src, /async render\(\) \{\s*this\.applyStyles\(\);[\s\S]{0,400}?this\.releaseControlsIn\(this\.container\);\s*const root = this\.el\("section"/);
});

// 0.3.0 test laptop, 2026-12-19 (first login): the mesh joined while the panel was drawn; refreshMeshTile built a new
// panel with render() and never put it on screen, so the power page and mesh tile went to an unseen panel.
test("a redraw puts the new panel in the old one's place and rebinds an open panel", async () => {
  const qs = Object.create(OsQuickSettings.prototype);
  const swaps = [];
  const old = { isConnected: true, replaceWith: el => swaps.push(el) };
  const fresh = { isConnected: false };
  qs.container = old;
  qs.render = async () => { qs.container = fresh; return fresh; };
  const bound = [];
  qs.bindQuickAudioControls = el => bound.push(el);
  qs.refreshLiveControls = () => bound.push("live");
  qs.active = true;
  assert.equal(await qs.redraw(), fresh);
  assert.deepEqual(swaps, [fresh], "the old panel is replaced on the page");
  assert.deepEqual(bound, [fresh, "live"], "an open panel's controls are bound on the new one");
  // A panel not on the page yet (first render) is just built.
  const loose = Object.create(OsQuickSettings.prototype);
  loose.render = async () => fresh;
  loose.active = false;
  assert.equal(await loose.redraw(), fresh);
});

test("the mesh tile's re-render goes through redraw(), never a bare render()", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async refreshMeshTile()"), src.indexOf("async redraw()"));
  assert.match(body, /await this\.redraw\(\);/);
  assert.doesNotMatch(body, /await this\.render\(\)/);
});
