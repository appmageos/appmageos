// A window to another monitor: by the words people use, from the shortcut, the window's menu and placeWindow, and an
// app opens again on the monitor it was on.
import test from "node:test";
import assert from "node:assert/strict";
import { pickMonitor } from "../src/server/desktop/WindowMonitor.js";
import { placeWindow } from "../src/server/desktop/WindowPlacement.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import WindowMemory from "../src/server/desktop/WindowMemory.js";
import { ensureCaptureBindings, movePhoneShortcut } from "../src/server/helpers/os-config/KeyboardShortcuts.js";
import { columnsOf, nextSnap, slotRect } from "../src/server/desktop/WindowSlots.js";

const outputs = [{ name: "eDP-1", description: "AU Optronics 0x1 (eDP-1)", main: true }, { name: "HDMI-A-1", description: "Dell U2720Q (HDMI-A-1)", main: false }];

test("the monitor a person means", () => {
  for (const [said, wanted] of [["main", { output: "eDP-1" }], ["the main monitor", { output: "eDP-1" }], ["hdmi-a-1", { output: "HDMI-A-1" }],
    ["the Dell", { output: "HDMI-A-1" }], ["left", { direction: "left" }], ["the right screen", { direction: "right" }], ["above", { direction: "up" }],
    ["the other monitor", { direction: "next" }], ["second screen", { direction: "next" }]]) assert.deepEqual(pickMonitor(outputs, said), wanted, said);
  assert.match(pickMonitor(outputs, "LG").error, /No monitor is called "LG"\. There are: eDP-1/u);
});

function service({ reply = {}, windows = [], views = [] } = {}) {
  const calls = [];
  const compositor = { call: async (method, data) => { calls.push([method, data]); return typeof reply === "function" ? reply(method, data) : reply; }, listViews: async () => views };
  const self = Object.create(DesktopWindowService.prototype);
  Object.defineProperty(self, "appServer", { value: { getService: async (name) => name === "AppMageCompositorService" ? compositor : {
    getDisplays: async () => outputs.map((o, n) => ({ ...o, enabled: true, currentMode: "1920x1080", position: `${n * 1920},0`, scale: 1 })), getSettings: async () => ({ mainMonitor: "eDP-1" }) } } });
  self.listCompositorWindows = async () => windows;
  self.isSessionLocked = async () => false;
  return { self, calls, compositor };
}

const front = { windows: [{ id: "f", title: "Files", appId: "org.appmage.Files", active: true }], views: [{ id: 5, title: "Files" }] };

test("the shortcut moves the window in front and keeps the keyboard on it", async () => {
  const { self, calls } = service({ reply: { moved: true, output: "HDMI-A-1" }, ...front });
  const keys = Object.create(DesktopShortcutService.prototype);
  Object.defineProperty(keys, "appServer", { value: { getService: async () => self } });
  const answer = await keys.execute("window_monitor_right");
  assert.equal(answer.ok, true);
  assert.deepEqual(calls, [["appmage/move-to-output", { id: 5, direction: "right", focus: true }]]);
});

test("the menu moves the window it was opened for, by its own view", async () => {
  const { self, calls } = service({ reply: { moved: true, output: "HDMI-A-1" }, windows: [{ id: "a", title: "Notes" }, { id: "b", title: "Mail" }], views: [{ id: 4, title: "Notes" }, { id: 9, title: "Mail" }] });
  await self.arrangeWindow({ id: "b", monitor: "HDMI-A-1" });
  assert.deepEqual(calls, [["appmage/move-to-output", { id: 9, output: "HDMI-A-1", focus: true }]]);
  assert.equal((await self.arrangeWindow({ id: "gone", monitor: "main" })).code, "NO_WINDOW");
});

test("no monitor on that side, or one the compositor refuses, is said", async () => {
  assert.equal((await service({ reply: { moved: false, output: "eDP-1" }, ...front }).self.arrangeWindow({ monitor: "left" })).code, "NO_MONITOR_THERE");
  assert.equal((await service({ reply: { error: "no such output" }, ...front }).self.arrangeWindow({ monitor: "main" })).code, "COMPOSITOR_REFUSED");
});

test("placeWindow goes to the monitor first, then to the part of it", async () => {
  let output = "eDP-1", at = { x: 0, y: 0, width: 300, height: 300 };
  const areas = { "eDP-1": { x: 0, y: 0, width: 1366, height: 768 }, "HDMI-A-1": { x: 0, y: 0, width: 3840, height: 2160 } };
  const compositor = { listViews: async () => [{ id: 3, title: "Files", output }], call: async (method, data) => {
    if (method === "appmage/move-to-output") { output = data.output; return { moved: true, output }; }
    if (!data.query) at = { x: data.x, y: data.y, width: data.width, height: data.height };
    return { ...at, workarea: areas[output] };
  } };
  const windows = { listWindows: async () => [{ id: "w", title: "Files", appId: "org.appmage.Files" }], performWindowAction: async () => ({}) };
  const answer = await placeWindow(windows, compositor, { app: "org.appmage.Files", slot: "right", monitor: { output: "HDMI-A-1" } }, { sleep: async () => {} });
  assert.deepEqual([answer.ok, answer.monitor, answer.geometry], [true, "HDMI-A-1", { x: 1920, y: 0, width: 1920, height: 2160 }]);
});

test("an app opens again on the monitor it was on, when places are remembered", async () => {
  const last = { rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, output: "HDMI-A-1", workarea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const memory = (rememberPosition) => Object.assign(Object.create(WindowMemory.prototype), { skip: () => false, restoring: new Set(), pendingWorkspace: new Map(), lastPlace: async () => last,
    behavior: async () => ({ rememberPosition, rememberSize: true }) });
  assert.equal((await memory(true).launchPlacement("org.appmage.Files")).output, "HDMI-A-1");
  assert.equal((await memory(false).launchPlacement("org.appmage.Files")).output, undefined, "else on the one in use");
});

test("a person's file from before gets the shortcuts, unless the keys are in use", () => {
  const next = ensureCaptureBindings("[command]\nbinding_mine = <super> <shift> KEY_UP\ncommand_mine = true\n");
  assert.match(next, /binding_window_monitor_left = <super> <shift> KEY_LEFT/u);
  assert.doesNotMatch(next, /binding_window_monitor_up/u);
});

test("Super+Left goes through the widths that suit the monitor, and starts again", () => {
  const through = (workarea, side) => { let rect = { x: 50, y: 50, width: 300, height: 300 }; return [1, 2, 3, 4].map(() => { const slot = nextSnap(workarea, rect, side); rect = slotRect(workarea, slot); return slot; }); };
  assert.deepEqual(through({ x: 0, y: 0, width: 1920, height: 1040 }, "left"), ["left", "left-two-thirds", "left-third", "left"]);
  assert.deepEqual(through({ x: 0, y: 0, width: 3440, height: 1400 }, "right"), ["right-third", "right", "right-two-thirds", "right-third"]);
  assert.deepEqual(through({ x: 48, y: 0, width: 5072, height: 1440 }, "left"), ["left-quarter", "left", "left-third", "left-quarter"]);
  assert.deepEqual([[1366, 768], [2560, 1440], [3440, 1440], [5120, 1440], [1080, 1920]].map(([width, height]) => columnsOf({ width, height })), [2, 2, 3, 4, 2]);
});

test("the shortcut places the very window in front, not another one of the app", async () => {
  const at = { x: 0, y: 0, width: 960, height: 1080 };
  const { self } = service({ reply: () => ({ ...at, workarea: { x: 0, y: 0, width: 1920, height: 1080 } }), ...front });
  self.placeWindow = async (request) => request;
  assert.deepEqual(await self.snapWindow("left"), { app: "org.appmage.Files", windowId: "f", slot: "left-two-thirds" });
  assert.deepEqual(await self.arrangeWindow({ id: "f", slot: "center-third" }), { app: "org.appmage.Files", windowId: "f", slot: "center-third" });
});

test("a presenter view opens on the other monitor, full screen, and the keyboard stays", async () => {
  const { self, calls } = service({ reply: () => ({ output: "HDMI-A-1", moved: true }) });
  let open = [{ id: "notes", compositorId: "n1", active: true }];
  const launched = [];
  const inner = self.appServer.getService;
  self.appServer.getService = async (name) => (name !== "DesktopAppRegistryService" ? inner(name) : { launchApp: async (id, options) => {
    launched.push([id, options]);
    open = [{ ...open[0], active: false }, { id: "show", compositorId: "s1", active: true, windowInstanceId: "window-1", viewId: 9 }];
    return { success: true, windowInstanceId: "window-1" };
  } });
  self.listCompositorWindows = async () => open;
  const acted = [];
  self.performWindowAction = async (request) => { acted.push(request); return { ok: true }; };
  assert.deepEqual(await self.openOnOtherMonitor({ appId: "org.appmage.Office", filePath: "/a.pptx" }), { ok: true, verified: true, monitor: "HDMI-A-1", moved: true, windowInstanceId: "window-1" });
  assert.deepEqual(launched, [["org.appmage.Office", { filePath: "/a.pptx", startupIntent: "new" }]]);
  assert.deepEqual(calls, [["appmage/move-to-output", { id: 9, direction: "next", focus: false }]]);
  assert.deepEqual(acted, [{ id: "s1", action: "fullscreen" }, { id: "n1", action: "activate" }]);
});

test("with one monitor a presenter view opens nothing", async () => {
  const { self } = service();
  self.appServer.getService = async () => ({ getDisplays: async () => [{ name: "eDP-1", enabled: true, currentMode: "1920x1080", position: "0,0", scale: 1 }], getSettings: async () => ({}), launchApp: () => assert.fail("opened") });
  assert.equal((await self.openOnOtherMonitor({ appId: "org.appmage.Office" })).code, "NO_MONITOR_THERE");
});

test("Super+P moves from Phone to the displays, except where a person chose it for Phone", () => {
  const old = "[command]\nbinding_dialer = <super> KEY_P\ncommand_dialer = true\n";
  const next = ensureCaptureBindings(movePhoneShortcut(old));
  assert.match(next, /^binding_dialer = <super> <shift> KEY_D$/mu);
  assert.match(next, /^binding_displays = <super> KEY_P$/mu);
  assert.match(next, /^binding_displays_key = KEY_SWITCHVIDEOMODE$/mu);
  assert.equal(ensureCaptureBindings(movePhoneShortcut(next)), next, "once");
  const chosen = ensureCaptureBindings(movePhoneShortcut(old, "<super> KEY_P"));
  assert.match(chosen, /^binding_dialer = <super> KEY_P$/mu);
  assert.doesNotMatch(chosen, /^binding_displays =/mu, "their key; the display key still works");
  assert.match(chosen, /binding_displays_key/u);
});
