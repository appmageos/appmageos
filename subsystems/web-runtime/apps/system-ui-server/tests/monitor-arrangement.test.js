import test from "node:test";
import assert from "node:assert/strict";
import { currentMonitors, displayMode } from "../src/client/core/DisplayArrangement.js";
import { changeMonitor, describeMonitors, findMonitor } from "../src/server/desktop/MonitorArrangement.js";
import { MONITORS_CLI } from "../src/server/ai/commands/cli/monitors.js";
import { RECORD_CLI } from "../src/server/ai/commands/cli/record.js";

const modes = (...list) => list.map((text) => ({ mode: text.split("@")[0], refresh: Number(text.split("@")[1]) }));
const LAPTOP = { name: "eDP-1", description: "BOE 0x0A1B", enabled: true, currentMode: "1366x768", currentRefresh: 60, position: "0,0", scale: 1, transform: "normal", modes: modes("1366x768@60") };
const DELL = { name: "HDMI-A-1", description: "Dell U2720Q", enabled: true, currentMode: "1920x1080", currentRefresh: 60, preferredMode: "3840x2160", position: "1366,0", scale: 1, transform: "normal", modes: modes("3840x2160@60", "3840x2160@30", "2560x1440@144", "2560x1440@60", "1920x1080@60") };
const WIDE = { name: "DP-1", description: "LG Ultrawide", enabled: true, currentMode: "3440x1440", currentRefresh: 100, position: "3286,0", scale: 1, transform: "normal", modes: modes("3440x1440@100", "2560x1440@100") };
const now = (displays, saved = [], mainMonitor) => ({ displays, monitors: currentMonitors(displays, saved), mainMonitor });
const place = (result) => Object.fromEntries(result.monitors.map((m) => [m.name, m.enabled === false ? "off" : m.mirror ? `=${m.mirror}` : m.position]));

test("a monitor is found by what a person calls it", () => {
  const { displays, monitors } = now([LAPTOP, DELL, WIDE]);
  const all = describeMonitors(displays, monitors);
  const names = { main: "eDP-1", laptop: "eDP-1", "the Dell": "HDMI-A-1", "DP-1": "DP-1", "the left one": "eDP-1", "right screen": "DP-1" };
  for (const [said, name] of Object.entries(names)) assert.deepEqual(findMonitor(all, said), { name }, said);
  assert.match(findMonitor(all, "second").error, /HDMI-A-1 \(Dell U2720Q\), DP-1/u, "two others: asked, not guessed");
  assert.match(findMonitor(all, "Samsung").error, /There are/u);
});

test("placed beside another one, and what stands there makes room", () => {
  assert.deepEqual(place(changeMonitor(now([LAPTOP, DELL]), { monitor: "second", side: "left" })), { "HDMI-A-1": "0,0", "eDP-1": "1920,0" });
  assert.deepEqual(place(changeMonitor(now([LAPTOP, DELL]), { monitor: "second", side: "above", of: "laptop" })), { "eDP-1": "0,1080", "HDMI-A-1": "0,0" });
  assert.deepEqual(place(changeMonitor(now([LAPTOP, DELL, WIDE]), { monitor: "LG", side: "right", of: "laptop" })), { "eDP-1": "0,0", "DP-1": "1366,0", "HDMI-A-1": "4806,0" });
});

test("resolution, rate, scale, rotation and main", () => {
  const change = (more, displays = [LAPTOP, DELL]) => changeMonitor(now(displays), { monitor: displays.at(-1).name, ...more });
  const mode = (result) => result.monitors.at(-1).mode;
  assert.equal(mode(change({ resolution: "4k" })), "3840x2160@60");
  assert.equal(mode(change({ resolution: "1440p", refresh: 144 })), "2560x1440@144");
  assert.equal(mode(change({ resolution: "highest" })), "3840x2160@60");
  assert.equal(mode(change({ resolution: "1440p" }, [LAPTOP, DELL, WIDE])), "3440x1440@100", "an ultrawide keeps its width");
  const refused = change({ resolution: "8k" });
  assert.equal(refused.code, "MODE_NOT_OFFERED");
  assert.match(refused.error, /2560x1440@144/u);
  const turned = change({ rotation: 90, scale: 1.5, main: true });
  assert.deepEqual([turned.monitors[1].transform, turned.monitors[1].scale, turned.mainMonitor], ["90", 1.5, "HDMI-A-1"]);
});

test("off, on again and mirrored; never without a desktop", () => {
  const off = changeMonitor(now([LAPTOP, DELL]), { monitor: "external", on: false });
  assert.deepEqual(place(off), { "eDP-1": "0,0", "HDMI-A-1": "off" });
  assert.equal(changeMonitor(now([LAPTOP, { ...DELL, enabled: false }]), { monitor: "laptop", on: false }).code, "LAST_DISPLAY");
  assert.deepEqual(place(changeMonitor(now([LAPTOP, { ...DELL, enabled: false }], off.monitors), { monitor: "external", on: true })), { "eDP-1": "0,0", "HDMI-A-1": "1366,0" });
  const mirrored = changeMonitor(now([LAPTOP, DELL]), { monitor: "external", mirror: "laptop" });
  assert.equal(displayMode(mirrored.monitors, "eDP-1"), "mirror");
  assert.equal(changeMonitor(now([LAPTOP, DELL], mirrored.monitors), { monitor: "laptop", mirror: "external" }).code, "DISPLAY_OFF");
});

test("the commands name the monitor for the calls that need its connector", async () => {
  const ctx = { readRpc: async () => { const n = now([LAPTOP, DELL]); return { monitors: describeMonitors(n.displays, n.monitors) }; } };
  const { panels, picture, set } = MONITORS_CLI.commands;
  assert.deepEqual(await panels.to({ monitor: "second", panels: "none" }, ctx), { rpc: "OSConfigurationRpc.setMonitorPanels", params: { monitor: "HDMI-A-1", panels: "none" } });
  assert.deepEqual(await picture.to({ monitor: "the Dell", vrr: "on", nightLight: "off" }, ctx), { rpc: "OSConfigurationRpc.setMonitorPicture", params: { monitor: "HDMI-A-1", nightLight: false, vrr: true } });
  assert.deepEqual(set.to({ monitor: "second", power: "off", main: false }), { rpc: "OSConfigurationRpc.setMonitor", params: { monitor: "second", on: false } });
  assert.deepEqual(await RECORD_CLI.commands.start.to({ monitor: "second", mic: true }, ctx), { rpc: "SystemRpc.startScreencast", params: { output: "HDMI-A-1", audio: ["mic"] } });
  assert.equal((await RECORD_CLI.commands.start.to({ monitor: "attic" }, ctx)).result.code, "DISPLAY_NOT_FOUND");
});
