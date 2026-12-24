// "Change display scale to 125 percent" (a test VM, 2026-12-18): the Assistant had to rewrite every display field,
// guessed some, and the reviewer rightly blocked it twice. display.scale is now one setting like the others.
import { test } from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { monitorsFromDisplays } from "../src/server/desktop/DisplayLayouts.js";
import { checkSettingValue, loadSettingsSchema, settingSpec } from "../src/server/helpers/os-config/SettingsSchema.js";

const screen = (scale = 1, extra = {}) => ({ name: "Virtual-1", enabled: true, currentMode: "1920x1080", currentRefresh: 74.998, position: "0,0", transform: "normal", scale, ...extra });

function service(stored, live) {
  const self = Object.create(OSConfigurationService.prototype);
  const saved = [];
  Object.assign(self, {
    log: { info() {}, warn() {}, error() {} },
    identity: { requireCurrentUser: () => ({ uid: 1000, username: "ann" }) },
    getDisplays: async () => live.screens,
    getSettings: async () => structuredClone(stored.value),
    updateSettingsStrict: async (_name, update) => {
      const next = await update(structuredClone(stored.value));
      if (next) { stored.value = next; saved.push(next); live.screens = live.screens.map((d) => ({ ...d, scale: next.monitors.find((m) => m.name === d.name)?.scale ?? d.scale })); }
      return stored.value;
    },
  });
  return { self, saved };
}

test("the words people use are the values", async () => {
  const spec = settingSpec(await loadSettingsSchema(), "display", "scale");
  for (const said of ["125%", "125 percent", "1.25", 1.25]) assert.deepEqual(checkSettingValue(spec, said), { value: 1.25 }, String(said));
  assert.match(checkSettingValue(spec, "130%").error, /expects one of/u);
});

test("only the scale changes, on the screen, and the answer says so", async () => {
  const stored = { value: { resolution: "1280x720", scale: "100%", worldClocks: ["UTC"], monitors: [{ name: "Virtual-1", enabled: true, mode: "1920x1080", position: "0,0", transform: "normal", scale: 1 }] } };
  const live = { screens: [screen(1)] };
  const { self } = service(stored, live);
  const r = await self.setSetting("display", "scale", "125%");
  assert.deepEqual([r.ok, r.verified, r.changed, r.previous, r.observed.value], [true, true, true, 1, 1.25]);
  assert.deepEqual(stored.value.monitors[0], { name: "Virtual-1", enabled: true, mode: "1920x1080", position: "0,0", transform: "normal", scale: 1.25 });
  assert.deepEqual([stored.value.resolution, stored.value.worldClocks], ["1280x720", ["UTC"]], "nothing else is touched");
});

test("no screens saved yet: they are taken from the screen as it is, never a default resolution", async () => {
  const stored = { value: {} };
  const { self } = service(stored, { screens: [screen(1), screen(1, { name: "HDMI-1", enabled: false, currentMode: undefined })] });
  assert.equal((await self.setSetting("display", "scale", 1.5)).ok, true);
  assert.deepEqual(stored.value.monitors.map((m) => [m.name, m.mode, m.scale]), [["Virtual-1", "1920x1080@74.998", 1.5], ["HDMI-1", undefined, 1]]);
  assert.deepEqual(monitorsFromDisplays([]), []);
});

test("a change the screen does not show is not reported as done", async () => {
  const stored = { value: { monitors: [{ name: "Virtual-1", enabled: true, mode: "1920x1080", scale: 1 }] } };
  const { self } = service(stored, { screens: [screen(1)] });
  self.getDisplays = async () => [screen(1)];
  const r = await self.setSetting("display", "scale", 2);
  assert.equal(r.ok, false);
  assert.match(r.error, /screen does not show/u);
});
