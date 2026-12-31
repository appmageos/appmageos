// The workspaces of several monitors: which monitor a switch, the panel's indicator and the overview are about, and
// how the choice in Settings reaches the compositor.
import test from "node:test";
import assert from "node:assert/strict";
import { currentWorkspaceFor, workspaceMode, workspacesFor } from "../src/client/core/MonitorWorkspaces.js";
import { transientPlace } from "../src/server/desktop/TransientPlace.js";
import AppMageCompositorService from "../src/server/services/AppMageCompositorService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";

const spaces = (output, count, current) => Array.from({ length: count }, (_, x) => ({ output, workspaceX: x, workspaceY: 0, gridWidth: count, gridHeight: 1, current: x === current, windows: [] }));
// The second monitor is listed first and is the one in use.
const state = (workspaceMode, targets) => ({ workspaceMode, activeOutput: "HDMI-A-1", mainOutput: "eDP-1", targets });
const main = state("main", [...spaces("HDMI-A-1", 1, 0), ...spaces("eDP-1", 3, 1)]);
const each = state("each", [...spaces("HDMI-A-1", 3, 2), ...spaces("eDP-1", 3, 1)]);
const about = targets => [targets[0]?.output, targets.length];

test("only the main monitor has workspaces: they are shown and switched from every monitor", () => {
  assert.deepEqual(about(workspacesFor(main)), ["eDP-1", 3]);
  assert.deepEqual(about(workspacesFor(main, "HDMI-A-1")), ["eDP-1", 3]);
  assert.equal(currentWorkspaceFor(main, "HDMI-A-1").workspaceX, 1);
});

test("each monitor on its own: the asking one's, else those of the one in use", () => {
  assert.equal(currentWorkspaceFor(each, "eDP-1").workspaceX, 1);
  assert.equal(currentWorkspaceFor(each).workspaceX, 2);
  assert.deepEqual(about(workspacesFor(each, "gone")), ["HDMI-A-1", 3], "a monitor that is not there: the first listed");
  assert.deepEqual(workspacesFor(null), []);
});

test("the overview opens where the workspaces are", async () => {
  const at = (kept, component) => transientPlace({ source: { surface: "panel_2" }, compositor: { state: kept, refresh: async () => kept }, component });
  assert.deepEqual(await at(main, "workspaces"), { output: "eDP-1" });
  assert.deepEqual(await at(main, "quick"), { surface: "panel_2" });
  assert.deepEqual(await at(each, "workspaces"), { surface: "panel_2" });
});

test("next workspace, asked for on the second monitor, switches the main one", async () => {
  const asked = [];
  const compositor = { refresh: async () => main, setWorkspace: async (...args) => { asked.push(args); } };
  const answer = await DesktopWindowRpc.prototype.switchWorkspace.call({ appServer: { getService: async () => compositor }, log: { error() {} } }, { direction: "next" });
  assert.deepEqual([answer.workspace, asked], [3, [[2, 0, "eDP-1"]]]);
  const service = Object.assign(Object.create(AppMageCompositorService.prototype), { state: main, setWorkspace: async (...args) => args });
  assert.deepEqual(await service.switchRelative(-1, 0), [0, 0, "eDP-1"]);
});

test("a window moved to a workspace of the second monitor is found there", async () => {
  const targets = [...spaces("eDP-1", 2, 0), ...spaces("HDMI-A-1", 2, 0)];
  targets[3].windows = [{ id: 7 }];
  const compositor = { call: async () => ({}), refresh: async () => ({ targets }) };
  const answer = await DesktopWindowRpc.prototype.moveViewToWorkspace.call({ appServer: { getService: async () => compositor } }, { viewId: 7, x: 1, y: 0 });
  assert.equal(answer.success, true);
});

test("the compositor is told the choice and the main monitor; an unknown choice is the default", async () => {
  const told = [], settings = { workspaces: { monitors: "main" }, display: { mainMonitor: "eDP-1" } };
  const service = Object.create(OSConfigurationService.prototype);
  Object.defineProperty(service, "log", { value: { warn: (...args) => told.push(args) } });
  Object.assign(service, {
    getSettings: async name => settings[name],
    getDisplays: async () => [{ name: "HDMI-A-1", enabled: true, currentMode: "1920x1080", position: "0,0", scale: 1 }, { name: "eDP-1", enabled: true, currentMode: "1920x1080", position: "1920,0", scale: 1 }],
    appServer: { getService: async () => ({ setWorkspaceMode: async (...args) => { told.push(args); } }) }
  });
  await service.applyWorkspaceMode();
  settings.workspaces = { monitors: "sideways" };
  await service.applyWorkspaceMode();
  assert.deepEqual(told, [["main", "eDP-1"], ["together", "eDP-1"]]);
  assert.equal(workspaceMode(null), "together");
});
