// The window menu: placing, tiling, "Always open here" and layouts, always on the window it was opened for.
import test from "node:test";
import assert from "node:assert/strict";
import { MOVE_TO, menuWindow, runWindowMenuAction, tileable, windowMenuItems } from "../src/client/WindowMenu.js";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";
import { SLOTS } from "../../system-ui-server/src/server/desktop/WindowSlots.js";

const at = (x) => ({ x, y: 0, output: "eDP-1" });
const windows = [
  { id: "1", appId: "org.appmage.Files", title: "Home", workspace: at(0), nativeIncarnation: "a", windowInstanceId: "w1" },
  { id: "2", appId: "org.appmage.Files", title: "Home", workspace: at(0), nativeIncarnation: "b", windowInstanceId: "w2", active: true },
  { id: "3", appId: "org.gimp.GIMP", title: "GIMP", workspace: at(0), nativeIncarnation: "c" },
  { id: "4", appId: "org.appmage.Mail", title: "Mail", workspace: at(1), nativeIncarnation: "d" },
  { id: "5", appId: "org.appmage.Media", title: "Media", workspace: at(0), minimized: true, nativeIncarnation: "e" },
];
const byLabel = (items, label) => items.find((item) => item.label === label);

test("the menu is for the window that asked, not for the one in front", () => {
  assert.equal(menuWindow(windows, { winId: "3" }).id, "3");
  assert.equal(menuWindow(windows, { windowInstanceId: "w1", appId: "org.appmage.Files" }).id, "1");
  assert.equal(menuWindow(windows, {}).id, "2");
  assert.equal(menuWindow(windows, { winId: "gone" }), null, "a closed window is never replaced by another");
  assert.equal(menuWindow(null), null);
});

test("Move to offers slots the server has; each row names the window and its incarnation", () => {
  const items = windowMenuItems({ win: windows[0], windows, places: { ok: true, apps: [], layouts: [] } });
  const rows = byLabel(items, "Move to").children.filter((item) => item.type === "action");
  assert.equal(rows.length, MOVE_TO.flat().length);
  for (const row of rows) {
    assert.ok(SLOTS.includes(row.slot), row.slot);
    assert.deepEqual([row.action, row.winId, row.nativeIncarnation], ["win_place", "1", "a"]);
  }
});

test("Move to Display lists the other monitors, and four columns are for a very wide one", async () => {
  const outputs = [{ name: "eDP-1", description: "AU Optronics", width: 1920, height: 1080 }, { name: "HDMI-A-1", description: "Dell <U2720Q>", width: 5120, height: 1440 }];
  const menu = (win, list) => windowMenuItems({ win, windows, outputs: list });
  const [row, ...more] = byLabel(menu(windows[0], outputs), "Move to Display").children;
  assert.deepEqual([row.label, row.literal, row.monitor, row.winId, row.nativeIncarnation, more.length], ["Dell <U2720Q>", true, "HDMI-A-1", "1", "a", 0]);
  const calls = [];
  await runWindowMenuAction({ rpc: async (...call) => { calls.push(call); return { ok: true }; } }, row);
  assert.deepEqual(calls, [["DesktopWindowRpc.placeWindow", { windowId: "1", expectedIncarnation: "a", monitor: "HDMI-A-1" }]]);
  assert.equal(byLabel(menu(windows[0], outputs.slice(0, 1)), "Move to Display"), undefined);
  const slots = (win) => byLabel(menu(win, outputs), "Move to").children.map((item) => item.slot).filter(Boolean);
  assert.equal(slots(windows[0]).includes("center-half"), false);
  const wide = slots({ ...windows[0], workspace: { x: 0, y: 0, output: "HDMI-A-1" } });
  assert.ok(wide.includes("center-half") && wide.every((slot) => SLOTS.includes(slot)));
});

test("tiling takes this workspace's visible windows, this one first, and needs two", () => {
  assert.deepEqual(tileable(windows, windows[2]).map((win) => win.id), ["3", "1", "2"]);
  assert.equal(byLabel(windowMenuItems({ win: windows[2], windows }), "Tile the windows").disabled, false);
  assert.equal(byLabel(windowMenuItems({ win: windows[3], windows }), "Tile the windows").disabled, true);
});

test("Always open here is ticked when the app has a place, and layouts are listed by name", () => {
  const places = { ok: true, apps: [{ app: "org.gimp.GIMP", slot: "left" }], layouts: [{ name: "Work" }] };
  assert.deepEqual([windows[2], windows[0]].map((win) => { const row = byLabel(windowMenuItems({ win, windows, places }), "Always open here"); return [row.checked, row.action]; }),
    [[true, "win_place_forget"], [false, "win_place_remember"]]);
  const layouts = byLabel(windowMenuItems({ win: windows[0], windows, places }), "Saved layouts").children;
  assert.deepEqual(layouts.map((row) => row.layout || row.action || row.type), ["Work", "divider", "win_layouts_settings"]);
});

test("a layout's name and a window's title stay as they are in every language", () => {
  const menu = Object.assign(Object.create(OsContextMenu.prototype), { t: () => "TRANSLATED", button: (_class, html) => ({ html, dataset: {} }), log: { info() {} } });
  const items = windowMenuItems({ title: "Close", win: windows[0], windows, places: { ok: true, apps: [], layouts: [{ name: "Delete <b>" }] } });
  const { html } = menu.renderActionItem(byLabel(items, "Saved layouts").children[0], {});
  assert.match(html, /<span data-i18n-skip>Delete &lt;b&gt;<\/span>/);
  assert.match(menu.renderActionItem(byLabel(items, "Always open here"), {}).html, /TRANSLATED/);
  assert.equal(items[0].literal, true);
});

test("without the window list the menu still minimizes, maximizes and closes", () => {
  assert.deepEqual(windowMenuItems({ title: "x", win: null, winId: "9" }).filter((item) => item.action).map((item) => [item.action, item.winId]),
    [["win_minimize", "9"], ["win_maximize", "9"], ["win_close", "9"]]);
});

function owner(reply) {
  const calls = [];
  return { calls, t: (key) => key, log: { warn() {}, info() {} },
    async rpc(method, params) { calls.push([method, params]); if (method.startsWith("NotificationRpc")) return {}; if (reply instanceof Error) throw reply; return reply; } };
}

test("a choice acts on that window, and a refusal is said without the server's words", async () => {
  const fine = owner({ ok: true });
  assert.equal(await runWindowMenuAction(fine, { action: "win_place", winId: "1", nativeIncarnation: "a", slot: "top-left" }), true);
  await runWindowMenuAction(fine, { action: "win_tile", windowIds: ["3", "1"] });
  assert.deepEqual(fine.calls, [["DesktopWindowRpc.placeWindow", { windowId: "1", expectedIncarnation: "a", slot: "top-left" }], ["DesktopWindowRpc.tileWindows", { windowIds: ["3", "1"] }]]);
  assert.equal(await runWindowMenuAction(fine, { action: "win_close" }), false);
  for (const [reply, text] of [[{ ok: false, code: "NO_WINDOW", error: "raw" }, "That window is closed."], [{ ok: false, failed: [{ code: "NOT_CONFIRMED", error: "raw" }] }, "This app may keep a size of its own."],
    [new Error("raw"), "Try again in a moment."]]) {
    const failing = owner(reply);
    await runWindowMenuAction(failing, { action: "win_place", winId: "1", slot: "left" });
    const { notif } = failing.calls.at(-1)[1];
    assert.equal(notif.text, text);
    assert.doesNotMatch(JSON.stringify(notif), /raw/);
  }
});

test("Alt+Space, a title bar and the panel open this menu; its Close goes to the window it was opened for", async () => {
  const root = Object.create(OsDesktopRoot.prototype);
  const shown = [], calls = [];
  Object.assign(root, { log: { info() {}, warn() {} }, windows: [], activeWindow: null, spawnNativeContextMenu: (...args) => shown.push(args),
    rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("listWindows") ? windows : { ok: true, apps: [], layouts: [] }; } });
  const prior = globalThis.window;
  globalThis.window = { innerWidth: 1280, innerHeight: 720 };
  try {
    await root.showActiveWindowContextMenu();
    await root.showRequestedWindowContextMenu({ type: "window", windowInstanceId: "w1", appId: "org.appmage.Files", title: "Home" });
    await root.showRequestedWindowContextMenu({ type: "window", winId: "3", x: 1, y: 2 });
  } finally { globalThis.window = prior; }
  assert.deepEqual(shown.map((args) => byLabel(args[3], "Close Window").winId), ["2", "1", "3"]);
  assert.ok(shown.every((args) => byLabel(args[3], "Move to")));
  calls.length = 0;
  await root.handleContextMenuAction(byLabel(shown[1][3], "Close Window"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ["DesktopWindowRpc.performAction", { id: "1", action: "close", expectedIncarnation: "a" }]);
});

test("a window list that doesn't come leaves the short menu, soon", { timeout: 5000 }, async () => {
  const shown = [], root = Object.assign(Object.create(OsDesktopRoot.prototype), { log: { info() {}, warn() {} }, rpc: () => new Promise(() => {}), spawnNativeContextMenu: (...args) => shown.push(args) });
  await Promise.race([root.openWindowMenu(1, 2, { winId: "3", title: "x" }), new Promise((resolve) => setTimeout(resolve, 3000))]);
  assert.deepEqual(shown[0]?.[3].filter((item) => item.action).map((item) => item.action), ["win_minimize", "win_maximize", "win_close"]);
});

test("the log says which action was chosen, never the title in the row", () => {
  const lines = [], menu = Object.assign(Object.create(OsContextMenu.prototype), { t: (key) => key, dispatchAction() {}, sendAction() {}, close() {}, log: { info: (...args) => lines.push(args), warn() {}, error() {} },
    button: (_class, html, onClick) => ({ html, dataset: {}, onClick }) });
  const row = menu.renderActionItem({ type: "action", label: "Letter to Ana", literal: true, action: "win_close", winId: "1" }, {});
  try { row.onClick({ stopPropagation() {}, preventDefault() {} }); } catch { /* what the click does then needs a page */ }
  assert.equal(lines.length > 0, true);
  assert.doesNotMatch(JSON.stringify(lines), /Letter to Ana/);
  assert.match(JSON.stringify(lines[0]), /win_close/);
});
