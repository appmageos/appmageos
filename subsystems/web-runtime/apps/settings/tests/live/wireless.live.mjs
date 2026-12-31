// Settings, Wi-Fi and Bluetooth by mouse and keyboard, on the radio itself. In a virtual machine the kernel makes two radios
// that only hear each other: one is the computer's, the other sends a network of this run, so leaving, a wrong password and
// forgetting are tried without anybody's network. A real computer stays on its network, because it may be reached
// by it: only with the word "leave" is that network left and joined again, and a timer of the system turns Wi-Fi on again in any case. Nothing saved is forgotten there and no device is paired.
// Run: just test-app-script <instance> <uid> settings/tests/live/wireless.live.mjs [leave]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid, mayLeave] = process.argv, exec = promisify(execFile), run = (...args) => exec(args[0], args.slice(1), { timeout: 30_000 }).then(({ stdout }) => stdout);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const VM = (await readFile("/sys/class/dmi/id/sys_vendor", "utf8").catch(() => "")).trim() === "QEMU";
const click = (selector, words) => ({ action: "click", selector, ...(words ? { words } : {}) }), wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 20_000 });
const rest = (ms) => ({ action: "sleep", ms });
const page = (id) => app.person([click('.sidebar-btn[data-tab="about"]'), rest(500), click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(1200)]);
const status = () => app.rpc("SystemRpc.getWifiStatus"), known = () => app.rpc("SystemRpc.getKnownWifiNetworks"), blue = () => app.rpc("SystemRpc.getBluetoothStatus");
const row = (ssid) => `.settings-network-row[data-ssid=${JSON.stringify(ssid)}]`, POWER = '[data-testid="wifi-power"]', BLUE = '[data-testid="bluetooth-power"]';
const flip = (selector, value) => ({ action: "check", selector, value });
const comes = (check, what, ms = 45_000) => app.until(check, what, ms);
const JOBS = { list: "wifi-list", power: "wifi-turn-on-off", join: "wifi-join", leave: "wifi-disconnect", auto: "wifi-automatic", forget: "wifi-forget" };

let net = null, sender = null; const PASS = "made-up-words-1";
const radios = async () => (await readdir("/sys/class/net")).filter((name) => /^wl/u.test(name)).sort();
if (VM && !(await radios()).length) {
  await run("modprobe", "mac80211_hwsim", "radios=2");
  app.cleanup(async () => { await run("modprobe", "-r", "mac80211_hwsim"); if (net) await rm(`/var/lib/iwd/${net}.psk`, { force: true }); });
  net = `Live${Date.now().toString(36)}`;
  // Started again, the Wi-Fi service takes both radios (and names them anew); when they come while it runs, it can lose one.
  await run("systemctl", "restart", "iwd");
  await new Promise((done) => { setTimeout(done, 3000); });
  const both = await app.until(async () => { const all = await radios(), list = await run("iwctl", "device", "list"); return all.length === 2 && all.every((name) => list.includes(name)) && all; }, "The two radios did not come", 20_000);
  await run("iwctl", "device", both[1], "set-property", "Mode", "ap");
  sender = both[1]; await run("iwctl", "ap", sender, "start", net, PASS);
}
const before = await status().catch(() => ({})), mine = net || before.ssid;
const [radio] = await radios();
/** Wi-Fi comes back by itself whatever becomes of this script. */
const undo = () => run("systemd-run", "--collect", "--on-active=90", "/usr/bin/iwctl", "device", radio, "set-property", "Powered", "on");

/** A case that takes the computer off its network. */
const away = (name, about, act) => (net || mayLeave === "leave" ? app.test(name, about, act) : app.notRun(name, about, "The connection of a real computer stays"));

try {
  await app.openFromLauncher();
  if (!radio || !mine) app.notRun("Wi-Fi", { job: Object.values(JOBS), way: "person" }, radio ? "This computer is on no Wi-Fi network" : "This computer has no Wi-Fi adapter");
  else {
    await app.test("The networks that are near", { job: JOBS.list, way: "person", again: !net }, async () => {
      await page("wifi"); await app.person([click('[data-action="refresh"]'), wait(row(mine))]);
    });
    if (net) {
      // The password window of the system is typed into by a person only; the words of this run go in by the command.
      app.notRun("Join a network by typing its password", { job: JOBS.join, way: "person" }, "The system's password window is for a person's own hands");
      await app.test("A wrong password joins nothing, and says so", { job: JOBS.join, way: "failure" }, async () => {
        await assert.rejects(app.rpc("SystemRpc.connectWifi", { ssid: net, password: "wrong-words-1" }));
        await comes(async () => (await status()).failure?.ssid === net, "The refusal is not kept"); assert.equal((await status()).connected, false);
        await app.person([wait(`${row(net)} [data-wifi-row-status][role="alert"]`)]);
      });
      await app.test("Join a network with its password", { job: JOBS.join, way: "assistant" }, async () => {
        await comes(() => app.rpc("SystemRpc.connectWifi", { ssid: net, password: PASS }).then(() => true, () => false), "The network is not joined", 90_000);
        await app.person([wait(`${row(net)}.connected`)]);
      });
    }
    await away("Leave the network and join it again without a password", { job: [JOBS.leave, JOBS.join], way: "person", again: !net }, async () => {
      await undo(); await page("wifi"); await app.person([wait(`${row(mine)}.connected`), click(`${row(mine)}.connected`)]);
      await comes(async () => !(await status()).connected, "It is still connected");
      // The simulated sender can miss the goodbye and then refuses the next join; started again, it has forgotten the computer.
      if (sender) { await run("iwctl", "ap", sender, "stop"); await run("iwctl", "ap", sender, "start", net, PASS); }
      await app.person([rest(sender ? 8000 : 3000), click(row(mine))]);
      await comes(async () => (await status()).ssid === mine && (await status()).connected, "It is not joined again");
    });
    await away("Wi-Fi off and on", { job: JOBS.power, way: "person", again: !net }, async () => {
      await undo(); await page("wifi"); await app.person([flip(POWER, false)]);
      await comes(async () => (await status()).enabled === false, "Wi-Fi is still on");
      await app.person([rest(1500), flip(POWER, true)]);
      await comes(async () => (await status()).enabled === true, "Wi-Fi is still off");
      await comes(async () => (await status()).ssid === mine && (await status()).connected, "The known network is not joined by itself", 60_000);
    });
    await app.test("Not by itself, and by itself again", { job: JOBS.auto, way: "person", again: !net }, async () => {
      const auto = async () => (await known()).find((item) => item.ssid === mine).autoConnect, was = await auto(), at = `[data-auto-ssid=${JSON.stringify(mine)}]`;
      app.cleanup(async () => { if ((await known()).some((item) => item.ssid === mine)) await app.rpc("SystemRpc.setWifiAutoConnect", { ssid: mine, enabled: was }); });
      await page("wifi"); await app.person([click('[data-action="saved"]'), wait(`[data-forget-ssid=${JSON.stringify(mine)}]`), flip(at, !was)]);
      await comes(async () => await auto() === !was, "It is as before"); await app.person([rest(500), flip(at, was)]); await comes(async () => await auto() === was, "It is not put back");
    });
    await app.test("Not by itself, and by itself again, by command", { job: JOBS.auto, way: "assistant" }, async () => {
      const auto = async () => (await known()).find((item) => item.ssid === mine).autoConnect, was = await auto();
      for (const enabled of [!was, was]) { await app.rpc("SystemRpc.setWifiAutoConnect", { ssid: mine, enabled }); await comes(async () => await auto() === enabled, "It is as before"); }
    });
    await away("Leave the network by command, and join it again", { job: JOBS.leave, way: "assistant" }, async () => {
      await undo(); await app.rpc("SystemRpc.disconnectWifi"); await comes(async () => !(await status()).connected, "It is still connected");
      await page("wifi"); await app.person([rest(3000), click(row(mine))]);
      await comes(async () => (await status()).ssid === mine && (await status()).connected, "It is not joined again");
    });
    if (net) await app.test("Forget the network after the question", { job: JOBS.forget, way: "person" }, async () => {
      await page("wifi"); await app.person([click('[data-action="saved"]'), wait(`[data-forget-ssid="${net}"]`), click(`[data-forget-ssid="${net}"]`)]);
      await app.overlay([click('.oud-actions [data-action="confirm"]')]);
      await comes(async () => !(await known()).some((item) => item.ssid === net), "It is still known");
    });
    else app.notRun("Forget a network", { job: JOBS.forget, way: "person" }, "The person would need the password again; tried in a virtual machine");
  }
  app.notRun("Join a hidden network", { job: "wifi-join-hidden", way: "person" }, "There is no hidden network of our own to join");

  const { available, enabled } = await blue().catch(() => ({}));
  const inUse = available && Boolean((await run("bluetoothctl", "devices", "Connected")).trim());
  if (!available || inUse) app.notRun("Bluetooth", { job: ["bluetooth-turn-on-off", "bluetooth-search", "bluetooth-search-stop"], way: "person" }, inUse ? "A device is connected by Bluetooth and stays so" : "This computer has no Bluetooth adapter");
  else {
    app.cleanup(() => app.rpc("SystemRpc.setBluetoothPower", { enabled }));
    await app.test("Bluetooth off and on", { job: "bluetooth-turn-on-off", way: "person", again: true }, async () => {
      for (const value of [!enabled, enabled]) { await page("bluetooth"); await app.person([flip(BLUE, value)]); await comes(async () => (await blue()).enabled === value, `Bluetooth is not ${value ? "on" : "off"}`); await app.person([rest(1500)]); }
    });
    await app.test("Search for devices, and stop when the page is left", { job: ["bluetooth-search", "bluetooth-search-stop"], way: "person", again: true }, async () => {
      if (!(await blue()).enabled) await app.rpc("SystemRpc.setBluetoothPower", { enabled: true });
      const searching = async () => /Discovering: yes/u.test(await run("bluetoothctl", "show"));
      await page("bluetooth"); await app.person([click('[data-action="scan"]')]); await comes(searching, "Nothing is searched");
      await app.person([click('.sidebar-btn[data-tab="about"]')]); await comes(async () => !(await searching()), "The search goes on after the page was left");
    });
  }
  if (available && !inUse) {
    await app.test("Bluetooth off and on by command", { job: "bluetooth-turn-on-off", way: "assistant" }, async () => {
      for (const value of [!enabled, enabled]) { await app.rpc("SystemRpc.setBluetoothPower", { enabled: value }); await comes(async () => (await blue()).enabled === value, `Bluetooth is not ${value ? "on" : "off"}`); }
    });
    await app.test("Search for devices and stop, by command", { job: ["bluetooth-search", "bluetooth-search-stop"], way: "assistant" }, async () => {
      if (!(await blue()).enabled) await app.rpc("SystemRpc.setBluetoothPower", { enabled: true });
      const searching = async () => /Discovering: yes/u.test(await run("bluetoothctl", "show"));
      await app.rpc("SystemRpc.startBluetoothDiscovery"); await comes(searching, "Nothing is searched");
      await app.rpc("SystemRpc.stopBluetoothDiscovery"); await comes(async () => !(await searching()), "The search goes on");
    });
  }
  app.notRun("Pair, connect and forget a device", { job: ["bluetooth-pair", "bluetooth-connect", "bluetooth-disconnect", "bluetooth-forget"], way: "person" }, "Needs a Bluetooth device that somebody holds in pairing mode");

  await app.again();
  if (mine && radio) await app.test("Closed and opened again, the network is shown as it is", { job: [JOBS.list], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher(); await page("wifi"); await app.person([wait('[data-testid="wifi-network-list"]')]);
  });
} finally { await app.finish(); }
