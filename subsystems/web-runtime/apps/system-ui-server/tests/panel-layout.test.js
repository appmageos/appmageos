// The panel is changed as it is drawn: under a preset (the default follows the desktop
// style) a panel's own position is ignored, so a change makes the shown layout custom first.
import test from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { changePanel, describePanels } from "../src/server/helpers/os-config/PanelLayout.js";

function fake(panel, themeId = "orion") {
  const store = { panel: structuredClone(panel), appearance: { themeId } };
  return { store, identity: { requireCurrentUser: () => ({ username: "u" }) },
    appServer: { getService: async () => ({ getTheme: async (id) => ({ id, osPreset: id === "yaru-ubuntu" ? "ubuntu" : "orion" }) }) },
    getSettings: async (n) => store[n], saveSettings: async (n, v) => { store[n] = v; },
    updateSettingsStrict: async function (n, fn) { const next = await fn(structuredClone((await this.getSettings(n)) || {})); if (next) await this.saveSettings(n, next); return next || (await this.getSettings(n)); }, // Setters read-modify-write under the group's lock
    _themePreset: OSConfigurationService.prototype._themePreset };
}
const setPanel = (self, change) => OSConfigurationService.prototype.setPanel.call(self, change);

test("moving the panel under the default preset takes effect (custom layout) and is read back", async () => {
  const self = fake({ position: "top", autoHide: false });
  const shownBefore = describePanels(self.store.panel, "orion").panels[0];
  assert.equal(shownBefore.position, "top");
  const out = await setPanel(self, { position: "bottom" });
  assert.deepEqual([out.ok, out.panel.position, self.store.panel.presetMode], [true, "bottom", "custom"]);
  assert.match(out.note, /orion layout/u);
  assert.equal(describePanels(self.store.panel, "orion").panels[0].position, "bottom");
});

test("only the legacy flat key would not have moved it", () => {
  // The old way (what the Assistant could reach before): position on the panel settings only.
  assert.equal(describePanels({ position: "bottom" }, "orion").panels[0].position, "top");
});

test("auto-hide, removing the clock, bad values", async () => {
  const self = fake({});
  assert.equal((await setPanel(self, { autoHide: true })).panel.autoHide, true);
  const out = await setPanel(self, { removeApplet: "clock" });
  assert.ok(!out.panel.applets.some((a) => a.endsWith(":clock")));
  assert.equal((await setPanel(self, { removeApplet: "clock" })).code, "INVALID_VALUE");
  assert.match(changePanel({}, "orion", { position: "middle" }).error, /position/u);
});

test("a save that didn't stick is not reported as done", async () => {
  const self = fake({});
  self.saveSettings = async () => {};
  assert.equal((await setPanel(self, { position: "left" })).ok, false);
});

// Run 19: "hide the clock from the panel" sent panelId "default" and was refused.
test("the panel named as people say it (default, main, its position) is the one shown", () => {
  for (const panelId of ["default", "main", "top"]) {
    const out = changePanel({}, "orion", { panelId, removeApplet: "clock" });
    assert.equal(out.error, undefined, panelId);
  }
  // With one panel shown, any name means that panel.
  assert.equal(changePanel({}, "orion", { panelId: "sidebar-7", autoHide: true }).error, undefined);
});
