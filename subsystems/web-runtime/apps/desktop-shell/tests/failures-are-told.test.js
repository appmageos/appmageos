// What the desktop could not do is said to the person: a start that failed, a list that could not be read, a device that
// did not connect. Each of these used to end in a log line only, or in "nothing found".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { OsCalendarPanel } from "../src/client/components/overlays/OsCalendarPanel.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_m, name) => values[name]);
globalThis.window ??= new EventTarget();
globalThis.CustomEvent ??= class extends Event { constructor(type, init) { super(type); this.detail = init?.detail; } };

/** A component whose launch RPC answers with ANSWER (an Error is thrown); told[] holds what the person was shown. */
function owner(Type, answer, extra = {}) {
  const told = [];
  const it = Object.create(Type.prototype);
  for (const [name, value] of Object.entries({ log, t, ...extra })) Object.defineProperty(it, name, { value, writable: true, configurable: true });
  it.rpc = async (method, params) => {
    if (method === "NotificationRpc.receiveNotification") { told.push(params.notif); return {}; }
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { it, told };
}

const refusals = [new Error("no such unit"), { success: false, code: "LAUNCH_FAILED" }];

test("the dock says that an app did not open, and its icon stops pulsing", async () => {
  for (const answer of refusals) {
    const { it, told } = owner(OsDesktopDock, answer, { runningStates: {}, launchingAppIds: new Set(["a.Notes"]), element: null });
    await it.handleLaunch({ id: "a.Notes", name: "Notes" });
    assert.deepEqual(told.map((n) => n.title), ["Couldn't open Notes"]);
    assert.equal(it.launchingAppIds.size, 0);
    assert.equal(/unit|LAUNCH_FAILED/u.test(JSON.stringify(told)), false, "no raw error");
  }
});

test("the launcher says it too; the Assistant's strict call gets the error instead", async () => {
  for (const answer of refusals) {
    const { it, told } = owner(OsAppLauncher, answer);
    assert.equal((await it.handleLaunch({ id: "a.Notes", name: "Notes" })).success, false);
    assert.deepEqual(told.map((n) => n.title), ["Couldn't open Notes"]);
    await assert.rejects(it.handleLaunch({ id: "a.Notes", name: "Notes" }, { strict: true }));
    assert.equal(told.length, 1);
  }
});

test("a file on the desktop that can't be opened is named", async () => {
  for (const answer of refusals) {
    const { it, told } = owner(OsDesktopCanvas, answer);
    await it.openDesktopItem({ path: "/home/a/Desktop/plan.pdf", isDir: false });
    assert.deepEqual(told.map((n) => n.title), ["Couldn't open plan.pdf"]);
  }
  const { it, told } = owner(OsDesktopCanvas, { success: true });
  await it.openDesktopItem({ path: "/home/a/Desktop/Plans", isDir: true });
  assert.deepEqual(told, []);
});

test("a search that failed is not \"No matches found\"", () => {
  for (const [searchError, expected] of [["QUERY_FAILED", "Search isn't working right now."], [null, null]]) {
    const { it } = owner(OsAppLauncher, null, { omniResults: [], searchError, searchQuery: "x", escapeHtml: String });
    let shown = null;
    it.renderFailure = (_grid, message) => { shown = message; };
    const grid = { innerHTML: "", replaceChildren() {}, classList: { add() {}, remove() {} } };
    try { it.renderOmniResults(grid); } catch (error) { if (searchError) throw error; }
    assert.equal(shown, expected);
  }
});

function bluetoothRow(connected) {
  const status = { textContent: "" }, classes = new Set();
  return { status, disabled: false, dataset: { btAddress: "AA:BB", connected: String(connected) },
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, classes, querySelector: () => status };
}

test("a Bluetooth device's row says that it is connecting, and how it ended", async () => {
  for (const [connected, answer, during, after, state] of [
    [false, { success: true }, "Connecting…", "Connected", "true"],
    [false, new Error("br-connection-page-timeout"), "Connecting…", "Couldn't connect", "false"],
    [true, { success: true }, "Disconnecting…", "Connect", "false"],
    [true, new Error("x"), "Disconnecting…", "Couldn't disconnect", "true"],
  ]) {
    const { it } = owner(OsQuickSettings, answer), row = bluetoothRow(connected);
    const running = it.toggleBluetoothDevice(row);
    assert.deepEqual([row.status.textContent, row.disabled], [during, true]);
    await running;
    assert.deepEqual([row.status.textContent, row.disabled, row.dataset.connected], [after, false, state]);
  }
});

test("a brightness that is refused says why, and the slider goes back to the real level", async () => {
  const problem = { hidden: true, textContent: "" }, slider = { value: 20 };
  const { it } = owner(OsQuickSettings, null, { container: { querySelector: () => problem } });
  it.rpc = async (method) => { if (method === "SystemRpc.getSystemControls") return { brightness: 70 }; throw new Error("only the account at the screen"); };
  await it.changeBrightness(20, slider);
  assert.deepEqual([problem.hidden, problem.textContent, slider.value], [false, "only the account at the screen", 70]);
  it.rpc = async () => true;
  await it.changeBrightness(30, slider);
  assert.equal(problem.hidden, true);
});

test("Quick Settings names all three power modes, and saved settings never overwrite the live state", async () => {
  const { it } = owner(OsQuickSettings, null);
  assert.deepEqual(["power-saver", "balanced", "performance"].map((mode) => it.powerModeName(mode)), ["Power Saver", "Balanced", "Performance"]);
  const source = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("this.settingsChangedHandler = "), source.indexOf('socket.on("SETTINGS_CHANGED"'));
  assert.equal(/textContent/u.test(handler), false);
  assert.match(handler, /systemControlsChangedHandler/u);
});

test("a month whose events could not be read does not look like a free month", () => {
  const problem = { hidden: true, textContent: "" };
  const grid = { querySelectorAll: () => [] };
  const container = { querySelector: (s) => ({ ".os-calendar-grid": grid, ".os-calendar-problem": problem }[s] || null) };
  const { it } = owner(OsCalendarPanel, null, { container, config: {} });
  it._markerPhase = "unavailable"; it.applyMonthMarkers();
  assert.deepEqual(problem, { hidden: false, textContent: "Your events couldn't be read." });
  it._markerPhase = "observed"; it.applyMonthMarkers();
  assert.deepEqual(problem, { hidden: true, textContent: "" });
});

test("a power action that fails on the sign-in screen leaves a dialog that can be answered again", async () => {
  const source = await readFile(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");
  const start = source.indexOf("Action ${action} failed");
  const failed = source.slice(start, source.indexOf("});", start));
  assert.match(failed, /modalConfirmBtn\.disabled = false/u);
  assert.match(failed, /That didn't work\. Try again\./u);
  assert.equal(/hideModalDialog/u.test(failed), false);
});

test("the dock's menu closes the window preview that would lie over it", async () => {
  const source = await readFile(new URL("../src/client/components/panel/OsDesktopDock.js", import.meta.url), "utf8");
  const at = source.indexOf('btn.addEventListener("contextmenu"');
  const handler = source.slice(at, source.indexOf("this.showDockContextMenu", at));
  assert.match(handler, /clearTimeout\(hoverTimeout\)/u);
  assert.match(handler, /this\.hideHoverPreviews\(\)/u);
});
