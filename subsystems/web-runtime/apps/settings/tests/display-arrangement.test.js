// Settings > Display: monitors could not be dragged (the arrangement had no pointer handling at all, only a
// click), and "Move Left/Right" counted resolution instead of desktop size, so a scaled screen got a gap the
// pointer cannot cross. A laptop at 1920x1080 and a monitor at 1366x768, as on the machine that reported it.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import DisplayPanel from "../src/client/components/panels/DisplayPanel.js";

const { currentMonitors } = await import("../src/client/components/panels/DisplayPanel.js");
const { dropped, logicalSize, mainMonitorName, movedTo, rectOf, snapPosition, tidy } = await import("../../system-ui-server/src/client/core/DisplayArrangement.js");

ownGlobals({ document: { createElement: () => ({}), querySelector: () => null }, window: { addEventListener() {}, removeEventListener() {} } });

const laptop = (extra = {}) => ({ name: "eDP-1", enabled: true, mode: "1920x1080@60", position: "0,0", transform: "normal", scale: 1, ...extra });
const monitor = (extra = {}) => ({ name: "HDMI-A-1", enabled: true, mode: "1366x768@60", position: "1920,0", transform: "normal", scale: 1, ...extra });
const places = (monitors) => monitors.map((m) => m.position);

/** Neither gaps nor overlaps: what the pointer needs to cross. */
function assertJoined(monitors, label) {
  const rects = monitors.map(rectOf);
  const touching = (a, b) => {
    const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    assert.ok(!(x > 0 && y > 0), `${label}: overlap`);
    return (x === 0 && y > 0) || (y === 0 && x > 0);
  };
  const joined = new Set([0]);
  for (let pass = 0; pass < rects.length; pass += 1) rects.forEach((a, i) => { if (rects.some((b, j) => joined.has(j) && i !== j && touching(a, b))) joined.add(i); });
  assert.equal(joined.size, rects.length, `${label}: a gap in ${places(monitors)}`);
}

test("a monitor's desktop size follows scale and rotation", () => {
  assert.deepEqual(logicalSize(laptop({ scale: 1.25 })), { width: 1536, height: 864 });
  assert.deepEqual(logicalSize(monitor({ transform: "90" })), { width: 768, height: 1366 });
});

test("dropping snaps to the nearest side, lines edges up, and never overlaps or leaves a gap", () => {
  const both = [laptop(), monitor()];
  assert.deepEqual(places(dropped(both, 1, { x: -1300, y: 20 }, 60)), ["1366,0", "0,0"], "to the left, tops lined up");
  assert.deepEqual(places(dropped(both, 1, { x: 250, y: -700 }, 60)), ["0,768", "277,0"], "above, centred");
  assert.deepEqual(places(dropped(both, 1, { x: 1900, y: 330 }, 60)), ["0,0", "1920,312"], "right, bottoms lined up");
  assert.deepEqual(places(dropped(both, 1, { x: 9000, y: 9000 }, 0))[1], "1840,1080", "dropped far away: still in touch");
  for (let x = -3000; x <= 3000; x += 370) for (let y = -2000; y <= 2000; y += 290) assertJoined(dropped(both, 1, { x, y }, 40), `${x},${y}`);
  const three = [laptop(), monitor(), { ...monitor(), name: "DP-1", position: "3286,0" }];
  for (let x = -3000; x <= 5000; x += 410) for (let y = -2000; y <= 2000; y += 310) assertJoined(dropped(three, 1, { x, y }, 40), `middle of three to ${x},${y}`);
  assert.deepEqual(snapPosition({ width: 10, height: 10 }, [], { x: 5, y: 5 }), { x: 0, y: 0 });
});

test("a scale, rotation or resolution change keeps the monitors joined", () => {
  assert.deepEqual(places(tidy([laptop({ scale: 1.25 }), monitor()])), ["0,0", "1536,0"]);
  assert.deepEqual(places(tidy([laptop({ transform: "90" }), monitor()])), ["0,0", "1080,0"]);
  assert.deepEqual(places(tidy([laptop(), monitor()])), ["0,0", "1920,0"], "nothing to do: unchanged");
  assert.deepEqual(places(tidy([laptop({ mirror: "x" }), monitor()])), ["0,0", "0,0"], "a mirrored one has no place");
});

test("arrow keys and buttons move a monitor to each side", () => {
  const both = [laptop(), monitor()];
  assert.deepEqual(places(movedTo(both, 1, "left")), ["1366,0", "0,0"]);
  assert.deepEqual(places(movedTo(both, 1, "up")), ["0,768", "0,0"]);
  assert.deepEqual(places(movedTo(both, 1, "down")), ["0,0", "0,1080"]);
  assert.deepEqual(places(movedTo(movedTo(both, 1, "left"), 1, "right")), ["0,0", "1920,0"]);
  assert.equal(movedTo([laptop()], 0, "left")[0].position, "0,0", "one monitor stays");
});

test("the main display agrees with the shell's rule", () => {
  assert.equal(mainMonitorName([monitor({ position: "0,0" }), laptop({ position: "1366,0" })], ""), "eDP-1");
  assert.equal(mainMonitorName([monitor(), laptop()], "HDMI-A-1"), "HDMI-A-1");
  assert.equal(mainMonitorName([monitor({ enabled: false }), laptop()], "HDMI-A-1"), "eDP-1");
});

test("the page shows what the screens do now, not a saved list of other values", () => {
  const displays = [{ name: "eDP-1", enabled: true, currentMode: "1920x1080", currentRefresh: 60, position: "1366,0", transform: "normal", scale: 1.25 }, { name: "HDMI-A-1", enabled: false, preferredMode: "1366x768", position: "0,0", scale: 1 }];
  const saved = [{ name: "eDP-1", enabled: true, mode: "1280x720@60", position: "0,0", scale: 1 }, { name: "HDMI-A-1", enabled: false, mode: "1024x768@75", position: "1920,0", scale: 1 }];
  const [first, second] = currentMonitors(displays, saved);
  assert.deepEqual([first.mode, first.position, first.scale], ["1920x1080@60", "1366,0", 1.25]);
  assert.deepEqual([second.enabled, second.mode, second.position], [false, "1024x768@75", "1920,0"], "a switched-off one as it was saved");
});

test("dragging a monitor applies the new arrangement once, on release", async () => {
  const container = fakeContainer(), shell = countingShell({ settings: { monitors: [laptop(), monitor()] } });
  const panel = new DisplayPanel();
  panel.renderDisplayContent(shell, container);
  const box = container.querySelector(".visual-monitor-box");
  box.dataset.index = "1";
  await panel.bindEvents(shell, container);
  const scale = panel.canvas.scale;
  const drag = async (dx, dy, end = "pointerup") => {
    for (const type of ["pointermove", "pointerup", "pointercancel"]) box.listeners[type] = [];
    await box.listeners.pointerdown.at(-1)({ button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    await box.fire("pointermove", { clientX: 100 + dx, clientY: 100 + dy });
    const during = shell.changes;
    await box.fire(end, { clientX: 100 + dx, clientY: 100 + dy });
    return during;
  };
  assert.equal(await drag(1, 1), 0);
  assert.equal(shell.changes, 0, "a press without a move only selects");
  await drag(-3300 * scale, 0, "pointercancel");
  assert.deepEqual([shell.changes, places(shell.settings.monitors)], [0, ["0,0", "1920,0"]], "a cancelled drag changes nothing");
  assert.equal(await drag(-3300 * scale, 0), 0, "nothing is applied while dragging");
  assert.equal(shell.changes, 1, "applied (and Keep / Revert asked) on release");
  assert.deepEqual(places(shell.settings.monitors), ["1366,0", "0,0"]);
});

test("choosing the main display and mirroring", async () => {
  const container = fakeContainer(), shell = countingShell({ settings: { monitors: [laptop(), monitor()], mainMonitor: "" } });
  const panel = new DisplayPanel();
  panel.selectedMonitorIndex = 1;
  panel.renderDisplayContent(shell, container);
  assert.match(container.innerHTML, /id="mon-mirror"/u);
  assert.match(container.innerHTML, /data-movable/u);
  const mirror = container.querySelector("#mon-mirror"), main = container.querySelector("#mon-main");
  const last = (el, target) => el.listeners.change.at(-1)({ target });
  last(mirror, { value: "eDP-1" });
  assert.equal(shell.settings.monitors[1].mirror, "eDP-1");
  assert.doesNotMatch(container.innerHTML, /data-movable/u, "one place left: nothing to arrange");
  last(mirror, { value: "" });
  assert.equal(shell.settings.monitors[1].mirror, undefined);
  assert.deepEqual(places(shell.settings.monitors), ["0,0", "1920,0"]);
  last(main, { checked: true });
  assert.equal(shell.settings.mainMonitor, "HDMI-A-1");
});

test("the only display that is on cannot be switched off", () => {
  const container = fakeContainer(), shell = countingShell({ settings: { monitors: [laptop()] } });
  new DisplayPanel().renderDisplayContent(shell, container);
  assert.match(container.innerHTML, /id="mon-enabled" checked disabled/u);
  assert.doesNotMatch(container.innerHTML, /id="mon-main"|btn-mon-pos/u, "nothing about several monitors with one");
});

test("the picture of a display: only what it can, brightness and night light at once, the rest with Keep", async () => {
  const container = fakeContainer(), calls = [];
  const can = (on = false) => ({ supported: true, on }), no = { supported: false, on: false };
  const pictures = [
    { monitor: "eDP-1", ownScreen: true, vrr: no, tenBit: no, nightLight: true, brightness: { supported: false } },
    { monitor: "HDMI-A-1", ownScreen: false, vrr: can(), tenBit: can(), nightLight: true, brightness: { supported: true, percent: 40 } }];
  let answer = { ok: true, nightLight: false, brightness: { supported: true, percent: 75 } };
  const shell = countingShell({ settings: { monitors: [laptop(), monitor()], mainMonitor: "" },
    rpc: async (method, params) => { calls.push([method.split(".")[1], params]); return method.endsWith("getMonitorPicture") ? { monitors: pictures } : answer; } });
  const panel = new DisplayPanel();
  await panel.loadPictures(shell, container);
  const rows = container.querySelector("#mon-picture");
  assert.match(rows.innerHTML, /mon-night-light/u);
  assert.doesNotMatch(rows.innerHTML, /mon-brightness|mon-vrr|mon-ten-bit/u, "the laptop's own screen can none of these");
  panel.selectedMonitorIndex = 1;
  await panel.loadPictures(shell, container);
  assert.match(rows.innerHTML, /id="mon-brightness"[^>]*value="40"[\s\S]*mon-vrr[\s\S]*mon-ten-bit/u);

  const press = (id, target) => container.querySelector(`#${id}`).listeners.change.at(-1)({ target });
  press("mon-vrr", { checked: true });
  assert.equal(shell.settings.monitors[1].vrr, true, "saved with the arrangement, so Revert undoes it");
  press("mon-vrr", { checked: false });
  assert.equal("vrr" in shell.settings.monitors[1], false);
  container.querySelector("#mon-brightness").value = "75";
  press("mon-brightness", {});
  press("mon-night-light", { checked: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.filter(([name]) => name === "setMonitorPicture").map(([, p]) => p), [{ monitor: "HDMI-A-1", brightness: 75 }, { monitor: "HDMI-A-1", nightLight: false }]);
  assert.equal(shell.changes, 0);
  answer = { ok: false, error: "no answer" };
  await panel.choosePicture(shell, container, "HDMI-A-1", { brightness: 5 });
  assert.deepEqual(shell.statuses, [{ text: "The display did not take this change", type: "error" }]);
  assert.equal(calls.at(-1)[0], "getMonitorPicture", "shows again what the display really has");

  shell.settings.monitors[1].enabled = false;
  assert.equal(panel.pictureRows(shell), "");
});
