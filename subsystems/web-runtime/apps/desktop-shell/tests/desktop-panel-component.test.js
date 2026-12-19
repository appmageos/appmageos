import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ComponentBase } from "../../system-ui-server/src/client/core/ComponentBase.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";
import { WindowControlsApplet } from "../src/client/components/applets/WindowControlsApplet.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

function liveController() {
  const live = Object.assign(Object.create(UiController.prototype), {
    instanceId: "panel-controller", generation: 1, commands: new Map(), controls: new Map(), readinessPhase: "ready", register() {}
  });
  live.runtimeContext = () => ({ controllerInstanceId: live.instanceId, generation: live.generation, readinessPhase: live.readinessPhase });
  return live;
}

test("Window Controls owns a readiness-gated scope, refuses ambiguity and never retires its panel", async () => {
  const live = liveController(), panel = new OsDesktopPanel({ panelId: "owned", appClient: {} });
  panel.uiController = live; await ComponentBase.prototype.initialize.call(panel);
  let windows = [{ id: "7", nativeIncarnation: "native-7", minimized: false }];
  const children = [];
  try {
    for (const appletId of ["first", "second"]) {
      const child = new WindowControlsApplet({ panel, appClient: panel.appClient });
      child.uiController = live;
      child.element = { isConnected: true, querySelector: () => null };
      child.agentWindowTarget = { windowId: "7", nativeIncarnation: "native-7" };
      child.rpc = async (method, value) => {
        if (method.endsWith("listWindows")) return structuredClone(windows);
        assert.equal(value.expectedIncarnation, "native-7"); windows = [];
        return { phase: "dispatched" };
      };
      panel.applets.set(appletId, child); children.push(child);
      child.initializeCapabilities();
    }
    const [first, second] = children;
    const args = { appletId: "first", appletInstanceId: first.agentWindowControlsInstanceId, windowId: "7", nativeIncarnation: "native-7", action: "close" };
    const operation = { kind: "command", id: "desktop.panel.window.action", componentInstanceId: first._componentCapabilityInstanceId, value: args };
    await assert.rejects(live.executeSemantic(operation), { code: "TARGET_NOT_READY" });
    await ComponentBase.prototype.initialize.call(first);
    await ComponentBase.prototype.initialize.call(second);
    assert.notEqual(first.applicationContract, panel.applicationContract);
    assert.notEqual(first.applicationContract, second.applicationContract);
    await assert.rejects(live.executeSemantic({ ...operation, componentInstanceId: undefined }), { code: "AMBIGUOUS_TARGET" });
    await assert.rejects(first.performWindowAction({ ...args, appletId: "second" }), { code: "STALE_TARGET" });
    assert.equal((await live.executeSemantic(operation)).verification.passed, true);
    const projection = panel.panelState().applets.find(item => item.id === "first").windowControls;
    assert.equal(projection.componentInstanceId, first._componentCapabilityInstanceId);
    first.destroy();
    await assert.rejects(live.executeSemantic(operation), { code: "COMMAND_NOT_FOUND" });
    assert.notEqual(panel.applicationContract.destroyed, true);
    assert.notEqual(second.applicationContract.destroyed, true);
    assert.equal(panel.panelState().panelId, "owned");
  } finally { for (const child of children) child.destroy(); panel.destroy(); }
  assert.equal(live.commands.size, 0);
});

test("dock command is scoped to its own mounted placement and closed wrappers cannot dispatch", () => {
  const dock = new OsDesktopDock({ appletId: "center-dock" });
  dock.element = { isConnected: true, querySelectorAll: () => [{ dataset: { appId: "owned-app" } }] };
  dock.allApps = [{ id: "owned-app" }];
  const args = { appletId: "center-dock", dockInstanceId: dock.agentDockInstanceId, appId: "owned-app" };
  assert.equal(dock.assertDockTarget(args).dock, dock);
  assert.throws(() => dock.assertDockTarget({ ...args, appletId: "other-placement" }), { code: "TARGET_NOT_FOUND" });
  assert.throws(() => dock.assertDockTarget({ ...args, dockInstanceId: "retired" }), { code: "STALE_TARGET" });
  const contract = dock.initializeCapabilities();
  assert.ok(contract.commands.has("desktop.dock.context.open"));
  // Isolate shared scope retirement from the dock's unrelated DOM teardown.
  ComponentBase.prototype.destroy.call(dock);
  assert.throws(() => dock.openContextMenu({ ...args, requestId: "owned-request" }), { code: "CONTRACT_CLOSED" });
});

test("panel, dock and controls generate complete schemas from their actual owner fields", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const boundary = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client");
  for (const [module, ids, states] of [
    ["components/panel/OsDesktopPanel", ["desktop.panel.overlay.toggle"], ["desktop.panel.state"]],
    ["components/panel/OsDesktopDock", ["desktop.dock.context.open"], []],
    ["components/applets/WindowControlsApplet", ["desktop.panel.window.action"], []]
  ]) {
    const contract = await extractComponentCapabilities(path.join(boundary, `${module}.js`), root, { packageRoot: boundary });
    assert.deepEqual(contract.commands.map(item => item.id), ids);
    assert.deepEqual(contract.states.map(item => item.id), states);
    assert.ok(contract.commands.every(item => item.verification && item.inputSchema));
    assert.deepEqual(contract.gaps, []);
  }
});
