// The picture of each monitor: what it can do is asked, not guessed, and a change reaches the monitor it names only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MonitorPicture, namesTenBit, nightLightOutputs } from "../src/server/helpers/monitor-picture.js";
import { withOutputSections } from "../src/server/helpers/os-config/Display.js";
import { currentMonitors } from "../../settings/src/client/components/panels/DisplayPanel.js";

const laptop = { name: "eDP-1", description: "Lap 1 (eDP-1)", enabled: true, currentMode: "1920x1080", currentRefresh: 60, position: "0,0", scale: 1 };
const wide = { name: "HDMI-A-1", description: "Acme Wide 42 (HDMI-A-1)", enabled: true, currentMode: "3440x1440", currentRefresh: 100, position: "1920,0", scale: 1 };

/** An EDID of a digital monitor: version 1.x, a depth, and an HDMI block or none. */
function edid({ minor = 4, depth = 0, deepColour = null } = {}) {
  const data = Buffer.alloc(deepColour === null ? 128 : 256);
  [data[18], data[19], data[20]] = [1, minor, 0x80 | depth << 4];
  if (deepColour !== null) {
    data.set([0x02, 0x03, 0x0e], 128);
    data.set([0x42, 0x10, 0x1f, 0x66, 0x03, 0x0c, 0x00, 0x10, 0x00, deepColour ? 0x10 : 0x00], 132);
  }
  return data;
}

test("10-bit colour is offered only for a monitor that says it shows it", () => {
  assert.equal(namesTenBit(edid({ depth: 3 })), true);
  assert.equal(namesTenBit(edid({ depth: 2 })), false, "8 bits");
  assert.equal(namesTenBit(edid({ minor: 3, depth: 3 })), false, "before 1.4 these bits mean something else");
  assert.equal(namesTenBit(edid({ minor: 3, deepColour: true })), true);
  assert.equal(namesTenBit(edid({ minor: 3, deepColour: false })), false);
  for (const bad of [null, Buffer.alloc(0), Buffer.alloc(128), edid({ minor: 3, deepColour: true }).subarray(0, 140)]) assert.equal(namesTenBit(bad), false);
  const endless = edid({ deepColour: false }); endless.fill(0, 132); endless[130] = 255;
  assert.equal(namesTenBit(endless), false);
});

test("night light: all monitors, now and later, unless one is left out", () => {
  assert.equal(nightLightOutputs([laptop, wide], undefined), null);
  assert.deepEqual(nightLightOutputs([laptop, wide], ["Acme Wide 42"]), ["eDP-1"]);
  assert.deepEqual(nightLightOutputs([wide], ["Acme Wide 42"]), []);
  assert.equal(nightLightOutputs([laptop], ["Acme Wide 42"]), null, "the one left out is not here");
});

async function bench(t, { compositor, brightness = 40, displays = [laptop, wide] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "picture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "drm/card1-HDMI-A-1"), { recursive: true });
  await writeFile(path.join(dir, "drm/card1-HDMI-A-1/edid"), edid({ depth: 3 }));
  const can = (on = false) => ({ supported: true, on });
  const state = { "eDP-1": { vrr: { supported: false, on: false }, tenBit: can() }, "HDMI-A-1": { vrr: can(), tenBit: can() } };
  const store = { display: { mainMonitor: "HDMI-A-1", monitors: [{ name: "DP-9", enabled: false }] }, quicksettings: { nightLight: true } };
  const calls = [], asked = [];
  const service = { store, log: { warn() {}, info() {} }, getDisplays: async () => displays, getSettings: async (name) => structuredClone(store[name]),
    saveSettings: async (name, value) => {
      store[name] = value;
      for (const m of value.monitors) for (const key of ["vrr", "tenBit"]) if (state[m.name]) state[m.name][key].on = m[key] === true;
    },
    updateSettingsStrict: async (name, change) => { store[name] = change(structuredClone(store[name])); },
    appServer: { getService: async (name) => name === "Root1ClientService"
      ? { run: async ([verb, json]) => { const q = JSON.parse(json); asked.push([verb, q]); if (brightness === null) return { ok: true, supported: false }; brightness = q.percent ?? brightness; return { ok: true, supported: true, percent: brightness }; } }
      : { call: async () => { if (compositor === "gone") throw new Error("no socket"); return { outputs: state }; } } } };
  const picture = new MonitorPicture(service, { drm: path.join(dir, "drm"), runtimeDir: dir, run: async (_cmd, [, verb]) => { calls.push(verb); } });
  return { picture, store, calls, asked, args: () => readFile(path.join(dir, "appmage-night-light.env"), "utf8") };
}

test("each monitor says what it can, and the laptop's own screen is not asked over a cable", async (t) => {
  const { picture, asked } = await bench(t);
  const [own, external] = await picture.get();
  assert.deepEqual(own, { monitor: "eDP-1", ownScreen: true, vrr: { supported: false, on: false }, tenBit: { supported: false, on: false }, nightLight: true, brightness: { supported: false } });
  assert.deepEqual(external, { monitor: "HDMI-A-1", ownScreen: false, vrr: { supported: true, on: false }, tenBit: { supported: true, on: false }, nightLight: true, brightness: { supported: true, percent: 40 } });
  assert.deepEqual(asked, [["monitor-brightness", { output: "HDMI-A-1" }]]);
});

test("without an answer from the compositor nothing is offered", async (t) => {
  const { picture } = await bench(t, { compositor: "gone" });
  assert.deepEqual((await picture.get()).map((p) => [p.vrr.supported, p.tenBit.supported]), [[false, false], [false, false]]);
});

test("a change reaches one monitor and is read back; the rest of the arrangement stays", async (t) => {
  const { picture, store } = await bench(t);
  assert.equal((await picture.set({ monitor: "HDMI-A-1", vrr: true, tenBit: true })).ok, true);
  assert.deepEqual(store.display.monitors.map((m) => [m.name, m.mode, m.vrr, m.tenBit]),
    [["eDP-1", "1920x1080@60", undefined, undefined], ["HDMI-A-1", "3440x1440@100", true, true], ["DP-9", undefined, undefined, undefined]]);
  assert.equal(store.display.mainMonitor, "HDMI-A-1");
  assert.equal((await picture.set({ monitor: "HDMI-A-1", brightness: 75 })).brightness.percent, 75);
  assert.equal(store.display.monitors[1].vrr, true);
});

test("what a monitor cannot do is refused in words", async (t) => {
  const { picture, store } = await bench(t, { brightness: null });
  const before = structuredClone(store);
  for (const [change, words] of [[{ monitor: "eDP-1", vrr: true }, /variable refresh/u], [{ monitor: "eDP-1", tenBit: true }, /10 bits/u],
    [{ monitor: "eDP-1", brightness: 5 }, /own screen/u], [{ monitor: "HDMI-A-1", brightness: 5 }, /own buttons/u], [{ monitor: "DP-1", vrr: true }, /displays: eDP-1, HDMI-A-1/u]]) {
    const answer = await picture.set(change);
    assert.equal(answer.ok, false);
    assert.match(answer.error, words);
  }
  assert.deepEqual(store, before);
});

test("night light runs on the chosen monitors, and starts again only when they change", async (t) => {
  const { picture, store, calls, args } = await bench(t);
  await picture.applyNightLight();
  assert.equal(await args(), "OUTPUTS=\n");
  await picture.applyNightLight();
  assert.deepEqual(calls, ["enable", "restart", "enable", "start"], "on again after the next login");
  assert.equal((await picture.set({ monitor: "HDMI-A-1", nightLight: false })).nightLight, false);
  assert.equal(await args(), "OUTPUTS=-o eDP-1\n");
  await picture.set({ monitor: "eDP-1", nightLight: false });
  assert.deepEqual(calls.slice(4), ["enable", "restart", "disable"], "left out everywhere: off");
  for (const monitor of ["eDP-1", "HDMI-A-1"]) await picture.set({ monitor, nightLight: true });
  assert.deepEqual(store.quicksettings, { nightLight: true }, "the default leaves nothing behind");
  store.quicksettings.nightLight = false;
  await picture.applyNightLight();
  assert.equal(calls.at(-1), "disable");
});

test("the picture settings are written for their monitor and kept by the Settings page", () => {
  const ini = withOutputSections("[core]\nx = 1\n", [{ name: "eDP-1", mode: "1920x1080@60" }, { name: "HDMI-A-1", mode: "3440x1440@100", vrr: true, tenBit: true }]);
  const [, first, second] = ini.split("[output:");
  assert.doesNotMatch(first, /vrr|depth/u);
  assert.match(second, /\nvrr = true\ndepth = 10\n/u);
  assert.doesNotMatch(withOutputSections(ini, [{ name: "HDMI-A-1", mode: "3440x1440@100", vrr: "yes" }]), /vrr|depth/u);
  const page = currentMonitors([laptop, wide], [{ name: "HDMI-A-1", vrr: true, tenBit: true }]);
  assert.deepEqual(page.map((m) => [m.vrr, m.tenBit]), [[undefined, undefined], [true, true]]);
});
