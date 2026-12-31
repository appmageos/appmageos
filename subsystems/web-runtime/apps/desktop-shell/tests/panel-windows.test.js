// The panel windows of every monitor follow the monitors and the settings: made, closed and made again only where needed.
import test from "node:test";
import assert from "node:assert/strict";
import { withMonitorChoice } from "../../system-ui-server/src/client/core/MonitorPanels.js";
import { shellSurfaceId, shellSurfaceOutput } from "../src/client/ShellSurface.js";

const listeners = {};
globalThis.localStorage = { store: {}, getItem(key) { return this.store[key] ?? null; }, setItem(key, value) { this.store[key] = value; }, removeItem(key) { delete this.store[key]; } };
globalThis.window = { Logger: class { warn() {} info() {} }, localStorage, addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; } };
const { PanelWindows } = await import("../src/client/PanelWindows.js");

const laptop = { name: "eDP-1", description: "Panel", main: true };
const left = { name: "HDMI-A-1", description: "Left", main: false };
const right = { name: "DP-1", description: "Right", main: false };
const settings = { presetMode: "custom", panels: [{ id: "bar", position: "top", height: 32 }, { id: "dock", position: "left", height: 56, autoHide: true }] };

function desktop(outputs, saved = settings) {
  const state = { saved, open: new Map(), calls: [] };
  state.plug = (next) => { window.__appmageOutputs = next; listeners["appmage-outputs"]?.(); };
  window.__appmageOutputs = outputs;
  state.panels = new PanelWindows(() => ({ settings: state.saved, presetMode: "custom" }), {
    createWindow: (config) => { assert.ok(!state.open.has(config.id), `${config.id} is made once`); state.open.set(config.id, config); state.calls.push(`+${config.id}`); },
    destroyWindow: (id) => { state.open.delete(id); state.calls.push(`-${id}`); }
  });
  state.panels.sync();
  state.changes = () => state.calls.splice(0);
  return state;
}

test("a second monitor gets the panels too, in the web process of the main one's, and keeps the main ones as they are", () => {
  const d = desktop([laptop]);
  assert.deepEqual(d.changes(), ["+panel_bar", "+panel_dock"]);
  // The shell keeps panel windows over a reload of the desktop page: making one again must also show it.
  assert.ok([...d.open.values()].every((config) => config.visible === true));
  d.plug([left, laptop]);
  assert.deepEqual(d.changes(), ["+panel_bar@HDMI-A-1", "+panel_dock@HDMI-A-1"]);
  const copy = d.open.get("panel_dock@HDMI-A-1");
  assert.deepEqual([copy.output, copy.sharePageWith, copy.anchors, copy.width, copy.exclusiveZone], ["HDMI-A-1", "panel_dock", "left,top,bottom", 56, 0]);
  const main = d.open.get("panel_dock");
  assert.deepEqual([main.output, main.sharePageWith, new URL(main.url).searchParams.get("output")], [undefined, undefined, null]);
  assert.equal(shellSurfaceId(new URL(copy.url).search), copy.id);
  assert.equal(shellSurfaceOutput(new URL(copy.url).search), "HDMI-A-1");
  assert.equal(shellSurfaceId(new URL(main.url).search), main.id);
  d.plug([laptop]);
  assert.deepEqual(d.changes(), ["-panel_bar@HDMI-A-1", "-panel_dock@HDMI-A-1"]);
});

test("a change of one monitor's panels leaves the other monitors alone; the main one's renew their copies", () => {
  const d = desktop([laptop, left, right]);
  d.changes();
  d.saved = withMonitorChoice(d.saved, "custom", left, { panels: "none" });
  d.panels.sync();
  assert.deepEqual(d.changes(), ["-panel_bar@HDMI-A-1", "-panel_dock@HDMI-A-1"]);
  d.panels.sync();
  assert.deepEqual(d.changes(), [], "nothing new, nothing done");
  d.saved = { ...d.saved, panels: [{ ...settings.panels[0], height: 40 }] };
  d.panels.sync();
  assert.deepEqual(d.changes(), ["-panel_bar@DP-1", "-panel_dock@DP-1", "-panel_bar", "-panel_dock", "+panel_bar", "+panel_bar@DP-1"]);
});

test("another main monitor: its copies end and the old one gets copies", () => {
  const d = desktop([laptop, left]);
  d.changes();
  d.plug([{ ...laptop, main: false }, { ...left, main: true }]);
  assert.deepEqual(d.changes(), ["-panel_bar@HDMI-A-1", "-panel_dock@HDMI-A-1", "+panel_bar@eDP-1", "+panel_dock@eDP-1"], "the main ones are moved by the shell, not made again");
});

test("the other pages of the shell can read which monitors there are", () => {
  desktop([{ ...laptop, width: 1920, height: 1080, scale: 1 }, { ...left, width: 5120, height: 1440, scale: 1 }]);
  assert.deepEqual(JSON.parse(localStorage.getItem("appmage.outputs")), [{ ...laptop, width: 1920, height: 1080 }, { ...left, width: 5120, height: 1440 }]);
});
