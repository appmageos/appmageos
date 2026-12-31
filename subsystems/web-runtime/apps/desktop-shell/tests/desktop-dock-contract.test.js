import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { assertMenuBuilderTarget } from "../src/client/DesktopMenuTarget.js";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

const args = { appletId: "dock", dockInstanceId: "dock-1", appId: "app-a", requestId: "owned-menu" };

test("dock startup human executor awaits owning mutation and requires canonical readback", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  const calls = []; let resolve; let actual = false;
  root.rpc = (method, value) => {
    calls.push({ method, value });
    return method.endsWith("toggleAppAutostart") ? new Promise(done => { resolve = done; }) : Promise.resolve(actual);
  };
  const pending = root.handleContextMenuAction({ action: "startup_app_add", appId: "owned" });
  assert.equal(calls.length, 1); actual = true; resolve({ success: true });
  assert.deepEqual(await pending, { success: true, enabled: true, verificationScope: "startup-entry-existence" });
  assert.equal(calls[1].method, "SystemRpc.isAppAutostart");
  root.rpc = async method => method.endsWith("toggleAppAutostart") ? { success: true } : true;
  await assert.rejects(root.handleContextMenuAction({ action: "startup_app_remove", appId: "owned" }), { code: "READBACK_FAILED" });
  root.rpc = async () => ({ success: false });
  await assert.rejects(root.handleContextMenuAction({ action: "startup_app_remove", appId: "owned" }), { code: "CONTROL_FAILED" });
});

test("dock context model retains exact native targets and a finite Close All snapshot", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  root.windows = [{ id: "component-1", appId: "app-a", title: "C" }];
  root.rpc = async method => method.endsWith("listWindows") ? [{ id: "7", appId: "app-a", nativeIncarnation: "observed", title: "N" }] : false;
  root.spawnNativeContextMenu = async (_x, _y, _type, items) => items;
  root.t = (key) => key;
  const items = await root.showDockContextMenu(0, 0, { id: "app-a" }, false);
  assert.equal(items.find(item => item.winType === "native").nativeIncarnation, "observed");
  assert.deepEqual(items.find(item => item.action === "close_all").targets, [
    { id: "component-1", type: "component" }, { id: "7", type: "native", nativeIncarnation: "observed" }
  ]);
});

test("dock context focus refuses unbound or replaced targets before native dispatch", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  let incarnation = "replacement"; const calls = [];
  root.rpc = async (method, payload) => {
    if (method.endsWith("listWindows")) return [{ id: "7", appId: "app-a", nativeIncarnation: incarnation }];
    calls.push(payload); return { phase: "dispatched" };
  };
  const input = { action: "focus_instance", appId: "app-a", winType: "native", winId: "7", nativeIncarnation: "observed" };
  await assert.rejects(root.handleContextMenuAction({ ...input, nativeIncarnation: undefined }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(root.handleContextMenuAction(input), { code: "STALE_TARGET" });
  assert.deepEqual(calls, []);
  incarnation = "observed";
  assert.equal((await root.handleContextMenuAction(input)).phase, "dispatched");
  assert.deepEqual(calls, [{ id: "7", expectedIncarnation: "observed", action: "activate" }]);
});

test("dock Close All does not adopt late windows and preflights the complete snapshot", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  root.windows = []; const calls = [];
  let windows = [{ id: "7", appId: "app-a", nativeIncarnation: "observed" }, { id: "8", appId: "app-a", nativeIncarnation: "late" }];
  root.rpc = async (method, payload) => { if (method.endsWith("listWindows")) return windows; calls.push(payload); return { phase: "dispatched" }; };
  const targets = [{ id: "7", type: "native", nativeIncarnation: "observed" }];
  const result = await root.handleContextMenuAction({ action: "close_all", appId: "app-a", targets });
  assert.equal(result.phase, "dispatched");
  assert.deepEqual(calls, [{ id: "7", expectedIncarnation: "observed", action: "close" }]);
  calls.length = 0; windows = [...windows, { id: "9", appId: "app-a", nativeIncarnation: "new" }];
  await assert.rejects(root.handleContextMenuAction({ action: "close_all", appId: "app-a", targets: [...targets, { id: "9", type: "native", nativeIncarnation: "old" }] }), { code: "STALE_TARGET" });
  assert.deepEqual(calls, []);
  await assert.rejects(root.handleContextMenuAction({ action: "close_all", appId: "app-a", targets: [...targets, ...targets] }), { code: "AMBIGUOUS_TARGET" });
});

test("dock context refuses unavailable, ambiguous, wrong-app and unconfirmed native effects", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  const target = { id: "7", type: "native", nativeIncarnation: "observed" };
  const win = { id: "7", appId: "app-a", nativeIncarnation: "observed" };
  for (const [inventory, code] of [[null, "STATE_UNAVAILABLE"], [[], "TARGET_NOT_FOUND"], [[win, win], "AMBIGUOUS_TARGET"], [[{ ...win, appId: "other-app" }], "STALE_TARGET"]]) {
    let effects = 0;
    root.rpc = async method => { if (method.endsWith("listWindows")) return inventory; effects++; };
    await assert.rejects(root.dispatchDockWindowTargets("app-a", [target], "close"), { code });
    assert.equal(effects, 0);
  }
  root.rpc = async method => method.endsWith("listWindows") ? [win] : { phase: "rejected" };
  await assert.rejects(root.dispatchDockWindowTargets("app-a", [target], "close"), { code: "DISPATCH_NOT_CONFIRMED", dispatchedCount: 0 });
});

test("dock context rejects desktop reconnect during lookup without dispatch", async () => {
  const previous = globalThis.window;
  globalThis.window = { __appmageUiController: { generation: 1 } };
  const root = Object.create(OsDesktopRoot.prototype); let effects = 0;
  root.rpc = async method => {
    if (method.endsWith("listWindows")) { globalThis.window.__appmageUiController.generation++; return [{ id: "7", appId: "app-a", nativeIncarnation: "observed" }]; }
    effects++;
  };
  try {
    await assert.rejects(root.dispatchDockWindowTargets("app-a", [{ id: "7", type: "native", nativeIncarnation: "observed" }], "activate"), { code: "STALE_TARGET" });
    assert.equal(effects, 0);
  } finally { globalThis.window = previous; }
});

test("dock native activation uses the observed incarnation and rejects replacement before dispatch", async () => {
  const dock = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(dock, "log", { value: { warn() {} } });
  Object.assign(dock, { element: { isConnected: true }, agentDockInstanceId: "dock-owned" });
  const target = { id: "7", nativeIncarnation: "observed", appId: "app-a", active: false, minimized: true };
  const calls = [];
  let actual = { ...target, nativeIncarnation: "replacement" };
  dock.rpc = async (method, payload) => {
    if (method.endsWith("listWindows")) return [{ ...actual }];
    calls.push(payload); actual.active = true; actual.minimized = false;
    return { phase: "dispatched" };
  };
  await assert.rejects(dock.performCompositorAction(target, "activate"), { code: "STALE_TARGET" });
  assert.equal(calls.length, 0);
  actual = { ...target };
  const result = await dock.performCompositorAction(target, "activate");
  assert.equal(result.verified, true);
  assert.deepEqual(calls, [{ id: "7", expectedIncarnation: "observed", action: "activate" }]);
});

test("dock refuses unbound native targets, false dispatch and remount without choosing a newer window", async () => {
  const dock = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(dock, "log", { value: { warn() {} } });
  Object.assign(dock, { element: { isConnected: true }, agentDockInstanceId: "dock-owned" });
  const target = { id: "7", nativeIncarnation: "observed", active: false, minimized: false };
  const calls = [];
  dock.rpc = async (method, payload) => { calls.push(method); return method.endsWith("listWindows") ? [{ ...target }] : { phase: "rejected" }; };
  await assert.rejects(dock.performCompositorAction("7", "activate"), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(calls.length, 0);
  await assert.rejects(dock.performCompositorAction(target, "activate"), { code: "DISPATCH_NOT_CONFIRMED" });
  dock.rpc = async () => { dock.agentDockInstanceId = "new-dock"; return [{ ...target }]; };
  await assert.rejects(dock.performCompositorAction(target, "activate"), { code: "STALE_TARGET" });
});

test("production dock window projection retains native incarnation for cycling and previews", () => {
  const dock = Object.create(OsDesktopDock.prototype);
  Object.assign(dock, { runningStates: {}, allApps: [{ id: "app-a" }], launchingAppIds: new Set(), reconcileDockItems() {} });
  dock.reconcileCompositorWindowsFromData({}, [{ id: "7", appId: "app-a", nativeIncarnation: "observed", nativeAppId: "other.native", launchMode: "native", active: true, minimized: false }]);
  assert.equal(dock.runningStates["app-a"].windows[0].nativeAppId, "other.native");
  assert.equal(dock.runningStates["app-a"].windows[0].nativeIncarnation, "observed");
});

test("dock hover hands raw window identity to the preview card, anchored in output coordinates", async () => {
  const calls = [];
  const dock = Object.create(OsDesktopDock.prototype);
  Object.assign(dock, {
    panelContext: { position: "top" },
    surfaceOriginOnOutput: () => ({ x: 100, y: 0 }),
    rpc: async (method, input) => { calls.push({ method, input }); return { requestId: "r1", generation: 4 }; }
  });
  await dock.showHoverPreviews(
    { getBoundingClientRect: () => ({ left: 10, top: 6, width: 36, height: 36 }) },
    [{ id: 'owned"quoted', nativeIncarnation: "n1", nativeAppId: "other.native", title: "Literal <b>window</b>", active: true }],
    { id: "app-a", name: "App A", icon: "app-a" }
  );
  assert.equal(calls[0].method, "DesktopWindowRpc.openTransientSurface");
  const request = calls[0].input;
  assert.equal(request.component, "window_preview");
  assert.equal(request.lane, "passive");
  assert.equal(request.behavior.keyboard, "none");
  assert.deepEqual(request.anchor, { x: 110, y: 6, width: 36, height: 36 });
  assert.deepEqual(request.props.windows[0], { id: 'owned"quoted', nativeIncarnation: "n1", nativeAppId: "other.native", title: "Literal <b>window</b>", active: true, minimized: false, appId: null, sequence: null });
  assert.deepEqual(dock._preview, { appId: "app-a", requestId: "r1", generation: 4, hover: true });
  dock.scheduleHidePreviews();
  assert.deepEqual(calls[1], { method: "DesktopWindowRpc.updateTransientSurface", input: { requestId: "r1", generation: 4, patch: { props: { anchorHover: false } } } });
});

test("human dock pin callback uses exact owning RPC and updates cache only after verified save", async () => {
  const previous = globalThis.localStorage;
  const writes = [];
  globalThis.localStorage = { setItem: (key, value) => writes.push({ key, value }) };
  const owner = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(owner, "log", { value: { info() {}, warn() {} } });
  let resolve;
  const calls = [];
  owner.rpc = (method, input) => { calls.push({ method, input }); return new Promise(done => { resolve = done; }); };
  try {
    const pending = owner.handleContextMenuAction({ action: "pin", appId: "owned" });
    assert.deepEqual(calls, [{ method: "DesktopWindowRpc.setAppPinned", input: { appId: "owned", pinned: true } }]);
    assert.deepEqual(writes, []);
    resolve({ success: true, pinnedAppIds: ["original", "owned"], verificationScope: "persisted-settings" });
    assert.equal((await pending).success, true);
    assert.deepEqual(JSON.parse(writes[0].value), ["original", "owned"]);
    owner.rpc = async () => { throw Object.assign(new Error("storage unavailable"), { code: "INVALID_SETTINGS" }); };
    assert.deepEqual(await owner.handleContextMenuAction({ action: "unpin", appId: "owned" }), { success: false, code: "INVALID_SETTINGS" });
    assert.equal(writes.length, 1);
  } finally { globalThis.localStorage = previous; }
});
function fixture() {
  const calls = [];
  const icon = { dataset: { appId: "app-a" }, getBoundingClientRect: () => ({ x: 10, y: 20, width: 30, height: 40 }) };
  const dock = Object.assign(new OsDesktopDock({ appletId: "dock" }), { agentDockInstanceId: "dock-1", allApps: [{ id: "app-a", name: "A" }],
    element: { isConnected: true, querySelectorAll: () => [icon] } });
  let state = { activeComponent: null };
  let after = { controllerInstanceId: "overlay-1", generation: 2 };
  dock.showDockContextMenu = async (...params) => { calls.push(params); state = { activeComponent: "context_menu", target: { requestId: params[3].requestId, generation: 7 }, menu: { mounted: true, appId: "app-a" } }; return { success: true }; };
  const owner = { applets: new Map([["dock", { dockComponent: dock }]]),
    rpc: async (method, params) => {
      if (method.endsWith("resolveTarget")) return params.surface === "desktop" ? { surface: "desktop", controllerInstanceId: "desktop-1", generation: 1 } : { surface: "shell:system_overlay", ...after };
      return { ok: true, results: [{ ok: true, value: { after, result: { value: state } } }] };
    } };
  dock.rpc = (...args) => owner.rpc(...args);
  const contract = dock.initializeCapabilities();
  return { contract, owner, dock, calls, setState: value => { state = value; }, replaceHost: () => { after = { ...after, generation: 3 }; } };
}
test("dock context command uses the shared builder and verifies exact mounted menu", async () => {
  const f = fixture();
  const result = await f.contract.execute("desktop.dock.context.open", args);
  assert.equal(result.verification.passed, true);
  assert.deepEqual(result.verification.evidence.target, { requestId: "owned-menu", generation: 7 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][3].strict, true);
  assert.deepEqual(f.calls[0].slice(0, 2), [25, 40]);
  assert.equal(f.calls[0][3].desktopTarget.controllerInstanceId, "desktop-1");
});
test("dock command rejects remount, duplicate identity and user popup before dispatch", async () => {
  for (const code of ["STALE_TARGET", "AMBIGUOUS_TARGET", "CONTROL_NOT_ACTIONABLE", "TARGET_NOT_FOUND"]) {
    const f = fixture();
    if (code === "STALE_TARGET") f.dock.agentDockInstanceId = "new";
    if (code === "AMBIGUOUS_TARGET") f.dock.allApps.push({ id: "app-a" });
    if (code === "CONTROL_NOT_ACTIONABLE") f.setState({ activeComponent: "quick" });
    if (code === "TARGET_NOT_FOUND") f.dock.element.isConnected = false;
    await assert.rejects(f.contract.execute("desktop.dock.context.open", args), { code });
    assert.equal(f.calls.length, 0);
  }
});
test("dock verification rejects changed host or remounted dock without retargeting", async () => {
  for (const replace of [f => f.replaceHost(), f => { f.dock.agentDockInstanceId = "replacement"; }]) {
    const f = fixture(); const original = f.dock.showDockContextMenu;
    f.dock.showDockContextMenu = async (...params) => { const result = await original(...params); replace(f); return result; };
    await assert.rejects(f.contract.execute("desktop.dock.context.open", args), { code: "STALE_TARGET" });
    assert.equal(f.calls.length, 1);
  }
});
test("menu builder guard is deadline/incarnation bound and additive for human requests", () => {
  assert.doesNotThrow(() => assertMenuBuilderTarget({}, null));
  const controller = { instanceId: "desktop-1", generation: 2 };
  const source = { desktopTarget: { surface: "desktop", controllerInstanceId: "desktop-1", generation: 2 },
    overlayTarget: { surface: "shell:system_overlay", controllerInstanceId: "overlay-1", generation: 1 }, expiresAt: 100 };
  assert.doesNotThrow(() => assertMenuBuilderTarget(source, controller, 99));
  assert.throws(() => assertMenuBuilderTarget(source, controller, 100), { code: "COMMAND_TIMEOUT" });
  assert.throws(() => assertMenuBuilderTarget(source, { ...controller, generation: 3 }, 99), { code: "STALE_TARGET" });
});
test("production dock model preserves request identity and strict backend failures", async () => {
  const dock = Object.create(OsDesktopDock.prototype); dock.pinnedApps = []; dock.panelContext = { panelId: "top", position: "top", thickness: 48 };
  Object.defineProperty(dock, "log", { value: { warn() {} } });
  let payload; dock.rpc = async (_method, value) => { payload = value; return { success: true }; };
  assert.equal((await dock.showDockContextMenu(1, 2, { id: "app-a" }, { strict: true, requestId: "owned" })).success, true);
  assert.equal(payload.requestId, "owned");
  dock.rpc = async () => { throw Object.assign(new Error("backend failed"), { code: "UNAVAILABLE" }); };
  await assert.rejects(dock.showDockContextMenu(1, 2, { id: "app-a" }, { strict: true }), { code: "UNAVAILABLE" });
  assert.equal((await dock.showDockContextMenu(1, 2, { id: "app-a" })).success, false);
});
test("production root preserves owned request and rejects stale publication before RPC", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = { innerWidth: 1920, innerHeight: 1080, webkit: { messageHandlers: { desktop: { postMessage() {} } } }, __appmageUiController: { instanceId: "desktop-1", generation: 2 } };
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  root.panelSettings = {}; let calls = 0, payload;
  root.rpc = async (_method, value) => { calls++; payload = value; return { success: true }; };
  const source = { requestId: "owned", desktopTarget: { surface: "desktop", controllerInstanceId: "desktop-1", generation: 2 },
    overlayTarget: { surface: "shell:system_overlay", controllerInstanceId: "overlay-1", generation: 1 }, expiresAt: Date.now() + 4000 };
  try {
    assert.equal((await root.spawnNativeContextMenu(1, 2, "dock", [], "app-a", source)).success, true);
    assert.equal(payload.requestId, "owned"); assert.equal(payload.requireIdle, true);
    assert.deepEqual(payload.expectedController, source.overlayTarget);
    globalThis.window.__appmageUiController.generation++;
    assert.equal((await root.spawnNativeContextMenu(1, 2, "dock", [], "app-a", source)).code, "STALE_TARGET");
    assert.equal(calls, 1);
  } finally { globalThis.window = previousWindow; }
});
test("live dock/menu state projects identity and capabilities without private titles or payloads", () => {
  const f = fixture();
  const panelOwner = Object.assign(new OsDesktopPanel({ panelId: "top" }), { ...f.owner, currentWorkspaceKey: "0,0", lastWindowStates: [], panelContext: {} });
  const panel = panelOwner.initializeCapabilities();
  assert.equal(panel.read("desktop.panel.state").value.applets[0].dock.instanceId, "dock-1");
  const overlayOwner = Object.assign(new OsSystemOverlay({}), { activeOverlay: "context_menu",
    activeTransient: { requestId: "owned", generation: 1, props: { appId: "app-a", type: "dock", items: [{ action: "focus_instance", winId: "win-1", label: "private-title", command: "private-payload" }] } },
    instances: { context_menu: { active: true, root: { isConnected: true, querySelector: () => ({}) } } } });
  const overlay = overlayOwner.initializeCapabilities();
  const state = overlay.read("desktop.overlay.state").value;
  assert.equal(state.menu.mounted, true); assert.equal(state.menu.items[0].commandId, "focus_instance");
  assert.equal(JSON.stringify(state).includes("private"), false);
});
