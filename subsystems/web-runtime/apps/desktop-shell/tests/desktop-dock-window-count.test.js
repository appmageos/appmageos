import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import DesktopWindowService from "../../system-ui-server/src/server/services/DesktopWindowService.js";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

// Two Browser windows (Default and "Peer 3" profiles) showed
// one running dot, so the second window went unnoticed.

const BROWSER = { id: "org.appmage.Browser", name: "Web Browser", icon: "appmage-browser" };
const quiet = { info() {}, warn() {}, debug() {} };

function service() {
  const owner = Object.create(DesktopWindowService.prototype);
  Object.defineProperty(owner, "log", { value: quiet });
  owner.appHostWindowMap = new Map();
  owner.getRegisteredApps = async () => [BROWSER];
  return owner;
}

function dock() {
  const owner = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(owner, "log", { value: quiet });
  owner.runningStates = {}; owner.launchingAppIds = new Set(); owner.allApps = [BROWSER];
  owner.reconcileDockItems = () => {};
  return owner;
}

test("Browser profile windows, in the shell or in their own process, map to the Browser icon", async () => {
  const windows = await service().normalizeToplevelSnapshot([
    { id: "1", app_id: "com.appmage.shell.desktop", title: "Web Browser | window-a - AppMageOS - org.appmage.Browser" },
    { id: "2", app_id: "com.appmage.shell.desktop", title: "Peer 3 — Web Browser | window-b - AppMageOS - org.appmage.Browser" },
    { id: "3", app_id: "org.appmage.Browser", title: "Peer 3 — Web Browser | window-c - AppMageOS - org.appmage.Browser" }
  ]);
  assert.deepEqual(windows.map(win => win.appId), Array(3).fill(BROWSER.id));
  assert.deepEqual(windows.map(win => win.title), ["Web Browser", "Peer 3 — Web Browser", "Peer 3 — Web Browser"]);
});

test("two windows with the same title stay two windows in the dock state and its window menu", async () => {
  const windows = await service().normalizeToplevelSnapshot([
    { id: "1", app_id: "com.appmage.shell.desktop", title: "Web Browser | window-a - AppMageOS - org.appmage.Browser", active: true },
    { id: "2", app_id: "com.appmage.shell.desktop", title: "Web Browser | window-b - AppMageOS - org.appmage.Browser" }
  ]);
  const owner = dock();
  owner.reconcileCompositorWindowsFromData(null, windows);
  assert.equal(owner.runningStates[BROWSER.id].instances, 2);
  assert.deepEqual(owner.runningStates[BROWSER.id].windows.map(win => win.id), ["1", "2"]);

  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: quiet });
  root.windows = [];
  root.rpc = async () => windows;
  root.spawnNativeContextMenu = async (_x, _y, _type, items) => items;
  root.t = (key) => key;
  const items = await root.showDockContextMenu(0, 0, BROWSER, true);
  assert.deepEqual(items.filter(item => item.type === "instance").map(item => item.winId), ["1", "2"]);
});

test("repeated local window events do not inflate a native app's window count", () => {
  const owner = dock();
  owner.runningStates[BROWSER.id] = { running: true, native: true, active: false, instances: 2,
    windows: [{ id: "1", appId: BROWSER.id }, { id: "2", appId: BROWSER.id }] };
  const handler = OsDesktopDock.prototype.localWindowStatesChanged;
  assert.equal(typeof handler, "function", "dock exposes its local window-state reducer");
  for (let i = 0; i < 3; i++) handler.call(owner, [{ appId: "org.appmage.Files", active: true }]);
  assert.equal(owner.runningStates[BROWSER.id].instances, 2);
  assert.equal(owner.runningStates["org.appmage.Files"].instances, 1);
});

test("every dot-style indicator shows one dot per open window", async () => {
  const css = await readFile(new URL("../../system-ui-server/src/client/assets/theme-ux.css", import.meta.url), "utf8");
  for (const style of ["dot", "dots", "bar"]) {
    const hides = new RegExp(`data-dock-indicator="${style}"\\][^{]*\\.dock-dot:not\\(:first-child\\)\\s*\\{[^}]*display:\\s*none`);
    assert.doesNotMatch(css, hides, `indicator "${style}" hides the dots of a second window`);
  }
});
