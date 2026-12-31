import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

function fixture() {
  const owner = createCanvasFixture({ t: value => value });
  const target = { widgetId: "owned", workspace: "0,0", appId: "org.appmage.Settings" };
  const widget = { id: target.widgetId, type: "quicklinks", links: [{ appId: target.appId, label: "Settings" }] };
  owner.currentWorkspaceKey = target.workspace; owner.layout = { widgets: [widget] };
  owner.isOnCurrentWorkspace = () => true;
  const native = { appId: target.appId, windowInstanceId: "window-a", nativeIncarnation: "native-a", id: 7 };
  const calls = []; let errorNode;
  const body = { querySelector: () => errorNode, appendChild: node => { errorNode = node; } };
  owner.element = { querySelectorAll: () => [{ dataset: { widgetId: "owned" }, querySelector: () => body }] };
  owner.el = () => ({ dataset: {}, setAttribute(name, value) { this[name] = value; } });
  owner.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method.endsWith("launchApp")) return { success: true, windowInstanceId: native.windowInstanceId };
    if (method.endsWith("listWindows")) return [structuredClone(native)];
    throw new Error("Unexpected RPC");
  };
  const contract = owner.initializeCapabilities();
  return { owner, contract, widget, target, native, calls, error: () => errorNode };
}

test("Quick Links shares native launch verification without popup dismissal or invented readiness", async () => {
  const f = fixture();
  try {
    const result = await f.contract.execute("desktop.widget.quicklinks.open", f.target);
    assert.equal(result.verification.passed, true);
    assert.equal(result.verification.evidence.scope, "exact-native-window-not-app-readiness");
    assert.equal(result.result.nativeIncarnation, f.native.nativeIncarnation);
    assert.deepEqual(f.calls[0].params, { startupIntent: "default", id: f.target.appId });
    assert.equal(f.owner.readWidgetQuickLinks(f.target).error, null);
    f.widget.links.push({ appId: f.target.appId });
    await assert.rejects(f.contract.execute("desktop.widget.quicklinks.open", f.target), { code: "AMBIGUOUS_TARGET" });
    f.widget.links.pop();
    await assert.rejects(f.contract.execute("desktop.widget.quicklinks.open", { ...f.target, workspace: "stale" }), { code: "STALE_TARGET" });
    await assert.rejects(f.contract.execute("desktop.widget.quicklinks.open", { ...f.target, appId: "missing" }), { code: "TARGET_NOT_FOUND" });
    assert.equal(f.calls.filter(item => item.method.endsWith("launchApp")).length, 1);
  } finally { f.contract.destroy(); }
});

test("Quick Links errors are words on screen and typed codes in the state; replaced widget/native identity cannot verify", async () => {
  const f = fixture();
  try {
    f.owner.rpc = async () => { throw Object.assign(new Error("private backend detail"), { code: "BACKEND_UNAVAILABLE" }); };
    await assert.rejects(f.contract.execute("desktop.widget.quicklinks.open", f.target), { code: "BACKEND_UNAVAILABLE" });
    assert.equal(f.error().textContent, "Couldn't open"); assert.equal(f.error().role, "alert");
    assert.deepEqual(f.owner.readWidgetQuickLinks(f.target).error, { code: "BACKEND_UNAVAILABLE" });
    assert.equal(JSON.stringify(f.owner.readWidgetQuickLinks(f.target)).includes("private backend detail"), false);
    f.owner.rpc = async method => {
      if (method.endsWith("launchApp")) { f.owner.layout.widgets = [structuredClone(f.widget)]; return { success: true, windowInstanceId: "window-a" }; }
      return [f.native];
    };
    await assert.rejects(f.contract.execute("desktop.widget.quicklinks.open", f.target), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});

test("Quick Links actual button bindings reference the same command and exact app ID", () => {
  const f = fixture(); const bindings = [];
  f.owner.bindCommand = (element, binding) => bindings.push(binding);
  const body = { dataset: {}, querySelectorAll: () => [{ dataset: { appId: f.target.appId } }] };
  try {
    f.owner.renderQuickLinksWidget(body, f.widget);
    assert.equal(bindings.length, 1); assert.equal(bindings[0].commandId, "desktop.widget.quicklinks.open");
    assert.deepEqual(bindings[0].input(), f.target);
  } finally { f.contract.destroy(); }
});
