// The dock and Alt+Tab local to the workspace; each workspace with its own pinned apps.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

const quiet = { info() {}, warn() {}, debug() {} };
const GLOBAL = ["org.appmage.Browser", "org.appmage.Terminal", "org.appmage.Files"];

/** A DesktopWindowService over in-memory settings and a compositor showing workspace `current` (1-based, 2x1 grid). */
function service({ isolate, current = 1, dock = { pinnedAppIds: [...GLOBAL] }, views = [] } = {}) {
  const settings = { dock: structuredClone(dock), "desktop-behavior": isolate === undefined ? {} : { isolateWorkspaces: isolate } };
  const emitted = [];
  const config = {
    getSettings: async name => structuredClone(settings[name] || {}),
    saveSettings: async (name, value) => { settings[name] = structuredClone(value); },
    updateSettingsStrict: async (name, update) => (settings[name] = structuredClone(update(structuredClone(settings[name] || {})))),
    getSettingsStrict: async name => structuredClone(settings[name] || {})
  };
  const state = { targets: [0, 1].map(x => ({ output: "eDP-1", workspaceX: x, workspaceY: 0, gridWidth: 2, gridHeight: 1, current: x + 1 === current })) };
  const compositor = { currentTarget: () => state.targets.find(t => t.current), refresh: async () => state, listViews: async () => views };
  const owner = Object.create(DesktopWindowService.prototype);
  Object.defineProperty(owner, "log", { value: quiet });
  owner.pinnedAppIds = [...GLOBAL];
  owner.appHostWindowMap = new Map();
  owner.getRegisteredApps = async () => [];
  owner.appServer = {
    io: { emit: (event, data) => emitted.push([event, data]) },
    getService: async name => ({ OSConfigurationService: config, AppMageCompositorService: compositor })[name]
  };
  return { owner, settings, emitted, state };
}

test("each window carries the workspace the compositor has it on, paired by app id, title and creation order", async () => {
  const views = [
    { id: 7, appId: "foot", title: "~", toplevel: true, workspace: { x: 0, y: 0 }, output: "eDP-1" },
    { id: 9, appId: "foot", title: "~", toplevel: true, workspace: { x: 1, y: 0 }, output: "eDP-1" },
    { id: 4, appId: "com.appmage.shell.desktop", title: "Files | w1 - AppMageOS - org.appmage.Files", toplevel: true, workspace: { x: 1, y: 0 }, output: "eDP-1" }
  ];
  const { owner } = service({ views });
  const windows = await owner.normalizeToplevelSnapshot([
    { id: "b", app_id: "foot", title: "~", sequence: 2 },
    { id: "a", app_id: "foot", title: "~", sequence: 1 },
    { id: "c", app_id: "com.appmage.shell.desktop", title: "Files | w1 - AppMageOS - org.appmage.Files", sequence: 3 },
    { id: "d", app_id: "unknown", title: "no view yet", sequence: 4 }
  ]);
  const byId = Object.fromEntries(windows.map(win => [win.id, win.workspace]));
  assert.deepEqual(byId.a, { x: 0, y: 0, output: "eDP-1" });
  assert.deepEqual(byId.b, { x: 1, y: 0, output: "eDP-1" });
  assert.deepEqual(byId.c, { x: 1, y: 0, output: "eDP-1" }, "in-shell app windows get their workspace too");
  assert.equal(byId.d, undefined, "a window with no view has no workspace (counts as here)");
});

test("the window list still works when the compositor cannot be reached", async () => {
  const { owner } = service();
  owner.appServer.getService = async () => { throw new Error("down"); };
  const windows = await owner.normalizeToplevelSnapshot([{ id: "a", app_id: "foot", title: "~" }]);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].workspace, undefined);
});

test("the setting is on by default, in the settings contract and in Settings > Windows and snapping", async () => {
  const defaults = JSON.parse(await readFile(new URL("../src/server/defaults/desktop-behavior.json", import.meta.url), "utf8"));
  assert.equal(defaults.isolateWorkspaces, true);
  const schema = JSON.parse(await readFile(new URL("../src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  const entry = JSON.stringify(schema).includes("\"isolateWorkspaces\"");
  assert.ok(entry, "desktop-behavior.isolateWorkspaces is in the settings schema (agents read and set it)");
  const panel = await readFile(new URL("../../settings/src/client/components/panels/WindowBehaviorPanel.js", import.meta.url), "utf8");
  assert.match(panel, /key: "isolateWorkspaces"/u);
  const { isOn } = await import("../../settings/src/client/components/panels/WindowBehaviorPanel.js");
  assert.equal(isOn({}, { key: "isolateWorkspaces" }), true, "on when never set");
});

test("setting on: a workspace with no list of its own shows a copy of the global list", async () => {
  const { owner } = service({ current: 2 });
  assert.deepEqual(await owner.getPinnedAppIds(), GLOBAL);
});

test("setting on: pin and unpin change only the current workspace's list; the global list stays", async () => {
  const { owner, settings, emitted } = service({ current: 2 });
  const result = await owner.setAppPinned({ appId: "org.appmage.Calculator", pinned: true });
  assert.equal(result.workspace, 2);
  assert.deepEqual(result.pinnedAppIds, [...GLOBAL, "org.appmage.Calculator"]);
  assert.deepEqual(settings.dock.pinnedAppIds, GLOBAL, "global list untouched");
  assert.deepEqual(settings.dock.workspacePinnedAppIds, { 2: [...GLOBAL, "org.appmage.Calculator"] });
  assert.deepEqual(emitted.at(-1), ["desktop-dock-settings-updated", [...GLOBAL, "org.appmage.Calculator"]]);
  await owner.setAppPinned({ appId: "org.appmage.Terminal", pinned: false });
  assert.deepEqual(await owner.getPinnedAppIds(), ["org.appmage.Browser", "org.appmage.Files", "org.appmage.Calculator"]);
  assert.deepEqual(await owner.getPinnedAppIds({ workspace: 1 }), GLOBAL, "workspace 1 still starts from the global list");
});

test("setting on: an agent can change another workspace's list by number", async () => {
  const { owner, settings } = service({ current: 1 });
  const result = await owner.setAppPinned({ appId: "org.appmage.Calculator", pinned: true, workspace: 2 });
  assert.equal(result.workspace, 2);
  assert.deepEqual(settings.dock.workspacePinnedAppIds, { 2: [...GLOBAL, "org.appmage.Calculator"] });
  assert.deepEqual(await owner.getPinnedAppIds(), GLOBAL);
});

test("setting on: the dock's drag reorder saves the current workspace's list", async () => {
  const { owner, settings } = service({ current: 2 });
  const result = await owner.setPinnedAppIds(["org.appmage.Files", "org.appmage.Browser"]);
  assert.equal(result.workspace, 2);
  assert.deepEqual(settings.dock.pinnedAppIds, GLOBAL);
  assert.deepEqual(settings.dock.workspacePinnedAppIds[2], ["org.appmage.Files", "org.appmage.Browser"]);
});

test("setting off: exactly today's single global list, and the per-workspace lists stay stored", async () => {
  const stored = { pinnedAppIds: [...GLOBAL], workspacePinnedAppIds: { 2: ["org.appmage.Files"], 5: ["org.appmage.Media"] } };
  const { owner, settings } = service({ isolate: false, current: 2, dock: stored });
  assert.deepEqual(await owner.getPinnedAppIds(), GLOBAL);
  const result = await owner.setAppPinned({ appId: "org.appmage.Calculator", pinned: true });
  assert.equal(result.workspace, undefined);
  assert.deepEqual(settings.dock.pinnedAppIds, [...GLOBAL, "org.appmage.Calculator"]);
  assert.deepEqual(settings.dock.workspacePinnedAppIds, stored.workspacePinnedAppIds, "kept, not deleted (workspace 5 no longer exists: kept too)");
  await owner.setPinnedAppIds(["org.appmage.Files"]);
  assert.deepEqual(settings.dock.pinnedAppIds, ["org.appmage.Files"]);
  assert.deepEqual(settings.dock.workspacePinnedAppIds, stored.workspacePinnedAppIds);
});

test("an uninstalled app comes off every dock list", async () => {
  const stored = { pinnedAppIds: [...GLOBAL, "x.app"], workspacePinnedAppIds: { 1: ["x.app"], 2: ["org.appmage.Files"] } };
  const { owner, settings } = service({ dock: stored });
  assert.equal(await owner.unpinFromEveryDockList("x.app"), true);
  assert.deepEqual(settings.dock.pinnedAppIds, GLOBAL);
  assert.deepEqual(settings.dock.workspacePinnedAppIds, { 1: [], 2: ["org.appmage.Files"] });
  assert.equal(await owner.unpinFromEveryDockList("x.app"), false);
});

test("agents reach the per-workspace lists through the one RPC definition (os-cfg and the os tool)", async () => {
  const source = await readFile(new URL("../src/server/rpc/DesktopWindowRpc.js", import.meta.url), "utf8");
  const pinned = source.slice(source.indexOf("async getPinnedAppIds("), source.indexOf("async getPinnedAppIds(") + 200);
  assert.match(pinned, /workspace: params\?\.workspace/u);
  const setter = source.slice(source.indexOf("intents: [\"pin to the dock\""), source.indexOf("async setAppPinned("));
  assert.match(setter, /workspace: z\.number\(\)\.int\(\)\.min\(1\)/u);
});
