// The keys for loudness, the microphone and the brightness: bound, repeatable, also on the lock screen, on the right
// screen, never down to black, and one step for presses that came while a change was under way.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { LevelKeys, nextBrightness } from "../src/server/desktop/LevelKeys.js";
import { NOT_IN_FRONT } from "../src/server/desktop/ScreenBrightness.js";
import { parseVolume } from "../src/server/helpers/sound-switches.js";
import { parseBacklight } from "../src/server/helpers/backlight.js";
import { GLOBAL_SHORTCUTS, currentValue, readIni } from "../src/server/desktop/GlobalShortcuts.js";
import { allowedWhileLocked, lockedKeys } from "../src/server/desktop/SessionLock.js";
import { ensureCaptureBindings } from "../src/server/helpers/os-config/KeyboardShortcuts.js";
import { parseShortcuts } from "../src/server/desktop/ShortcutList.js";
import { SHORTCUT_LABELS } from "../src/client/core/ShortcutNames.js";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const files = ["mkosi.extra/etc/skel/.config/wayfire.ini", "mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini"];
/** A normal laptop's top row, and what each key does. Not bound, and said so in the spec: airplane mode, keyboard light. */
const TOP_ROW = { volume_up: "KEY_VOLUMEUP", volume_down: "KEY_VOLUMEDOWN", volume_mute: "KEY_MUTE", mic_mute: "KEY_MICMUTE", brightness_up: "KEY_BRIGHTNESSUP",
  brightness_down: "KEY_BRIGHTNESSDOWN", media_play_pause: "KEY_PLAYPAUSE", media_next: "KEY_NEXTSONG", media_prev: "KEY_PREVIOUSSONG" };
const REPEAT = ["volume_up", "volume_down", "brightness_up", "brightness_down"];

test("every key of a laptop's top row does something, in both shipped files, in Settings and on the lock screen", async () => {
  for (const file of files) {
    const text = await readFile(path.join(ROOT, file), "utf8"), ini = readIni(text), locked = lockedKeys(text);
    for (const [id, key] of Object.entries(TOP_ROW)) {
      assert.equal(currentValue(ini, id), key, `${file}: ${id}`);
      assert.match(ini.command[`command_${id}`], new RegExp(`action=${id}$`, "u"));
      assert.equal(ini.command[`repeatable_binding_${id}`], REPEAT.includes(id) ? key : "none", id);
      assert.ok(GLOBAL_SHORTCUTS[id] && SHORTCUT_LABELS[`command:${id}`], `${id} is in Settings`);
      assert.ok(allowedWhileLocked(id));
      assert.deepEqual(locked.find(({ action }) => action === id), { binding: key, repeat: REPEAT.includes(id), action: id });
      assert.equal(parseShortcuts(text).find((item) => item.id === `command:${id}`)?.area, "media", id);
    }
  }
});

test("a person's file from before gets the keys, held ones repeat, and a key in use stays theirs", () => {
  const next = readIni(ensureCaptureBindings("[command]\nbinding_mine = KEY_MICMUTE\ncommand_mine = true\n")).command;
  assert.equal(next.binding_brightness_up, "KEY_BRIGHTNESSUP");
  assert.equal(next.repeatable_binding_brightness_down, "KEY_BRIGHTNESSDOWN");
  assert.equal(next.repeatable_binding_displays, "none");
  assert.equal(next.binding_mic_mute, undefined);
  const twice = ensureCaptureBindings(ensureCaptureBindings("[command]\n"));
  assert.equal(twice.match(/^binding_brightness_up/gmu).length, 1);
});

/** A computer with these monitors. `light`: the own screen's backlight { raw, max }; `cable`: an outside monitor's brightness, null when it can't be set. */
function computer({ outputs = ["eDP-1"], active = outputs[0], light = { raw: 50, max: 100 }, cable = 40, volume = 0.5, locked = false, lockKnown = true, slow = 0, inFront = true } = {}) {
  const ran = [], events = [], local = [], asked = [], sound = { volume, muted: false, mic: false };
  const state = { targets: outputs.map((output) => ({ output })), activeOutput: active };
  const answer = (argv) => {
    if (argv[0] === "brightnessctl") {
      if (!light) return null;
      assert.ok(!argv.includes("set"), "the session server has no right to set it by itself; logind does it");
      return `screen0,backlight,${light.raw},${Math.round((light.raw / light.max) * 100)}%,${light.max}\n`;
    }
    const mic = argv.includes("@DEFAULT_AUDIO_SOURCE@");
    if (argv[1] === "set-volume") { const [, by, sign] = /^(\d+)%([+-])$/u.exec(argv.at(-1)); sound.volume = Math.min(1.5, Math.max(0, sound.volume + (sign === "+" ? by : -by) / 100)); }
    if (argv[1] === "set-mute") sound[mic ? "mic" : "muted"] = argv.at(-1) === "toggle" ? !sound[mic ? "mic" : "muted"] : argv.at(-1) === "1";
    return `Volume: ${sound.volume.toFixed(2)}${sound[mic ? "mic" : "muted"] ? " [MUTED]" : ""}\n`;
  };
  const services = {
    OSProcessService: { runUserCommand: async (argv) => { ran.push(argv); if (slow) await new Promise((r) => setTimeout(r, slow)); const stdout = answer(argv); return { success: stdout !== null, stdout }; } },
    AppMageCompositorService: { state, call: async () => state },
    DesktopWindowService: { isSessionLocked: async () => locked, sessionLockKnown: () => lockKnown },
    OSConfigurationService: { getDisplays: async () => outputs.map((name) => ({ name, enabled: true })), monitorPicture: { changeBrightness: async (output, next) => {
      if (cable === null) return { supported: false };
      cable = next(cable); asked.push([output, cable]);
      return { supported: true, percent: cable };
    } } },
    AudioEngineService: null,
  };
  const appServer = { getService: async (name) => services[name], io: { emit: (...e) => events.push(e) }, getEventManager: () => ({ fireLocal: (...e) => local.push(e) }) };
  const keys = new LevelKeys(appServer, { log: { warn() {} }, setLight: async (name, steps) => { if (!inFront) throw new Error(NOT_IN_FRONT); assert.equal(name, "screen0"); light.raw = steps; } });
  return { keys, appServer, ran, events, local, asked, light, sound, shown: () => events.at(-1)?.[1].level };
}

test("brighter and darker change the computer's own screen by 5 percent and say the new level", async () => {
  const it = computer();
  assert.deepEqual(await it.keys.press("brightness_up"), { kind: "brightness", percent: 55 });
  assert.deepEqual(it.shown(), { kind: "brightness", percent: 55 });
  await it.keys.press("brightness_down");
  assert.equal(it.light.raw, 50);
  assert.ok(it.ran.every((argv) => argv.includes("--class=backlight")), "never the light of a keyboard");
});

test("while another account is at the screen, its brightness stays and the key says that it can't", async () => {
  const it = computer({ inFront: false });
  assert.deepEqual(await it.keys.press("brightness_up"), { kind: "brightness", unavailable: true });
  assert.equal(it.light.raw, 50);
});

test("no key makes a screen black", async () => {
  assert.deepEqual([[50, -5], [7, -5], [5, -5], [3, -5], [0, -5], [98, 5], [3, 5]].map(([now, by]) => nextBrightness(now, by)), [45, 5, 5, 3, 0, 100, 8]);
  const it = computer({ light: { raw: 12, max: 100 } });
  for (let i = 0; i < 5; i++) await it.keys.press("brightness_down");
  assert.equal(it.light.raw, 5);
  // Seven steps in all: 5 percent is less than one of them.
  const few = computer({ light: { raw: 3, max: 7 } });
  await few.keys.press("brightness_up");
  assert.equal(few.light.raw, 4);
  for (let i = 0; i < 9; i++) await few.keys.press("brightness_down");
  assert.equal(few.light.raw, 1);
});

test("with only outside monitors on, the one in use changes; one that can't is said", async () => {
  const it = computer({ outputs: ["DP-1", "HDMI-A-1"], active: "HDMI-A-1" });
  await it.keys.press("brightness_down");
  assert.deepEqual(it.asked, [["HDMI-A-1", 35]]);
  assert.deepEqual(it.shown(), { kind: "brightness", percent: 35, output: "HDMI-A-1" });
  assert.equal(it.light.raw, 50, "a closed laptop's screen is left alone");
  const deaf = computer({ outputs: ["HDMI-A-1"], cable: null });
  assert.deepEqual(await deaf.keys.press("brightness_up"), { kind: "brightness", unavailable: true });
  assert.deepEqual(deaf.shown(), { kind: "brightness", unavailable: true });
  const both = computer({ outputs: ["eDP-1", "HDMI-A-1"], active: "HDMI-A-1" });
  await both.keys.press("brightness_up");
  assert.deepEqual([both.light.raw, both.asked], [55, []], "the laptop's own screen when it is on");
});

test("presses that come while a change is under way are one more step, not a queue", async () => {
  const it = computer({ slow: 10 });
  await Promise.all(Array.from({ length: 6 }, () => it.keys.press("volume_up")));
  const set = it.ran.filter((argv) => argv[1] === "set-volume").map((argv) => argv.at(-1));
  assert.deepEqual(set, ["5%+", "25%+"]);
  assert.equal(it.shown().percent, 80);
  await it.keys.press("volume_down");
  assert.equal(it.shown().percent, 75);
});

test("mute and the microphone key say what is off, and a running call is told which of the two it was", async () => {
  const it = computer();
  assert.deepEqual(await it.keys.press("volume_mute"), { kind: "mute", percent: 50, muted: true });
  await it.keys.press("mic_mute");
  assert.deepEqual(it.shown(), { kind: "micMute", percent: 50, muted: true });
  assert.deepEqual(it.local.filter(([name]) => name === "system-controls-changed"), [["system-controls-changed", { type: "mute", value: true }], ["system-controls-changed", { type: "micMute", value: true }]]);
  assert.deepEqual([it.sound.muted, it.sound.mic], [true, true]);
});

test("on the lock screen the key works and nothing is drawn", async () => {
  const it = computer({ locked: true });
  await it.keys.press("brightness_up");
  assert.equal(it.light.raw, 55);
  assert.deepEqual(it.events.at(-1), ["system-controls-changed", { type: "brightness" }]);
});

test("while the screen is locked, or nobody can say, the microphone key only switches the microphone off", async () => {
  for (const how of [{ locked: true }, { lockKnown: false }]) {
    const it = computer({ ...how, slow: 5 });
    for (let i = 0; i < 3; i++) { await it.keys.press("mic_mute"); assert.equal(it.sound.mic, true, `${JSON.stringify(how)}, press ${i + 1}`); }
    it.sound.mic = false;
    await Promise.all(Array.from({ length: 3 }, () => it.keys.press("mic_mute"))); // one, then two that came together
    assert.equal(it.sound.mic, true);
    await it.keys.press("volume_mute"); await it.keys.press("volume_mute");
    assert.equal(it.sound.muted, false, "the sound can be switched on again");
  }
});

test("the shortcut answers with the level, or why there is none", async () => {
  const on = (it) => Object.assign(Object.create(DesktopShortcutService.prototype), { appServer: it.appServer, _levels: it.keys, log: { info() {}, warn() {}, debug() {} } });
  assert.deepEqual(await on(computer()).execute("brightness_up"), { action: "brightness_up", success: true, percent: 55 });
  const none = await on(computer({ light: null })).execute("brightness_up");
  assert.deepEqual([none.success, none.code], [false, "NOT_AVAILABLE"]);
});

test("the tools' answers are read exactly", () => {
  assert.deepEqual(parseBacklight("intel_backlight,backlight,600,40%,1500\n"), { name: "intel_backlight", raw: 600, max: 1500, percent: 40 });
  for (const text of ["", "input3::capslock,leds,0,0%,1", "Failed to read any devices"]) assert.equal(parseBacklight(text), null);
  assert.deepEqual(parseVolume("Volume: 0.35 [MUTED]"), { percent: 35, muted: true });
  assert.equal(parseVolume(""), null);
});
