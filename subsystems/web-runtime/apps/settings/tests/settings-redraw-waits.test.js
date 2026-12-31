// The page is drawn again when the stored values change. That never happens over a change that is not stored yet: the save reads
// the controls, and on a page that was just emptied it stored the defaults (the panel went back to "Follow Theme").
import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Dock page, as far as it matters here: drawing empties it and reads for a moment, saving reads its two controls. */
function dockPage() {
  const heard = {}, stored = { presetMode: "", position: "top" }, order = [];
  const page = { controls: null };
  class Dock {
    static id = "dock";
    async render() {
      order.push("draw");
      page.controls = null;
      await tick(20);
      page.controls = { ...stored };
    }
    async save() {
      const now = { presetMode: page.controls ? page.controls.presetMode : "", position: page.controls ? page.controls.position : "top" };
      await tick(5);
      Object.assign(stored, now);
      order.push(`store ${now.presetMode} ${now.position}`);
      heard.SETTINGS_CHANGED({ name: "panel", settings: { ...stored } }); // arrives before the answer to the save
      await tick(5);
      return { success: true };
    }
  }
  const content = {}, root = { querySelector: () => content };
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, {
    activeTab: "dock", panelsMetadata: [{ id: "dock" }], activePanelInstance: new Dock(), config: {}, element: root, _settingsRevisions: new Map(),
    log: { warn() {}, info() {}, error() {} }, t: (key) => key, showStatus() {}, drawSidebar() {}, refreshAvailability: async () => {},
    appClient: { socket: { on: (name, handler) => { heard[name] = handler; } } },
  });
  shell.changeSaver.delayMs = 10;
  shell.bindSettingsRealtimeEvents(root);
  page.controls = { ...stored };
  return { shell, page, stored, order, heard, choose(name, value) { page.controls[name] = value; shell.changed(); } };
}

test("a second change made while the first is saved is stored too, and then the page is drawn once", async () => {
  const { choose, stored, order, page } = dockPage();
  choose("presetMode", "custom");
  await tick(12); // the first save is under way
  choose("position", "bottom");
  await tick(80);
  assert.deepEqual(stored, { presetMode: "custom", position: "bottom" });
  assert.deepEqual(order, ["store custom top", "store custom bottom", "draw"]);
  assert.deepEqual(page.controls, stored);
});

test("a change from elsewhere, also of the language, waits for the person's change and is then shown", async () => {
  for (const name of ["panel", "locale"]) {
    const { choose, stored, heard, order } = dockPage();
    choose("presetMode", "custom");
    heard.SETTINGS_CHANGED({ name, settings: {} });
    await tick(80);
    assert.equal(stored.presetMode, "custom", name);
    assert.equal(order[0], "store custom top", name);
    assert.ok(order.includes("draw"), name);
  }
});

test("with nothing to save the page is drawn at once, and a page that was left is not drawn", async () => {
  const { shell, choose, heard, order } = dockPage();
  heard.SETTINGS_CHANGED({ name: "panel", settings: { presetMode: "", position: "top" }, revision: "r1" });
  assert.deepEqual(order, ["draw"]);
  await tick(30);
  choose("position", "bottom");
  heard.SETTINGS_CHANGED({ name: "panel", settings: {} });
  shell.activeTab = "appearance";
  await tick(60);
  assert.deepEqual(order, ["draw", "store  bottom"]);
});
