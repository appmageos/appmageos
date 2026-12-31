// settings-app.md, "Stored is not yet in force", on a running system: for each kind of group the part that applies a setting is
// kept from working, and the answer, the stored value, the page and the notification are looked at.
// The way back is made before the fault and runs whatever happens; every fault also ends by itself after two minutes.
// Nothing here touches the network, passwords or the firewall. For test machines: it uses systemd-run and chattr as root.
// Run: just test-app-script <instance> <uid> settings/tests/live/not-in-force.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const run = promisify(execFile), uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const settings = (name) => app.rpc("OSConfigurationRpc.getSettings", { name });
const setting = (group, key, value) => app.rpc("OSConfigurationRpc.setSetting", { group, key, value });
const save = (name, change) => app.rpc("OSConfigurationRpc.saveSettings", { name, settings: change });
const account = (await run("getent", ["passwd", uid])).stdout.split(":"), home = account[5];
const ini = `${home}/.config/wayfire.ini`;
const quiet = (command, args) => run(command, args).catch(() => {});

/** FAULT holds while BODY runs. A timer of the system undoes it even if this script is killed. */
async function during(fault, undo, body) {
  const timer = `appmage-live-undo-${process.pid}-${Date.now()}`;
  await run("systemd-run", ["--quiet", "--unit", timer, "--on-active=120", "--timer-property=AccuracySec=1", ...undo]);
  try { await run(fault[0], fault.slice(1)); await body(); } finally {
    await run(undo[0], undo.slice(1));
    await quiet("systemctl", ["stop", `${timer}.timer`]);
  }
}
/** The file can't be written or replaced; its content stays as it is. */
const locked = (file, body) => during(["chattr", "+i", file], ["chattr", "-i", file], body);

/** The call fails with the one error; os-cfg passes on its message, which names the reason. */
async function refused(call, reason, kept = false) {
  const error = await call().then(() => null, (cause) => cause);
  assert.ok(error, "The answer was that it worked");
  assert.match(error.message, new RegExp(`did not take effect \\(${reason}\\)`, "u"));
  assert.match(error.message, kept ? /stored, but not in force everywhere/u : /earlier setting is back/u);
}
const status = async () => (await app.person([{ action: "eval", code: "return document.querySelector('.settings-status')?.textContent?.trim() || '';" }]))[0];
const switched = async (key) => (await app.person([{ action: "eval", code: `return document.querySelector('.window-behavior-toggle[data-key="${key}"]').checked;` }]))[0];

try {
  await app.test("The desktop's own file: a window setting goes back", { job: "windows-snap-to-edges", way: "failure" }, async () => {
    const before = (await settings("desktop-behavior")).snapToEdges;
    await locked(ini, async () => {
      await refused(() => setting("desktop-behavior", "snapToEdges", before === false), "DESKTOP_NOT_CHANGED");
      assert.equal((await settings("desktop-behavior")).snapToEdges, before);
    });
    assert.notEqual((await setting("desktop-behavior", "snapToEdges", before === false)).ok, false, "It works again afterwards");
    await setting("desktop-behavior", "snapToEdges", before !== false);
  });

  await app.test("The page says why, never Saved, and its switch goes back", { job: "windows-snap-to-edges", way: "person" }, async () => {
    await app.openFromLauncher();
    const control = '.window-behavior-toggle[data-key="snapToEdges"]';
    await app.person([{ action: "click", selector: '.sidebar-btn[data-tab="desktop-behavior"]' }, { action: "wait", selector: control, state: "visible", timeout: 15_000 }]);
    const before = await switched("snapToEdges");
    await locked(ini, async () => {
      await app.person([{ action: "check", selector: control, value: !before }]);
      await app.until(async () => (await status()).startsWith("That did not work, so the earlier setting is back."), "The page did not say that it did not work", 10_000);
      await app.until(async () => (await switched("snapToEdges")) === before, "The switch did not go back", 10_000);
    });
  });

  await app.test("A system service that refuses: a time zone that doesn't exist", { job: "date-time-zone", way: "failure" }, async () => {
    const before = await settings("locale"), zone = async () => (await app.rpc("SystemRpc.getTimezone")).timezone, now = await zone();
    await refused(() => save("locale", { ...before, timezone: "Mars/Olympus_Mons" }), "CLOCK_NOT_CHANGED");
    assert.deepEqual([(await settings("locale")).timezone, await zone()], [before.timezone, now]);
  });

  await app.test("The desktop's file again, for its size: the number of workspaces goes back", { job: "workspaces-grid", way: "failure" }, async () => {
    const before = await settings("workspaces");
    await locked(ini, () => refused(() => save("workspaces", { ...before, columns: before.columns === 3 ? 2 : 3 }), "DESKTOP_NOT_CHANGED"));
    assert.equal((await settings("workspaces")).columns, before.columns);
  });

  await app.test("The sound system refuses a device that doesn't exist", { job: "sound-output-device", way: "failure" }, async () => {
    const before = await settings("audio");
    await refused(() => save("audio", { ...before, defaultSinkId: 987654 }), "SOUND_NOT_CHANGED");
    assert.deepEqual(await settings("audio"), before);
  });

  await app.test("Other programs miss it: light and dark stay changed on the desktop", { job: "appearance-mode", way: "failure" }, async () => {
    const dconf = `${home}/.config/dconf`, { theme } = await settings("appearance"), other = theme === "dark" ? "light" : "dark";
    await stat(dconf);
    app.cleanup(() => app.rpc("OSConfigurationRpc.setAppearanceTheme", { mode: theme }));
    await locked(dconf, () => refused(() => app.rpc("OSConfigurationRpc.setAppearanceTheme", { mode: other }), "APPS_NOT_TOLD", true));
    assert.equal((await settings("appearance")).theme, other);
  });

  await app.test("A slow part: the answer comes in time, and the late failure is told", { job: "sound-output-volume", way: "failure" }, async () => {
    const before = await settings("audio"), user = ["--user", `--machine=${account[0]}@`];
    const told = async () => JSON.stringify(await app.rpc("NotificationRpc.list")).includes("settings-not-applied-audio");
    await during(["systemctl", ...user, "kill", "-s", "STOP", "pipewire.service"], ["systemctl", ...user, "kill", "-s", "CONT", "pipewire.service"], async () => {
      const started = Date.now(), answer = await save("audio", { ...before, volume: before.volume === 31 ? 32 : 31 });
      assert.deepEqual(answer, { ok: true, applied: "pending" });
      assert.ok(Date.now() - started < 9000, `The save waited ${Date.now() - started} ms`);
      await app.until(told, "No notification", 30_000);
    });
    assert.equal((await settings("audio")).volume, before.volume);
  });
} finally { await app.finish(); }
