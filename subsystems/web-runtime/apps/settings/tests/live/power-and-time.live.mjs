// The power mode and automatic network time on a running system: both go through Root1 (privilege-elevation-and-root-execution.md).
// Settings > Power, quick settings, low battery (a made-up battery, the kernel's own test_power). The administrator's question
// is not raised here: only a person can answer it, and an open one keeps the screen from the next script. For test machines: it loads a kernel module as root.
// Run: just test-app-script <instance> <uid> settings/tests/live/power-and-time.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const run = promisify(execFile), uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const state = () => app.rpc("PowerRpc.getState");
/** What the system's own service has, not what our server says. */
const inForce = async () => (await run("powerprofilesctl", ["get"])).stdout.trim();
const becomes = (mode, ms = 10_000) => app.until(async () => (await inForce()) === mode, `The computer's power mode is not ${mode}`, ms);
const automatic = async () => (await run("timedatectl", ["show", "--property=NTP", "--value"])).stdout.trim() === "yes";
const open = (tab, shows) => app.person([{ action: "click", selector: `.sidebar-btn[data-tab="${tab}"]` }, { action: "wait", selector: shows, state: "enabled", timeout: 15_000 }]);
const evaluate = async (code) => (await app.person([{ action: "eval", code }]))[0];

const before = await inForce();
app.cleanup(async () => { await run("powerprofilesctl", ["set", before]); assert.equal(await inForce(), before); });
const other = (await state()).powerMode.profiles.map(({ profile }) => profile).find((mode) => mode !== before);
const card = (mode) => `input[name='power-mode'][value="${mode}"]`;

await app.test("A click on a mode in Settings changes the computer's mode", { job: "power-mode", way: "person" }, async () => {
  await app.openFromLauncher();
  await open("power", card(other));
  await app.person([{ action: "click", selector: card(other) }]);
  await becomes(other);
  await app.until(() => evaluate(`return document.querySelector(${JSON.stringify(card(other))}).checked && document.querySelector("#power-status")?.textContent.trim() === "Saved";`), "The page does not say that it is saved");
});
await app.test("The mode is still marked after Settings was closed", { job: "power-mode", way: "reopen" }, async () => {
  await app.close(); await app.openFromLauncher();
  await open("power", card(other));
  assert.equal(await evaluate(`return document.querySelector(${JSON.stringify(card(other))}).checked;`), true);
});
await app.test("The Assistant's call changes it back", { job: "power-mode", way: "assistant" }, async () => {
  const answer = await app.rpc("PowerRpc.setPowerMode", { mode: before });
  assert.deepEqual([answer.ok, answer.observed.powerMode, await inForce()], [true, before, before]);
});
await app.test("The tile in quick settings changes the computer's mode", { job: "power-mode", way: "person" }, async () => {
  const tile = "#toggle-power-mode", quick = "shell:system_overlay";
  await app.steps("shell:panel", [{ action: "eval", code: `const seen = [...document.querySelectorAll('[data-action="quick"]')].find((b) => b.getClientRects().length); if (!seen) throw new Error("No button for quick settings"); seen.click(); return true;` }]);
  await app.steps(quick, [{ action: "wait", selector: tile, state: "visible", timeout: 15_000 }]);
  const saving = (await inForce()) === "power-saver";
  await app.steps(quick, [{ action: "click", selector: tile }]);
  await becomes(saving ? "balanced" : "power-saver");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const [active] = await app.steps(quick, [{ action: "eval", code: `return document.querySelector("${tile}").classList.contains("active");` }]);
  assert.equal(active, !saving);
  await app.steps(quick, [{ action: "click", selector: tile }]);
  await becomes(saving ? "power-saver" : "balanced");
  await app.steps(quick, [{ action: "key", key: "Escape" }]).catch(() => {});
});
await app.test("A mode that doesn't exist changes nothing", { job: "power-mode", way: "failure" }, async () => {
  const now = await inForce();
  await assert.rejects(app.rpc("PowerRpc.setPowerMode", { mode: "turbo" }));
  await assert.rejects(run("busctl", ["--system", "call", "org.appmage.Root1", "/org/appmage/Root1", "org.appmage.Root1", "SetPowerMode", "s", "power-saver"]), "only the session agent may ask Root1");
  assert.equal(await inForce(), now);
});

const batteries = (await readdir("/sys/class/power_supply")).length;
if (batteries) app.notRun("A low battery saves power, plugging in gives the mode back", { job: "power-mode", way: "assistant" }, "This computer has a real battery");
else await app.test("A low battery saves power, plugging in gives the mode back", { job: "power-mode", way: "assistant" }, async () => {
  const battery = (name, value) => writeFile(`/sys/module/test_power/parameters/${name}`, String(value));
  const { autoPowerSaver } = await app.rpc("OSConfigurationRpc.getSettings", { name: "power" });
  app.cleanup(() => app.rpc("OSConfigurationRpc.setSetting", { group: "power", key: "autoPowerSaver", value: autoPowerSaver }));
  app.cleanup(() => run("modprobe", ["-r", "test_power"]));
  await app.rpc("OSConfigurationRpc.setSetting", { group: "power", key: "autoPowerSaver", value: true });
  await app.rpc("PowerRpc.setPowerMode", { mode: "balanced" });
  await run("modprobe", ["test_power"]);
  for (const [name, value] of [["ac_online", "off"], ["usb_online", "off"], ["battery_status", "discharging"], ["battery_capacity", 80]]) await battery(name, value);
  await app.until(async () => (await state()).battery.available, "The made-up battery is not seen", 60_000);
  await battery("battery_capacity", 15);
  await becomes("power-saver", 150_000);
  await battery("ac_online", "on"); await battery("battery_status", "charging"); await battery("battery_capacity", 60);
  await becomes("balanced", 150_000);
});

await app.test("The switch for automatic time shows what the computer does", { job: "date-time-network-time", way: "assistant" }, async () => {
  const box = "#clock-ntp-checkbox";
  await open("locale", box);
  assert.equal(await evaluate(`return document.querySelector("${box}").checked;`), await automatic());
});
app.notRun("An administrator turns automatic time off and on", { job: "date-time-network-time", way: "person" }, "An administrator approves it with a password; tried by clock.live.mjs");
await app.finish();
