// Whatever can be switched off can be switched on again at the same place, also after the page or menu was closed and opened,
// and after signing out: a switch must not lose what it depends on by its own work. With the real mouse and keyboard.
// Run: just test-app-script <instance> <uid> settings/tests/live/switches.live.mjs [leave|back|restart]
//   without a word: off, closed, opened, on. leave: everything off, and it stays so. back: on again (after a new sign-in).
//   restart: flight mode, the person's server started anew, and out of flight mode. On a computer that is reached over its
//   Wi-Fi run it with APPMAGE_LIVE_DETACHED=1; a timer of the system turns Wi-Fi on again in any case.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid, phase = "all"] = process.argv, run = (...args) => promisify(execFile)(args[0], args.slice(1), { timeout: 60_000 }).then(({ stdout }) => stdout);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const click = (selector) => ({ action: "click", selector }), wait = (selector) => ({ action: "wait", selector, state: "visible", timeout: 20_000 }), rest = (ms) => ({ action: "sleep", ms });
const system = () => app.rpc("SystemRpc.getSystemControls"), control = (type, value) => app.rpc("SystemRpc.setSystemControl", { type, value });
const escape = () => app.hands.do([{ key: "Escape" }, { wait: 1 }]);
/** Something in the menu of the panel, which is opened for it and closed after it. */
const menu = async (...steps) => { app.used.real += 1; await app.hands.do([{ key: "Super+s" }, { wait: 1.5 }]); await app.overlay([wait(".os-quick-grid"), rest(700), ...steps, rest(500)]); await escape(); };
/** Something on a page of Settings, which is opened for it and closed after it. */
const page = async (id, ...steps) => { await app.openFromLauncher(); await app.person([click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(1500), ...steps, rest(500)]); await app.close(); };
const check = (selector, value) => ({ action: "check", selector, value });
const focus = async () => Boolean((await app.rpc("NotificationRpc.getFocus")).active);
const assistant = async () => (await app.rpc("AiAgentRpc.getAgentSettings")).enabled !== false;

const light = (await readdir("/sys/class/backlight").catch(() => []))[0], lit = async () => Number(await readFile(`/sys/class/backlight/${light}/actual_brightness`, "utf8"));
const controls = await system(), before = { ...controls, focus: await focus(), assistant: await assistant().catch(() => null) };
// off: how it is switched off, on: how it comes back, is: whether it is on now, undo: as it was found.
const SWITCHES = [
  { name: "Bluetooth in Settings", here: controls.bluetoothAvailable, off: () => page("bluetooth", check('[data-testid="bluetooth-power"]', false)), on: () => page("bluetooth", check('[data-testid="bluetooth-power"]', true)), is: async () => (await system()).bluetooth },
  { name: "Bluetooth in the menu", here: controls.bluetoothAvailable, off: () => menu(click("#toggle-bluetooth .split-main")), on: () => menu(click("#toggle-bluetooth .split-main")), is: async () => (await system()).bluetooth },
  { name: "The sound", here: true, off: () => menu(click("#quick-volume-icon")), on: () => menu(click("#quick-volume-icon")), is: async () => !(await system()).isMuted, undo: () => control("mute", before.isMuted) },
  { name: "The microphone", here: true, off: () => menu(click("#quick-mic-icon")), on: () => menu(click("#quick-mic-icon")), is: async () => !(await system()).isMicMuted, undo: () => control("micMute", before.isMicMuted) },
  { name: "The brightness at its lowest", here: controls.brightnessAvailable && light, off: async () => { await menu({ action: "key", selector: "#brightness-slider", key: "Home" }); assert.ok(await lit() > 0 && (await system()).brightness >= 5, "the screen can be black, and nobody sees the slider any more"); }, on: () => menu(click("#brightness-slider")), is: async () => (await system()).brightness > 10, first: () => control("brightness", 50), undo: () => control("brightness", before.brightness) },
  { name: "Night light", here: true, off: () => page("display", check("#night-light-on", false)), on: () => page("display", check("#night-light-on", true)), is: async () => Boolean((await system()).nightLight), first: () => control("nightLight", true), undo: () => control("nightLight", before.nightLight) },
  { name: "Notifications", here: true, off: () => menu(click("#toggle-focus .split-main")), on: () => menu(click("#toggle-focus .split-main")), is: async () => !(await focus()), undo: async () => { if (await focus() !== before.focus) await app.rpc("NotificationRpc.setDndEnabled", { enabled: before.focus }); } },
  { name: "The Assistant", here: before.assistant !== null, off: () => page("ai-agent", check("#aia-enabled", false)), on: () => page("ai-agent", check("#aia-enabled", true)), is: assistant, undo: () => app.rpc("AiAgentRpc.saveAgentSettings", { settings: { enabled: before.assistant } }) },
];
const FLIGHT = {
  name: "Flight mode, and Wi-Fi and Bluetooth are back after it", here: controls.wifiAvailable, off: () => menu(click("#toggle-airplane")), on: () => menu(click("#toggle-airplane")),
  is: async () => { const now = await system(); return !now.airplane && now.wifi && now.wifiStatus.connected && now.bluetooth === before.bluetooth; }, isOff: async () => { const now = await system(); return now.airplane && !now.wifi && !now.bluetooth; },
  first: async () => run("systemd-run", "--collect", "--on-active=200", "/usr/bin/iwctl", "device", (await readdir("/sys/class/net")).find((name) => /^wl/u.test(name)), "set-property", "Powered", "on"),
  undo: () => control("airplane", false),
};
const is = (one, value) => app.until(async () => (value ? await one.is() : one.isOff ? await one.isOff() : !(await one.is())), `${one.name}: still ${value ? "off" : "on"}`, 60_000);
const JOB = "switched-off-and-on-again";

try {
  await app.pastWelcome();
  for (const one of phase === "restart" ? [FLIGHT] : phase === "all" ? [...SWITCHES, FLIGHT] : SWITCHES.filter((one) => one.name !== "Bluetooth in the menu")) {
    if (!one.here) { app.notRun(one.name, { job: JOB, way: "person" }, "This computer doesn't have it"); continue; }
    if (phase === "leave") { await app.test(`${one.name}: off, and left so`, { job: JOB, way: "person" }, async () => { await one.first?.(); if (await one.is()) await one.off(); await is(one, false); }); continue; }
    if (one.undo && phase !== "back") app.cleanup(one.undo);
    await app.test(`${one.name}: ${phase === "back" ? "on again after a new sign-in" : phase === "restart" ? "off, the server started anew, on again" : "off, closed, opened, on again"}`, { job: JOB, way: "person" }, async () => {
      if (phase !== "back") { await one.first?.(); await is(one, true); await one.off(); }
      await is(one, false);
      if (phase === "restart") { await run("systemctl", "restart", `user-session-server@${uid}`); await app.until(() => system().catch(() => null), "The server did not start again", 60_000); await app.hands.do([{ wait: 8 }]); }
      await one.on(); await is(one, true);
    });
  }
} finally { await app.finish(); }
