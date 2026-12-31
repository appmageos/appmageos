// Panels on each monitor: which there are, their windows, and the change from Settings, the panel menu and the Assistant.
import test from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { monitorChoice, monitorKey, panelsOn, panelWindows, withMonitorChoice } from "../src/client/core/MonitorPanels.js";
import { placedOutputs } from "../src/server/helpers/os-config/PanelLayout.js";

const laptop = { name: "eDP-1", description: "AU Optronics 0x243D (eDP-1)", main: true };
const wide = { name: "HDMI-A-1", description: "Acme Wide 42 (HDMI-A-1)", main: false };
const custom = { presetMode: "custom", panels: [{ id: "bar", position: "top", height: 32 }, { id: "dock", position: "bottom", height: 56 }] };
const ids = (settings, outputs) => panelWindows(settings, "custom", outputs).map((w) => w.id);

test("another monitor has the main one's panels, none, or its own", () => {
  assert.deepEqual(ids(custom, [wide, laptop]), ["panel_bar", "panel_dock", "panel_bar@HDMI-A-1", "panel_dock@HDMI-A-1"], "the main monitor's first: the copies live in their processes");
  assert.deepEqual(ids(withMonitorChoice(custom, "custom", wide, { panels: "none" }), [laptop, wide]), ["panel_bar", "panel_dock"]);
  const own = withMonitorChoice(custom, "custom", wide, { panels: "own" });
  own.monitors[monitorKey(wide)].panels = [{ id: "bar", position: "left", height: 40 }];
  assert.deepEqual(panelWindows(own, "custom", [laptop, wide]).map((w) => [w.id, w.panel.position]), [["panel_bar", "top"], ["panel_dock", "bottom"], ["panel_bar@HDMI-A-1", "left"]]);
});

test("the choice belongs to the monitor, not to its port, and rests while it is the main one", () => {
  const settings = withMonitorChoice(custom, "custom", wide, { panels: "none" });
  assert.deepEqual(panelsOn(settings, "custom", { ...wide, name: "DP-2", description: "Acme Wide 42 (DP-2)" }), []);
  assert.equal(panelsOn(settings, "custom", { ...wide, main: true }).length, 2);
  assert.equal(monitorKey({ name: "HEADLESS-1" }), "HEADLESS-1");
});

test("the default choice leaves nothing behind, damaged ones count as the default", () => {
  const changed = withMonitorChoice(custom, "custom", wide, { panels: "none", dockWindows: "monitor" });
  assert.deepEqual(withMonitorChoice(changed, "custom", wide, { panels: "same", dockWindows: "all" }), custom);
  for (const monitors of [null, [], "x", { [monitorKey(wide)]: { panels: [], dockWindows: 3 } }, { [monitorKey(wide)]: { panels: [null, { position: "top" }] } }]) {
    assert.deepEqual(monitorChoice({ ...custom, monitors }, wide), { panels: "same", dockWindows: "all" });
  }
});

test("a monitor that is off or shows another one's picture has no panels of its own", () => {
  const displays = [laptop, wide, { name: "DP-3", enabled: false }].map(({ main: _main, ...d }, i) => ({ currentMode: "1920x1080", position: `${i * 1920},0`, ...d }));
  assert.deepEqual(placedOutputs(displays, {}), [laptop, wide]);
  assert.deepEqual(placedOutputs(displays, { mainMonitor: "HDMI-A-1" }).map((o) => o.main), [false, true]);
  assert.deepEqual(placedOutputs(displays, { monitors: [{ name: "HDMI-A-1", mirror: "eDP-1" }] }), [laptop]);
});

function service(panel) {
  const store = { panel: structuredClone(panel), display: {} };
  return Object.assign(Object.create(OSConfigurationService.prototype), { store,
    identity: { requireCurrentUser: () => ({ username: "u" }) }, _themePreset: async () => "orion",
    getDisplays: async () => [{ ...laptop, enabled: true, currentMode: "1366x768", position: "0,0" }, { ...wide, enabled: true, currentMode: "2560x1080", position: "1366,0" }],
    getSettings: async (name) => store[name],
    updateSettingsStrict: async (name, change) => { store[name] = (await change(structuredClone(store[name]))) || store[name]; } });
}

test("a request for one monitor changes only that one, and is read back", async () => {
  const self = service(custom);
  assert.deepEqual(await self.setMonitorPanels({ monitor: "HDMI-A-1", panels: "none" }), { ok: true, verified: true, monitor: "HDMI-A-1", main: false, panels: "none", dockWindows: "all" });
  assert.match((await self.setPanel({ monitor: "HDMI-A-1", position: "left" })).error, /no panels/u);
  assert.equal((await self.setMonitorPanels({ monitor: "HDMI-A-1", panels: "same" })).ok, true);
  const moved = await self.setPanel({ monitor: "HDMI-A-1", panelId: "bar", position: "left" });
  assert.deepEqual([moved.ok, moved.panel.position], [true, "left"]);
  assert.deepEqual(self.store.panel.panels, custom.panels, "the main monitor's stay");
  const { monitors } = await self.getPanels();
  assert.deepEqual(monitors.map((m) => m.panels), ["main", "own"]);
  assert.deepEqual(monitors[1].ownPanels.map((p) => [p.id, p.position]), [["bar", "left"], ["dock", "bottom"]]);
  assert.equal((await self.setMonitorPanels({ monitor: "HDMI-A-1", dockWindows: "monitor" })).dockWindows, "monitor");
  assert.equal((await self.setMonitorPanels({ monitor: "eDP-1", dockWindows: "monitor" })).ok, true, "the main one's dock too");
});

test("an unknown monitor, or other panels for the main one, are refused in words", async () => {
  const self = service(custom);
  assert.match((await self.setMonitorPanels({ monitor: "DP-9", panels: "none" })).error, /No display DP-9; displays: eDP-1, HDMI-A-1/u);
  assert.match((await self.setMonitorPanels({ monitor: "eDP-1", panels: "none" })).error, /main display/u);
  assert.match((await self.setPanel({ monitor: "DP-9", position: "left" })).error, /No display/u);
  assert.deepEqual(self.store.panel, custom);
});
