// Monitors that come and go: the arrangement of each set comes back, one unplugged monitor no longer makes a
// save fail, a mirrored monitor survives the next change, a laptop never stays dark, monitors that sleep keep
// their arrangement, and windows are brought back when a screen gets smaller. The sizes are a laptop's 1920x1080
// beside a 1366x768 monitor.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Display from "../src/server/helpers/os-config/Display.js";
import { applicable, layoutFor, withoutOverlap, matchesLive, setKey, withLayout } from "../src/server/desktop/DisplayLayouts.js";
import { rescueWindows, visiblePlace } from "../src/server/desktop/WindowRescue.js";
import { parseWlrRandrOutput } from "../src/server/services/OSConfigurationService.js";

const eDP = (extra = {}) => ({ name: "eDP-1", description: "Laptop panel", enabled: true, currentMode: "1920x1080", currentRefresh: 60, preferredMode: "1920x1080", position: "0,0", transform: "normal", scale: 1, ...extra });
const HDMI = (extra = {}) => ({ name: "HDMI-A-1", description: "Desk monitor", enabled: true, currentMode: "1366x768", currentRefresh: 60, preferredMode: "1366x768", position: "1920,0", transform: "normal", scale: 1, ...extra });
const saved = (d, extra = {}) => ({ name: d.name, enabled: d.enabled, mode: `${d.currentMode}@${d.currentRefresh}`, position: d.position, transform: d.transform, scale: d.scale, ...extra });

/** The Display helper against a pretend compositor whose screens follow the commands it is given. */
async function machine(live, card = () => true) {
  const home = await mkdtemp(path.join(os.tmpdir(), "display-sets-"));
  const user = { username: "person", uid: 1000 };
  await mkdir(path.join(home, ".config", "desktop-config"), { recursive: true });
  const ini = path.join(home, ".config", "wayfire.ini");
  await writeFile(ini, "[core]\nplugins = x\n");
  const state = { live, settings: {}, commands: [], asked: 0 };
  const service = {
    identity: { requireCurrentUser: () => user }, log: { info() {}, warn() {}, error() {}, debug() {} },
    getCurrentUserPath: (_u, ...parts) => path.join(home, ...parts),
    getCurrentUserConfigDir: () => path.join(home, ".config", "desktop-config"),
    getDisplays: async () => state.live, getSettings: async () => state.settings,
    appServer: { getService: async () => ({ call: async (method, { outputs }) => { assert.equal(method, "appmage/test-arrangement"); state.asked += 1; return { ok: card(outputs.filter((o) => o.enabled)) }; } }) },
    saveSettings: async (_name, settings) => { await display.beforeSettingsSaved(settings, { user }); state.settings = settings; await display.onSettingsChanged(settings, { user }); },
  };
  const display = new Display(service);
  display.exec = async (file, args) => {
    const command = [file, ...args].join(" ");
    state.commands.push(command);
    for (const [, name, rest] of command.matchAll(/--output (\S+) (.*?)(?= --output|$)/gu)) {
      const d = state.live.find((o) => o.name === name);
      if (!d) throw new Error(`unknown output ${name}`);
      // As wlr-randr does it: a mode alone leaves a monitor that is off as it is.
      if (/--(?:on|off)\b/u.test(rest)) d.enabled = rest.includes("--on");
      const [, mode, pos, scale] = /--mode (\d+x\d+)\S* --pos (\S+) --scale (\S+)/u.exec(rest) || [];
      if (mode) Object.assign(d, { currentMode: mode, position: pos, scale: Number(scale) });
    }
    return {};
  };
  /** The compositor refuses the next command. */
  const failNext = () => {
    const [exec, run] = [display.exec, { failed: false }];
    display.exec = async () => { display.exec = exec; run.failed = true; throw new Error("refused"); };
    return run;
  };
  return { state, display, lid: (closed) => display.lidChanged(closed, user), failNext, save: (settings) => service.saveSettings("display", settings), changed: () => display.displaysChanged(user), ini: () => readFile(ini, "utf8"), writeIni: (text) => writeFile(ini, text), cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("a save naming a monitor that is not connected still applies to the connected ones", async () => {
  const m = await machine([eDP()]);
  try {
    await m.save({ monitors: [saved(eDP(), { scale: 1.25 }), saved(HDMI())] });
    assert.equal(m.state.commands.length, 1);
    assert.doesNotMatch(m.state.commands[0], /HDMI-A-1/u);
    assert.match(m.state.commands[0], /--output eDP-1 .*--scale 1\.25/u);
  } finally { await m.cleanup(); }
});

test("each set of monitors comes back as it was left", async () => {
  const m = await machine([eDP(), HDMI()]);
  try {
    await m.changed(); // signed in at the desk
    await m.save({ mainMonitor: "HDMI-A-1", monitors: [saved(eDP(), { position: "0,768" }), saved(HDMI(), { position: "0,0" })] });
    const atDesk = m.state.live;
    m.state.live = [eDP({ position: "0,0" })];
    assert.deepEqual(await m.changed(), { changed: true, remembered: false }, "unplugged");
    assert.deepEqual(m.state.settings.monitors.map((x) => x.name), ["eDP-1"]);
    // Plugged in again: the compositor puts it on the right.
    m.state.live = [eDP(), HDMI()];
    assert.deepEqual(await m.changed(), { changed: true, remembered: true });
    assert.deepEqual(m.state.live.map((d) => d.position), atDesk.map((d) => d.position));
    assert.equal(m.state.settings.mainMonitor, "HDMI-A-1");
    const runs = m.state.commands.length;
    assert.deepEqual(await m.changed(), { changed: false }, "the size event our own change causes");
    assert.equal(m.state.commands.length, runs, "no loop");
    // Another monitor on the same port is another set.
    m.state.live = [eDP(), HDMI({ description: "Projector" })];
    assert.equal((await m.changed()).remembered, false);
  } finally { await m.cleanup(); }
});

test("a laptop whose own screen was off lights up when the other monitor is unplugged", async () => {
  const m = await machine([eDP(), HDMI()]);
  try {
    await m.changed();
    await m.save({ monitors: [saved(eDP(), { enabled: false }), saved(HDMI(), { position: "0,0" })] });
    assert.equal(m.state.live[0].enabled, false);
    m.state.live = [eDP({ enabled: false, currentMode: undefined }), { name: "HEADLESS-1", enabled: true }];
    await m.changed();
    assert.equal(m.state.live[0].enabled, true);
    assert.doesNotMatch(await m.ini(), /\[output:eDP-1\]\nmode = off/u);
  } finally { await m.cleanup(); }
});

test("monitors that fall asleep and wake up keep their arrangement", async () => {
  const awake = () => [eDP({ scale: 1.25 }), HDMI({ position: "1536,0" })];
  // What wlr-randr says of a monitor that is asleep: no current mode, position or scale.
  const asleep = () => parseWlrRandrOutput(['eDP-1 "Laptop panel"', "  Enabled: no", "  Modes:", "    1920x1080 px, 60.000000 Hz (preferred)",
    'HDMI-A-1 "Desk monitor"', "  Enabled: no", "  Modes:", "    1366x768 px, 60.000000 Hz (preferred)"].join("\n"));
  const m = await machine(awake());
  try {
    await m.changed(); // signed in
    const before = await m.ini();
    for (const live of [asleep(), asleep(), awake(), asleep(), awake()]) {
      m.state.live = live;
      assert.deepEqual(await m.changed(), { changed: false });
    }
    assert.deepEqual(m.state.commands, [], "no monitor is switched on or off");
    assert.deepEqual(m.state.settings, {}, "nothing is saved");
    assert.equal(await m.ini(), before);
  } finally { await m.cleanup(); }
});

test("the session server started again while the monitors sleep touches nothing until they are lit", async () => {
  const m = await machine([eDP({ enabled: false, currentMode: undefined })]);
  try {
    m.state.settings = { monitors: [saved(eDP(), { scale: 1.25 })] };
    for (let time = 0; time < 2; time++) assert.deepEqual(await m.changed(), { changed: false });
    assert.deepEqual(m.state.commands, [], "the compositor would take it for switched off, and no key would wake it");
    m.state.live = [eDP({ scale: 1.25 })];
    assert.equal((await m.changed()).changed, true, "awake, the first look is taken");
    assert.equal(m.state.live[0].enabled, true);
  } finally { await m.cleanup(); }
});

test("a monitor that drops out while it wakes comes back to its place, though nothing was ever saved", async () => {
  const m = await machine([eDP({ position: "1366,0" }), HDMI({ position: "0,48" })]);
  try {
    await m.changed(); // signed in; the arrangement is only in wayfire.ini
    m.state.live = [eDP({ position: "0,0" })]; // the compositor moves the one that is left
    await m.changed();
    m.state.live = [eDP({ position: "0,0" }), HDMI({ position: "0,48" })];
    assert.equal((await m.changed()).remembered, true);
    assert.deepEqual(m.state.live.map((d) => d.position), ["1366,0", "0,48"]);
  } finally { await m.cleanup(); }
});

test("monitors on top of each other are put side by side", async () => {
  const m = await machine([eDP({ scale: 1.25 }), HDMI({ position: "0,48" })]);
  try {
    await m.changed();
    assert.deepEqual(m.state.live.map((d) => d.position), ["0,0", "1536,0"]);
  } finally { await m.cleanup(); }
  const both = [eDP(), HDMI({ position: "0,48" })];
  const kept = withLayout(null, both, { monitors: both.map((d) => saved(d)), mainMonitor: "HDMI-A-1" }, 1);
  assert.deepEqual(layoutFor(both, kept, []).monitors.map((x) => x.position), ["0,0", "1920,0"], "a remembered one too");
  const mirror = [saved(eDP()), saved(HDMI(), { mirror: "eDP-1", position: "0,0" })];
  assert.equal(withoutOverlap(mirror), mirror, "a mirrored monitor shares the place on purpose");
  const touching = [saved(eDP()), saved(HDMI(), { position: "1920,0" })];
  assert.equal(withoutOverlap(touching), touching);
  const placedByTheCompositor = [saved(HDMI(), { mode: "2560x1440@60", scale: 1.5, position: "0,0" }), saved(eDP(), { position: "1706,0" })];
  assert.equal(withoutOverlap(placedByTheCompositor), placedByTheCompositor, "2560 at 150 % is 1706 wide for the compositor, not 1707");
  const turned = [saved(eDP(), { transform: "90" }), saved(HDMI(), { position: "1080,0" })];
  assert.equal(withoutOverlap(turned), turned, "a turned monitor takes its height as width");
});

test("a mirror written into wayfire.ini by hand is left alone at sign-in", async () => {
  const m = await machine([eDP(), HDMI({ position: "0,0" })]);
  try {
    const text = "[output:HDMI-A-1]\nmode = mirror eDP-1\n";
    await m.writeIni(text);
    await m.changed();
    assert.deepEqual(m.state.commands, []);
    assert.equal(await m.ini(), text);
  } finally { await m.cleanup(); }
});

test("a save that switches every monitor off does not leave the computer dark", async () => {
  const off = (d) => saved(d, { enabled: false });
  for (const [live, monitors] of [
    [[eDP(), HDMI()], [off(eDP()), off(HDMI())]],
    [[eDP(), HDMI({ enabled: false })], [off(eDP())]], // names only the one that was on
  ]) {
    const m = await machine(live);
    try {
      await m.changed();
      await m.save({ monitors });
      assert.ok(m.state.live.every((d) => !d.enabled));
      await m.changed();
      assert.ok(m.state.live.some((d) => d.enabled));
    } finally { await m.cleanup(); }
  }
});

test("a laptop that could not be lit when the monitor was unplugged is tried again", async () => {
  const m = await machine([eDP({ enabled: false }), HDMI()]);
  try {
    await m.changed();
    const run = m.failNext();
    m.state.live = [eDP({ enabled: false, currentMode: undefined })];
    await assert.rejects(m.changed());
    assert.equal(run.failed, true);
    assert.equal(m.state.live[0].enabled, false);
    await m.changed();
    assert.equal(m.state.live[0].enabled, true);
  } finally { await m.cleanup(); }
});

test("a mirrored monitor is written for the compositor, and again after every change", async () => {
  const m = await machine([eDP(), HDMI()]);
  try {
    await m.save({ monitors: [saved(eDP()), saved(HDMI(), { mirror: "eDP-1" })] });
    assert.match(await m.ini(), /\[output:HDMI-A-1\]\nmode = mirror eDP-1\n/u);
    assert.doesNotMatch(m.state.commands.join("\n"), /HDMI-A-1/u);
    await m.save({ monitors: [saved(eDP()), saved(HDMI())] });
    assert.doesNotMatch(await m.ini(), /mirror/u);
    assert.match(m.state.commands.at(-1), /--output HDMI-A-1 --on --mode 1366x768/u, "extending again is applied though its values read the same");
  } finally { await m.cleanup(); }
  const orphan = applicable([saved(eDP(), { enabled: false }), saved(HDMI(), { mirror: "eDP-1" })], [eDP(), HDMI()]);
  assert.equal(orphan[1].mirror, undefined, "nothing to copy from a monitor that is off");
});

test("values that are not a monitor's never reach the command", () => {
  const bad = [{ name: "eDP-1;reboot" }, { name: "eDP-1", mode: "1x1;id" }, { name: "eDP-1", position: "$(id)" }, { name: "eDP-1", transform: "normal && id" }, { name: "" }, null];
  assert.deepEqual(applicable(bad), []);
});

test("sets, remembered arrangements and live comparison", () => {
  assert.equal(setKey([eDP(), HDMI()]), setKey([HDMI(), eDP(), { name: "HEADLESS-1" }]));
  assert.notEqual(setKey([eDP(), HDMI()]), setKey([eDP(), HDMI({ description: "Projector" })]));
  assert.equal(matchesLive([saved(eDP())], [eDP({ currentRefresh: 59.94 })]), true);
  assert.equal(matchesLive([saved(eDP(), { position: "10,0" })], [eDP()]), false);
  let layouts = null;
  for (let i = 0; i < 60; i += 1) layouts = withLayout(layouts, [eDP({ description: `d${i}` })], { monitors: [saved(eDP())] }, i + 1);
  assert.equal(Object.keys(layouts.sets).length, 50);
  assert.equal(layoutFor([eDP({ description: "d59" })], layouts, []).remembered, true);
  assert.equal(layoutFor([eDP({ description: "d0" })], layouts, [saved(eDP())]).remembered, false, "the oldest is forgotten");
});

test("a monitor without a readable name in quotes is still listed", () => {
  const text = 'HDMI-A-1 ""\n  Enabled: yes\n  Modes:\n    1366x768 px, 59.79 Hz (preferred, current)\n  Position: 1920,0\neDP-1 "Maker "Pro" (eDP-1)"\n  Enabled: yes\n';
  assert.deepEqual(parseWlrRandrOutput(text).map((d) => [d.name, d.description]), [["HDMI-A-1", ""], ["eDP-1", 'Maker "Pro" (eDP-1)']]);
});

test("windows larger than the screen or past its edge come back; the rest stay", async () => {
  const area = { x: 0, y: 32, width: 1366, height: 680 };
  assert.deepEqual(visiblePlace({ x: 100, y: 60, width: 1800, height: 900 }, area), { x: 0, y: 32, width: 1366, height: 680 });
  assert.deepEqual(visiblePlace({ x: 1300, y: 100, width: 600, height: 400 }, area), { x: 766, y: 100, width: 600, height: 400 });
  assert.equal(visiblePlace({ x: 1000, y: 100, width: 600, height: 400 }, area), null, "hanging a little over the edge is the person's choice");
  assert.equal(visiblePlace({ x: 10, y: 40, width: 600, height: 400 }, area), null);
  const at = { 1: { x: 1300, y: 100, width: 600, height: 400 }, 2: { x: 0, y: 0, width: 1366, height: 768 }, 3: { x: 1500, y: 100, width: 600, height: 400 }, 4: { x: 1300, y: 9, width: 600, height: 400 } };
  const moved = [];
  const here = { x: 0, y: 0 };
  const compositor = {
    listViews: async () => [{ id: 1, output: "HDMI-A-1", workspace: here }, { id: 2, output: "HDMI-A-1", workspace: here }, { id: 3, output: "HDMI-A-1", workspace: { x: 1, y: 0 } }, { id: 4, output: "HDMI-A-1", workspace: here, minimized: true }],
    call: async (method, data) => {
      if (method === "appmage/get-workspaces") return { targets: [{ output: "HDMI-A-1", workspaceX: 0, workspaceY: 0, logicalWidth: 1366, logicalHeight: 768 }] };
      if (!data.query) moved.push(data.id);
      return { ...at[data.id], workarea: area };
    },
  };
  assert.equal(await rescueWindows(compositor), 1);
  assert.deepEqual(moved, [1], "not the full-screen one, the one on another workspace or the minimised one");
});

test("a closed lid: only the other monitor is on, nothing is saved as off, and opening brings all back", async () => {
  const m = await machine([eDP(), HDMI()]);
  const on = () => m.state.live.filter((d) => d.enabled).map((d) => `${d.name} ${d.position}`);
  try {
    await m.changed();
    await m.save({ mainMonitor: "", monitors: [saved(eDP(), { position: "0,768" }), saved(HDMI(), { position: "200,0" })] });
    const kept = structuredClone(m.state.settings.monitors);
    await m.lid(true);
    assert.deepEqual(on(), ["HDMI-A-1 0,0"], "alone, at the start of the desktop");
    assert.deepEqual(m.state.settings.monitors, kept);
    assert.doesNotMatch(await m.ini(), /mode = off/u, "a restart with the lid open is not dark");
    // A scale chosen meanwhile. Settings lists what is on, so it saves the own screen as off.
    await m.save({ monitors: [saved(eDP(), { enabled: false }), saved(HDMI(), { position: "0,0", scale: 1.5 })] });
    // The compositor read its file and lit the own screen again.
    m.state.live[0].enabled = true;
    await m.changed();
    assert.deepEqual(on(), ["HDMI-A-1 0,0"]);
    await m.lid(false);
    assert.deepEqual(m.state.live.map((d) => d.enabled), [true, true]);
    assert.equal(m.state.live[1].scale, 1.5, "what was changed meanwhile stays");
    assert.equal(m.state.settings.monitors.find((x) => x.name === "eDP-1").enabled, true);
    const runs = m.state.commands.length;
    await m.lid(false);
    assert.equal(m.state.commands.length, runs, "nothing twice");
  } finally { await m.cleanup(); }
});

test("a closed lid with one monitor changes nothing; plugging in and out under it", async () => {
  const m = await machine([eDP()]);
  const on = () => m.state.live.filter((d) => d.enabled).map((d) => d.name);
  try {
    await m.changed();
    await m.lid(true);
    assert.deepEqual(m.state.commands, [], "the computer sleeps, as its power settings say");
    m.state.live = [eDP(), HDMI()];
    await m.changed();
    assert.deepEqual(on(), ["HDMI-A-1"]);
    m.state.live = [eDP({ enabled: false, currentMode: undefined })];
    await m.changed();
    assert.deepEqual(on(), ["eDP-1"], "never no screen at all");
    m.state.live = [eDP(), HDMI()];
    await m.changed();
    await m.lid(false);
    assert.deepEqual(on(), ["eDP-1", "HDMI-A-1"]);
  } finally { await m.cleanup(); }
});

test("Super+P: the first only, the same picture, one desktop, the second only", async () => {
  const m = await machine([eDP(), HDMI()]);
  const states = () => m.state.settings.monitors.map((x) => [x.enabled, x.mirror]);
  try {
    assert.deepEqual([(await m.display.displayModes()).mode, (await m.display.displayModes()).first], ["extend", "eDP-1"]);
    assert.deepEqual(await m.display.setDisplayMode("first"), { ok: true, verified: true, mode: "first", displays: ["eDP-1"] });
    assert.deepEqual(m.state.live.map((d) => d.enabled), [true, false]);
    assert.equal((await m.display.setDisplayMode("second")).ok, true);
    assert.deepEqual(m.state.live.map((d) => [d.enabled, d.position]), [[false, "0,0"], [true, "0,0"]]);
    assert.equal((await m.display.setDisplayMode("mirror")).mode, "mirror");
    assert.deepEqual(states(), [[true, undefined], [true, "eDP-1"]]);
    assert.match(await m.ini(), /mode = mirror eDP-1/u);
    assert.equal((await m.display.setDisplayMode("extend")).mode, "extend");
    assert.deepEqual(states(), [[true, undefined], [true, undefined]]);
    assert.deepEqual(m.state.live.map((d) => d.position), ["0,0", "1920,0"], "beside each other again");
    await m.lid(true);
    assert.match((await m.display.setDisplayMode("mirror")).error, /lid is closed/u);
    assert.equal((await m.display.setDisplayMode("second")).ok, true);
    await m.lid(false);
    assert.deepEqual(m.state.live.map((d) => d.enabled), [false, true], "chosen, so it stays after opening");
    m.state.live = [eDP()];
    assert.match((await m.display.setDisplayMode("mirror")).error, /Only one display/u);
  } finally { await m.cleanup(); }
});

const MODES = [{ mode: "3840x2160", refresh: 60 }, { mode: "1920x1080", refresh: 60 }, { mode: "1920x1080", refresh: 144 }, { mode: "640x480", refresh: 60 }];

test("what the graphics card refuses is not saved and not shown, and the reason is named", async () => {
  const narrow = await machine([eDP({ modes: MODES }), HDMI({ modes: MODES })], (on) => on.every((o) => o.width <= 1920));
  try {
    await narrow.changed();
    const kept = [saved(eDP()), saved(HDMI())];
    await narrow.save({ monitors: kept });
    const runs = narrow.state.commands.length;
    await assert.rejects(narrow.save({ monitors: [kept[0], { ...kept[1], mode: "3840x2160@60" }] }), { code: "DISPLAY_MODE_REFUSED" });
    assert.deepEqual(narrow.state.settings.monitors, kept);
    assert.equal(narrow.state.commands.length, runs, "what worked is still on");
    assert.equal(narrow.state.live[1].currentMode, "1366x768");
  } finally { await narrow.cleanup(); }
  const one = await machine([eDP({ modes: MODES }), HDMI({ modes: MODES, enabled: false })], (on) => on.length < 2);
  try {
    const answer = await one.display.setDisplayMode("extend");
    assert.deepEqual([answer.ok, answer.code], [false, "TOO_MANY_DISPLAYS"]);
    assert.deepEqual(one.state.settings, {});
  } finally { await one.cleanup(); }
});

test("a monitor connected beyond what the card can run: smaller if that helps, else dark and said", async () => {
  const TV = (extra = {}) => ({ ...HDMI(), name: "DP-1", description: "TV", currentMode: "3840x2160", modes: MODES, position: "3286,0", ...extra });
  const smaller = await machine([eDP({ modes: MODES }), HDMI({ modes: MODES })], (on) => on.every((o) => o.width <= 1920));
  try {
    await smaller.changed();
    smaller.state.live = [eDP({ modes: MODES }), HDMI({ modes: MODES }), TV({ enabled: false, currentMode: undefined, preferredMode: "3840x2160" })];
    assert.deepEqual(await smaller.changed(), { changed: true, remembered: false });
    assert.deepEqual([smaller.state.live[2].enabled, smaller.state.live[2].currentMode], [true, "1920x1080"]);
  } finally { await smaller.cleanup(); }
  const full = await machine([eDP({ modes: MODES }), HDMI({ modes: MODES })], (on) => on.length <= 2);
  try {
    await full.changed();
    full.state.live = [eDP({ modes: MODES }), HDMI({ modes: MODES }), TV()];
    assert.deepEqual((await full.changed()).unlit, ["TV"]);
    assert.deepEqual(full.state.live.map((d) => d.enabled), [true, true, false]);
    assert.deepEqual(await full.changed(), { changed: false }, "said once");
  } finally { await full.cleanup(); }
});

test("when the driver cannot be asked, the arrangement is applied as before", async () => {
  const m = await machine([eDP(), HDMI()], () => { throw new Error("no such method"); });
  try {
    await m.save({ monitors: [saved(eDP(), { scale: 1.5 }), saved(HDMI())] });
    assert.equal(m.state.live[0].scale, 1.5);
  } finally { await m.cleanup(); }
});
