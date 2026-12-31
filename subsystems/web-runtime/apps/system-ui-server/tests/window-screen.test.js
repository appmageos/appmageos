// In a virtual machine the screen is a window. Its size is never written down, so tomorrow's window doesn't get
// yesterday's size; only a size the person chose stays.
import test from "node:test";
import assert from "node:assert/strict";
import { currentMonitors, followsWindow } from "../src/client/core/DisplayArrangement.js";
import { applicable, layoutFor, matchesLive, monitorsFromDisplays, withLayout } from "../src/server/desktop/DisplayLayouts.js";
import { changeMonitor, showsWhatWasAsked } from "../src/server/desktop/MonitorArrangement.js";
import Display, { withOutputSections, withoutPastWindowSizes } from "../src/server/helpers/os-config/Display.js";

const screen = (currentMode, extra = {}) => ({ name: "Virtual-1", description: "Red Hat, Inc. QEMU Monitor", enabled: true, currentMode, currentRefresh: 59.99, preferredMode: "1600x900",
  modes: [{ mode: "1600x900", refresh: 60 }, { mode: "1280x720", refresh: 60 }], position: "0,0", transform: "normal", scale: 1, ...extra });
const REAL = { ...screen("1600x900"), name: "DP-1", description: "Desk monitor" };

test("the arrangement remembered yesterday doesn't bring back yesterday's window", () => {
  const yesterday = screen("1600x900"), today = screen("1920x1080");
  const layouts = withLayout(null, [yesterday], { monitors: monitorsFromDisplays([yesterday]) }, 1);
  const layout = layoutFor([today], layouts, monitorsFromDisplays([today]));
  assert.equal(layout.remembered, true);
  assert.equal(matchesLive(layout.monitors, [today]), true, "nothing is applied");
  // A real monitor does come back as it was.
  const real = layoutFor([{ ...REAL, currentMode: "1280x720" }], withLayout(null, [REAL], { monitors: monitorsFromDisplays([REAL]) }, 1), []);
  assert.equal(matchesLive(real.monitors, [{ ...REAL, currentMode: "1280x720" }]), false);
});

test("changing only the scale leaves the size to the window, on the screen and in the file", async () => {
  const live = screen("1234x740");
  const [monitor] = applicable([{ ...currentMonitors([live])[0], scale: 1.25 }], [live]);
  assert.equal(monitor.mode, "1234x740@59.99", "its size is known, for its place beside others");
  const commands = [];
  const display = new Display({ identity: { requireCurrentUser: () => ({ username: "person", uid: 1000 }) }, log: { info() {}, error() {} } });
  display.exec = async (file, args) => { commands.push([file, ...args].join(" ")); };
  await display.applyNow([monitor]);
  assert.match(commands[0], /--output Virtual-1 --on --pos 0,0 --scale 1\.25/u);
  assert.doesNotMatch(commands[0], /--mode/u, "wlr-randr doesn't know a window's size");
  const ini = withOutputSections("[core]\n", [monitor]);
  assert.match(ini, /\[output:Virtual-1\]\nposition = 0,0\n/u);
  assert.doesNotMatch(ini, /mode/u);
});

test("a size the person chose stays, and can be given back to the window", () => {
  const live = screen("1920x1080");
  const now = (saved = []) => ({ displays: [live], monitors: currentMonitors([live], saved) });
  const chosen = changeMonitor(now(), { monitor: "Virtual-1", resolution: "720p" }).monitors;
  assert.deepEqual([chosen[0].ownSize, chosen[0].mode, followsWindow(chosen[0])], [true, "1280x720@60", false]);
  assert.match(withOutputSections("", applicable(chosen, [live])), /mode = 1280x720@60/u);
  const later = currentMonitors([screen("1280x720")], chosen);
  assert.equal(later[0].ownSize, true, "kept when something else changes");
  const back = changeMonitor(now(chosen), { monitor: "Virtual-1", resolution: "window" });
  assert.equal(followsWindow(back.monitors[0]), true);
  // Only a virtual machine's screen has this.
  assert.equal(currentMonitors([REAL], [{ name: "DP-1", ownSize: true }])[0].ownSize, undefined);
  assert.ok(changeMonitor({ displays: [REAL], monitors: currentMonitors([REAL]) }, { monitor: "DP-1", resolution: "window" }).code);
});

test("a size that an earlier version wrote for a virtual machine's screen doesn't hold the desktop after an upgrade", () => {
  const ini = (mode) => `[core]\nplugins = x\n\n[output:Virtual-1]\n${mode}position = 0,0\nscale = 1.250000\n\n[output:HDMI-A-1]\nmode = 1920x1080@60\n`;
  // As 0.3.1 wrote them, chosen or not: with decimals, a round rate, no rate.
  for (const mode of ["1280x800@74.994003", "1920x1080@60", "1600x900"]) {
    assert.equal(withoutPastWindowSizes(ini(`mode = ${mode}\n`), [{ name: "Virtual-1", mode }]), ini(""), mode);
    assert.equal(withoutPastWindowSizes(ini(`mode = ${mode}\n`), undefined), ini(""), `${mode}, nothing saved`);
    assert.equal(withoutPastWindowSizes(ini(`mode = ${mode}\n`), [{ name: "Virtual-1", mode, ownSize: true }]), ini(`mode = ${mode}\n`), `${mode}, chosen`);
  }
  for (const mode of ["off", "mirror HDMI-A-1", "auto"]) assert.equal(withoutPastWindowSizes(ini(`mode = ${mode}\n`), []), ini(`mode = ${mode}\n`));
});

test("giving the size back to the window is not reported as failed", () => {
  const asked = [{ name: "Virtual-1", on: true, resolution: "1440x900", refresh: 60, scale: 1 }];
  const shown = [{ name: "Virtual-1", on: true, resolution: "1600x950", refresh: 75, scale: 1 }];
  assert.equal(showsWhatWasAsked(asked, shown, ["Virtual-1"]), true);
  assert.equal(showsWhatWasAsked(asked, shown), false, "a chosen size that isn't shown");
  assert.equal(showsWhatWasAsked(asked, [{ ...shown[0], scale: 2 }], ["Virtual-1"]), false);
});
