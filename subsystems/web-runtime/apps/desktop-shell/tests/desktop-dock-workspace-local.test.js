// The dock shows only this workspace's windows (GNOME "isolate workspaces"), on by default.
import test from "node:test";
import assert from "node:assert/strict";
import * as dockModule from "../src/client/components/panel/OsDesktopDock.js";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

// Namespace import so every test runs (and fails on its own) against a dock without these helpers.
const { OsDesktopDock } = dockModule;
const isOnCurrentWorkspace = (...args) => dockModule.isOnCurrentWorkspace(...args);
const currentWorkspaceNumber = (...args) => dockModule.currentWorkspaceNumber(...args);

const quiet = { info() {}, warn() {}, debug() {} };
globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window ||= { dispatchEvent() {} };
globalThis.CustomEvent ||= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
const TERMINAL = { id: "org.appmage.Terminal", name: "Terminal", icon: "appmage-terminal" };
const FILES = { id: "org.appmage.Files", name: "Files", icon: "appmage-files" };
const EDITOR = { id: "org.appmage.TextEditor", name: "Text Editor", icon: "appmage-texteditor" };

const state = (current, sequence = 1) => ({ sequence, targets: [0, 1].map(x => ({ output: "eDP-1", workspaceX: x, workspaceY: 0, gridWidth: 2, gridHeight: 1, current: x + 1 === current })) });
const win = (id, appId, ws, extra = {}) => ({ id, compositorId: id, nativeIncarnation: `i-${id}`, appId, title: `${appId} ${id}`, launchMode: "native",
  active: false, minimized: false, ...(ws ? { workspace: { x: ws - 1, y: 0, output: "eDP-1" } } : {}), ...extra });

// Terminal: one window on each workspace; Files (in-shell app window) only on 2; Text Editor minimized on 1.
const WINDOWS = [
  win("t1", TERMINAL.id, 1),
  win("t2", TERMINAL.id, 2, { active: true }),
  win("f2", FILES.id, 2),
  win("e1", EDITOR.id, 1, { minimized: true })
];

function dock({ isolate = true, current = 1, pinned = [TERMINAL] } = {}) {
  const owner = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(owner, "log", { value: quiet });
  owner.runningStates = {}; owner.launchingAppIds = new Set(); owner.allApps = [TERMINAL, FILES, EDITOR];
  owner.pinnedApps = pinned;
  owner.isolateWorkspaces = isolate; owner.workspaceSequence = -1; owner.workspaceState = state(current);
  owner.reconcileDockItems = () => {};
  owner.calls = [];
  owner.rpc = async (method, params) => {
    owner.calls.push([method, params]);
    if (method === "DesktopWindowRpc.listWindows") return WINDOWS;
    if (method === "DesktopWindowRpc.getPinnedAppIds") return owner.serverPins || [];
    if (method === "DesktopAppRegistryRpc.launchApp") return { success: true, mode: "native" };
    if (method === "DesktopWindowRpc.performAction") return { phase: "dispatched" };
    return null;
  };
  owner.element = { isConnected: true };
  return owner;
}

test("a window with no workspace, or no compositor state, counts as here", () => {
  assert.equal(isOnCurrentWorkspace({}, state(2)), true);
  assert.equal(isOnCurrentWorkspace(WINDOWS[0], null), true);
  assert.equal(isOnCurrentWorkspace(WINDOWS[0], state(1)), true);
  assert.equal(isOnCurrentWorkspace(WINDOWS[1], state(1)), false);
  assert.equal(currentWorkspaceNumber(state(2)), 2);
});

test("dots, window count and previews cover only this workspace's windows", () => {
  const owner = dock({ current: 1 });
  owner.reconcileCompositorWindowsFromData(null, WINDOWS);
  assert.equal(owner.runningStates[TERMINAL.id].instances, 1);
  assert.deepEqual(owner.runningStates[TERMINAL.id].windows.map(w => w.id), ["t1"], "hover previews get only t1");
  assert.equal(owner.runningStates[FILES.id], undefined, "Files has windows only on workspace 2");
  assert.deepEqual(owner.getDockApps().map(app => app.id), [TERMINAL.id, EDITOR.id], "unpinned Files is not shown; pinned Terminal stays");
});

test("minimised windows on this workspace still count and restore from the dock", async () => {
  const owner = dock({ current: 1 });
  owner.reconcileCompositorWindowsFromData(null, WINDOWS);
  assert.equal(owner.runningStates[EDITOR.id].instances, 1);
  assert.equal(owner.runningStates[EDITOR.id].minimized, true);
  owner.getDesktopRoot = () => null;
  const acted = [];
  owner.performCompositorAction = async (target, action) => acted.push([target.id, action]);
  await owner.handleLaunch(EDITOR);
  assert.deepEqual(acted, [["e1", "activate"]]);
});

test("switching workspace updates the dock at once from the compositor's own state", () => {
  const owner = dock({ current: 1 });
  owner.reconcileCompositorWindowsFromData(null, WINDOWS);
  owner.applyWorkspaceState({}, state(2, 5));
  assert.deepEqual(owner.runningStates[TERMINAL.id].windows.map(w => w.id), ["t2"]);
  assert.equal(owner.runningStates[FILES.id].instances, 1, "in-shell app windows follow the workspace too");
  assert.equal(owner.runningStates[EDITOR.id], undefined);
  owner.applyWorkspaceState({}, state(1, 3));
  assert.deepEqual(owner.runningStates[TERMINAL.id].windows.map(w => w.id), ["t2"], "an older compositor state is ignored");
  assert.ok(owner.calls.some(([method]) => method === "DesktopWindowRpc.getPinnedAppIds"), "the new workspace's pinned apps are read");
  assert.ok(owner.calls.some(([method]) => method === "DesktopWindowRpc.listWindows"), "windows moved between workspaces are re-read");
});

test("clicking a pinned app whose windows are all on another workspace opens a new window here", async () => {
  const owner = dock({ current: 1, pinned: [TERMINAL, FILES] });
  owner.reconcileCompositorWindowsFromData(null, WINDOWS);
  owner.reconcileDockItems = () => {};
  await owner.handleLaunch(FILES);
  const launch = owner.calls.find(([method]) => method === "DesktopAppRegistryRpc.launchApp");
  assert.deepEqual(launch[1], { id: FILES.id, startupIntent: "new" });
});

test("clicking an app with several windows here cycles them", async () => {
  const owner = dock({ current: 2 });
  owner.reconcileCompositorWindowsFromData(null, [...WINDOWS, win("t3", TERMINAL.id, 2)]);
  const acted = [];
  owner.performCompositorAction = async (target, action) => acted.push([target.id, action]);
  await owner.handleLaunch(TERMINAL);
  assert.deepEqual(acted, [["t3", "activate"]]);
});

test("the dock menu still lists, and can jump to, windows on other workspaces", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: quiet });
  root.windows = [];
  root.rpc = async () => WINDOWS;
  root.spawnNativeContextMenu = async (_x, _y, _type, items) => items;
  const items = await root.showDockContextMenu(0, 0, FILES, true);
  assert.deepEqual(items.filter(item => item.type === "instance").map(item => [item.winId, item.action]), [["f2", "focus_instance"]]);
});

test("turning the setting off restores today's behaviour exactly", () => {
  const off = dock({ isolate: false, current: 1 });
  off.reconcileCompositorWindowsFromData(null, WINDOWS);
  const legacy = dock({ isolate: false, current: 1 });
  const strip = WINDOWS.map(({ workspace, ...rest }) => rest);
  legacy.reconcileCompositorWindowsFromData(null, strip);
  assert.deepEqual(off.runningStates, legacy.runningStates);
  assert.equal(off.runningStates[TERMINAL.id].instances, 2);
  off.applyWorkspaceState({}, state(2, 9));
  assert.equal(off.runningStates[TERMINAL.id].instances, 2, "a workspace switch changes nothing when off");
  assert.ok(!off.calls.some(([method]) => method === "DesktopWindowRpc.getPinnedAppIds"), "one global pinned list: not re-read per workspace");
});

test("toggling the setting re-applies the windows and reads the right pinned list", async () => {
  const owner = dock({ isolate: true, current: 1 });
  owner.reconcileCompositorWindowsFromData(null, WINDOWS);
  owner.serverPins = [TERMINAL.id];
  owner.setIsolateWorkspaces({}, false);
  assert.equal(owner.runningStates[TERMINAL.id].instances, 2);
  assert.equal(owner.runningStates[FILES.id].instances, 1);
  owner.setIsolateWorkspaces({}, true);
  assert.equal(owner.runningStates[TERMINAL.id].instances, 1);
  assert.equal(owner.calls.filter(([method]) => method === "DesktopWindowRpc.getPinnedAppIds").length, 2);
});
