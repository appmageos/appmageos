// The Home icon on workspace 2 took him to the Files window on workspace 1.
// With the workspace-local dock on, opening an app never switches workspace.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const FILES = { id: "org.appmage.Files", name: "Files", launchMode: "component", launchPolicy: "shared", route: "/files", contextKey: "filePath" };
const SETTINGS = { id: "org.appmage.Settings", name: "Settings", launchMode: "component", launchPolicy: "singleton", route: "/settings" };

const state = current => ({ sequence: 1, targets: [0, 1].map(x => ({ output: "eDP-1", workspaceX: x, workspaceY: 0, gridWidth: 2, gridHeight: 1, current: x + 1 === current })) });
const view = (id, app, instance, ws) => ({ id, appId: "com.appmage.shell.desktop", title: `${app.name} | ${instance} - AppMageOS - ${app.id}`, toplevel: true, workspace: { x: ws - 1, y: 0 }, output: "eDP-1" });

function registry({ isolate = true, current = 2, views = [], focusTimes = new Map() } = {}) {
  const emitted = [], calls = [];
  const compositor = {
    listViews: async () => views,
    getState: () => state(current),
    refresh: async () => state(current),
    call: async (method, data) => { calls.push([method, data]); return { result: "ok" }; }
  };
  const windows = { isolateWorkspaces: async () => isolate, viewFocusTimes: () => focusTimes, prepareLaunchPlacement: async () => {}, windowModes: () => ({ forLaunch: async () => {} }) };
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.getApps = async () => [FILES, SETTINGS];
  service.appServer = {
    getService: async name => ({ AppMageCompositorService: compositor, DesktopWindowService: windows })[name] || null,
    io: { emit: (name, payload) => emitted.push([name, payload]) }
  };
  service.resolveAppRoute = route => new URL(route, "http://localhost").href;
  service.residentWindows = () => ({ hiddenWindow: () => null });
  service.openInBrowserProcess = async () => false;
  service.noteRecentFile = () => {};
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, debug() {} } });
  return { service, emitted, calls };
}

test("Home on workspace 2 opens a new Files window here, not the one on workspace 1", async () => {
  const { service, calls } = registry({ current: 2, views: [view(11, FILES, "shared-org.appmage.Files", 1)] });
  const result = await service.launchApp(FILES.id, { filePath: "~" });
  assert.notEqual(result.windowInstanceId, "shared-org.appmage.Files", "a new window, not the reused one elsewhere");
  assert.equal(new URL(result.url).searchParams.get("startup"), "new");
  assert.ok(!calls.some(([method]) => method === "appmage/focus-view"), "no focus-view: it would switch to workspace 1");
});

test("a multi-window app whose window is here reuses it, as before", async () => {
  const { service, calls } = registry({ current: 1, views: [view(11, FILES, "shared-org.appmage.Files", 1)] });
  const result = await service.launchApp(FILES.id, { filePath: "~" });
  assert.equal(result.windowInstanceId, "shared-org.appmage.Files");
  assert.ok(calls.some(([method]) => method === "appmage/focus-view"));
});

test("a single-window app's window on another workspace moves here, then is focused", async () => {
  const { service, calls } = registry({ current: 2, views: [view(21, SETTINGS, "singleton-org.appmage.Settings", 1)] });
  const result = await service.launchApp(SETTINGS.id);
  assert.equal(result.windowInstanceId, "singleton-org.appmage.Settings");
  const move = calls.findIndex(([method]) => method === "vswitch/send-view");
  const focus = calls.findIndex(([method]) => method === "appmage/focus-view");
  assert.deepEqual(calls[move], ["vswitch/send-view", { x: 1, y: 0, "view-id": 21 }]);
  assert.ok(move >= 0 && focus > move, "moved before it is focused, so focusing does not switch workspace");
});

test("with the option off, every launch behaves as today", async () => {
  for (const [app, instance] of [[FILES, "shared-org.appmage.Files"], [SETTINGS, "singleton-org.appmage.Settings"]]) {
    const { service, calls } = registry({ isolate: false, current: 2, views: [view(11, app, instance, 1)] });
    const result = await service.launchApp(app.id);
    assert.equal(result.windowInstanceId, instance);
    assert.ok(!calls.some(([method]) => method === "vswitch/send-view"));
    assert.ok(calls.some(([method]) => method === "appmage/focus-view"));
  }
});

test("an explicit New Window, a first start, or a compositor that cannot be read is unchanged", async () => {
  const fresh = registry({ current: 2, views: [] });
  assert.equal((await fresh.service.launchApp(FILES.id)).windowInstanceId, "shared-org.appmage.Files");
  const explicit = registry({ current: 2, views: [view(11, FILES, "shared-org.appmage.Files", 1)] });
  assert.notEqual((await explicit.service.launchApp(FILES.id, { startupIntent: "new" })).windowInstanceId, "shared-org.appmage.Files");
  const down = registry({ current: 2 });
  down.service.appServer.getService = async name => name === "DesktopWindowService" ? { isolateWorkspaces: async () => true } : (() => { throw new Error("down"); })();
  assert.equal((await down.service.launchApp(SETTINGS.id)).windowInstanceId, "singleton-org.appmage.Settings");
});

test("a multi-window app with a window here brings up that window, never the first one elsewhere", async () => {
  const { service, calls, emitted } = registry({ current: 2, views: [view(11, FILES, "shared-org.appmage.Files", 1), view(14, FILES, "window-b", 2)] });
  const result = await service.launchApp(FILES.id, { filePath: "~" });
  assert.equal(result.windowInstanceId, "window-b");
  assert.deepEqual(calls.find(([method]) => method === "appmage/focus-view"), ["appmage/focus-view", { id: 14 }]);
  const tab = emitted.find(([name]) => name === "app:open-tab");
  assert.equal(tab?.[1].windowInstanceId, "window-b", "the folder opens in the window here");
});

test("with several windows here, the one used last is brought up", async () => {
  const views = [view(11, FILES, "shared-org.appmage.Files", 2), view(14, FILES, "window-b", 2), view(15, FILES, "window-c", 2)];
  const { service, calls } = registry({ current: 2, views, focusTimes: new Map([[11, 30], [14, 50], [15, 10]]) });
  const result = await service.launchApp(FILES.id);
  assert.equal(result.windowInstanceId, "window-b");
  assert.deepEqual(calls.find(([method]) => method === "appmage/focus-view"), ["appmage/focus-view", { id: 14 }]);
});

test("the window list remembers which view was focused last", async () => {
  const { default: DesktopWindowService } = await import("../src/server/services/DesktopWindowService.js");
  const owner = Object.create(DesktopWindowService.prototype);
  Object.defineProperty(owner, "log", { value: { info() {}, warn() {}, debug() {} } });
  owner.appHostWindowMap = new Map();
  owner.getRegisteredApps = async () => [];
  const views = [
    { id: 14, appId: "foot", title: "a", toplevel: true, workspace: { x: 1, y: 0 }, output: "eDP-1" },
    { id: 15, appId: "foot", title: "b", toplevel: true, workspace: { x: 1, y: 0 }, output: "eDP-1" }
  ];
  owner.appServer = { getService: async name => name === "AppMageCompositorService" ? { listViews: async () => views } : null };
  await owner.normalizeToplevelSnapshot([{ id: "1", app_id: "foot", title: "a", active: true }, { id: "2", app_id: "foot", title: "b" }]);
  await owner.normalizeToplevelSnapshot([{ id: "1", app_id: "foot", title: "a" }, { id: "2", app_id: "foot", title: "b", active: true }]);
  const times = owner.viewFocusTimes();
  assert.ok(times.get(15) > times.get(14));
});
