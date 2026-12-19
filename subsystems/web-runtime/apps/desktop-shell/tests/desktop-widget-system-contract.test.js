import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
function fixture() {
  const owner = createCanvasFixture(), widget = { id: "owned", type: "system", workspace: "0,0", custom: "keep" };
  owner.layout = { widgets: [widget] }; owner.currentWorkspaceKey = "0,0"; owner.isOnCurrentWorkspace = item => item.workspace === "0,0";
  owner.rerender = async () => {}; owner.saveLayout = () => {};
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); }; owner.rpc = async () => saved;
  owner.initializeCapabilities();
  owner.t = value => value; owner.escape = value => value;
  return { owner, widget, contract: owner.applicationContract, target: { widgetId: "owned", workspace: "0,0" } };
}
const snapshot = { summary: { health: { label: "Owned health" }, cpuUsage: 20, memory: { totalBytes: 10, usedBytes: 3 }, uptimeSeconds: 100, loadAverage: [1] } };
test("explicit empty metric selection does not render all four defaults", () => {
  const f = fixture(), body = { dataset: {} };
  f.widget.metrics = []; f.owner.renderSystemWidget(body, f.widget, snapshot);
  assert.doesNotMatch(body.innerHTML, /<progress|bi-bar-chart-line/u);
  delete f.widget.metrics; f.owner.renderSystemWidget(body, f.widget, snapshot);
  assert.match(body.innerHTML, /<progress/u); assert.match(body.innerHTML, /bi-bar-chart-line/u);
  f.contract.destroy();
});
test("existing system metrics use bounded shared configuration and saved verification", async () => {
  const f = fixture();
  try {
    const result = await f.contract.execute("desktop.widget.system.metrics.set", { ...f.target, value: ["memory", "cpu"] });
    assert.equal(result.verification.passed, true); assert.deepEqual(f.owner.readWidgetSystem(f.target).metrics, ["cpu", "memory"]);
    assert.equal(f.widget.custom, "keep");
    for (const value of [["bad"], ["cpu", "cpu"], "cpu", [1]]) {
      const before = structuredClone(f.widget);
      await assert.rejects(f.contract.execute("desktop.widget.system.metrics.set", { ...f.target, value })); assert.deepEqual(f.widget, before);
    }
    await assert.rejects(f.contract.execute("desktop.widget.system.metrics.set", { ...f.target, workspace: "stale", value: [] }), { code: "STALE_TARGET" });
    f.owner.layout.widgets.push(structuredClone(f.widget));
    await assert.rejects(f.contract.execute("desktop.widget.system.metrics.set", { ...f.target, value: [] }), { code: "AMBIGUOUS_TARGET" });
    f.owner.layout.widgets.pop(); f.owner.flushLayout = async () => {};
    await assert.rejects(f.contract.execute("desktop.widget.system.metrics.set", { ...f.target, value: [] }), { code: "VERIFICATION_FAILED" });
  } finally { f.contract.destroy(); }
});

test("remote native-control refresh cannot replace the telemetry body or resurrect unchecked metrics", async () => {
  const f = fixture(), rows = [], body = { dataset: {}, appendChild: row => rows.push(row) };
  f.owner.systemMetricsSnapshot = snapshot; f.widget.metrics = [];
  f.owner.element = { querySelector: () => body };
  f.owner.el = () => ({ querySelectorAll: () => [] });
  f.owner.rpc = async method => { assert.equal(method, "SystemRpc.getSystemControls"); return { volume: 40, wifiStatus: { connected: false } }; };
  await f.owner.refreshRemoteWidgets();
  assert.match(body.innerHTML, /system-widget-health/u); assert.doesNotMatch(body.innerHTML, /<progress/u);
  assert.equal(rows.length, 1); assert.match(rows[0].innerHTML, /data-settings-tab="wifi"/u);
  const before = body.innerHTML;
  f.owner.rpc = async () => { f.owner.layout.widgets = []; return {}; };
  await f.owner.refreshRemoteWidgets(); assert.equal(body.innerHTML, before);
  f.contract.destroy();
});

test("system Settings shortcuts require live control sample and preserve exact widget/native launch identity", async () => {
  const f = fixture(), target = { ...f.target, view: "wifi" }, native = { appId: "org.appmage.Settings", windowInstanceId: "owned-settings", id: 7, nativeIncarnation: "native-7" };
  try {
    await assert.rejects(f.contract.execute("desktop.widget.system.settings.open", target), { code: "CONTROL_NOT_ACTIONABLE" });
    f.owner._systemControlSamples = new WeakMap([[f.widget, { wifi: "private network" }]]);
    assert.deepEqual(f.owner.readWidgetSystemSettings(f.target), { views: ["wifi", "audio", "bluetooth", "display"], error: null });
    f.owner.rpc = async (method, input) => {
      if (method.endsWith("launchApp")) { assert.deepEqual(input, { id: "org.appmage.Settings", tab: "wifi" }); return { success: true, windowInstanceId: "owned-settings" }; }
      return [native];
    };
    const outcome = await f.contract.execute("desktop.widget.system.settings.open", target);
    assert.equal(outcome.verification.passed, true); assert.equal(outcome.result.view, "wifi");
    assert.equal(outcome.verification.evidence.scope, "exact-native-window-not-app-readiness");
    await assert.rejects(f.contract.execute("desktop.widget.system.settings.open", { ...target, view: "unknown" }), { code: "INVALID_COMMAND_INPUT" });
    f.owner.rpc = async () => ({ success: false });
    await assert.rejects(f.contract.execute("desktop.widget.system.settings.open", target), { code: "VERIFICATION_FAILED" });
    assert.deepEqual(f.owner.readWidgetSystemSettings(f.target).error, { code: "VERIFICATION_FAILED" });
    f.owner.rpc = async () => { f.owner.layout.widgets = []; return { success: true, windowInstanceId: "owned-settings" }; };
    await assert.rejects(f.contract.execute("desktop.widget.system.settings.open", target), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});
