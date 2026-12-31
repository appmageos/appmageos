// Settings, what a person sees and does once it is unlocked and no other script tries: how the disk is protected, what is in
// quarantine, a check that is cancelled, whether remote login is on, updates on a metered connection, and the lock itself.
// No password is seen here: the runner answers the system's window (APPMAGE_LIVE_PASSWORD=1), or a person does. Remote login is
// only looked at, and the recovery key is never shown.
// Run: APPMAGE_LIVE_PASSWORD=1 just test-app-script <instance> <uid> settings/tests/live/with-password.live.mjs
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { LiveApp } from "./live-app.mjs";
import { noQuestions, said, steps } from "../helpers/administrator-steps.js";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const { shown, click, page, unlock, passwordFor } = steps(app);
const state = async () => (await app.assistant("app.state.read", { id: "settings.state" })).value;
const locked = (wanted) => app.until(async () => (await state()).isElevated === !wanted, `Settings is ${wanted ? "still unlocked" : "not unlocked"}`, 100_000);
const text = (selector) => shown(`return document.querySelector(${JSON.stringify(selector)})?.innerText.trim() ?? null;`);
const wishes = async () => {
  const { preferences } = await app.rpc("UpdateRpc.getPreferences");
  assert.equal(typeof preferences?.downloadAutomatically, "boolean", "The choices about updates can't be read");
  return preferences;
};
await noQuestions(app);
app.cleanup(() => noQuestions(app));

try {
  await app.pastWelcome();
  await app.test("A person sees how this computer's disk is protected", { job: "security-disk-protection", way: "person" }, async () => {
    await app.openFromLauncher();
    await unlock("security");
    const { encrypted } = await app.rpc("DiskProtectionRpc.getStatus");
    assert.equal(await shown('return document.querySelector("#sec-disk-protection")?.dataset.encrypted;'), String(encrypted === true));
    assert.ok(await text(".sec-disk-status"), "The page says nothing about it");
  });
  await app.test("A person sees what is in quarantine", { job: "security-quarantine-list", way: "person" }, async () => {
    const answer = await app.rpc("SecurityRpc.listEvents"), events = Array.isArray(answer) ? answer : answer.events;
    assert.ok(Array.isArray(events), "The list can't be read");
    assert.equal(parseInt(await text("#sec-quarantine-count"), 10), events.length);
    if (!events.length) assert.match(await text("#sec-quarantine-list-container"), /Nothing is in quarantine/u);
  });
  await app.test("A person cancels a running check", { job: "security-scan-cancel", way: "person" }, async () => {
    await click("#btn-open-scan-dialog");
    // Large enough to still run when the button is pressed; files are only read.
    await app.person([{ action: "click", selector: "#radio-custom-scan" }, { action: "type", selector: "#input-custom-scan-path", value: "/usr/share" }, { action: "click", selector: "#btn-start-scan" }]);
    const running = async () => (await app.rpc("TaskRunnerRpc.listTasks")).filter((one) => one.type === "security-scan" && one.status === "running");
    await app.until(async () => (await running()).length, "No check runs");
    await click("#btn-cancel-active-scan");
    await app.until(async () => !(await running()).length, "The check goes on", 60_000);
    assert.equal(await shown('return document.querySelector("#sec-active-scan-banner").getClientRects().length;'), 0, "The page still shows it running");
  });
  await app.test("A person sees whether remote login is on", { job: "firewall-remote-login-status", way: "person" }, async () => {
    assert.equal(await page("firewall"), "ready");
    const enabled = (await said("systemctl", "is-enabled", "sshd.service"))?.trim() === "enabled";
    assert.equal(await shown('return document.querySelector("#fw-remote-login-toggle-group .active")?.dataset.val;'), String(enabled));
  });
  await app.test("A person allows downloads on a metered connection, and not", { job: "updates-prefer-metered", way: "person" }, async () => {
    // The choice shows only while updates are fetched by themselves: elsewhere than on a development image that could fetch one.
    if (!await access("/usr/lib/appmage/development-mode").then(() => true, () => false)) app.notHere("Turning on automatic downloads could fetch an update here");
    assert.equal(await page("updates"), "ready");
    const before = await wishes();
    const set = async (key, field, value) => {
      if (Boolean((await wishes())[field]) === value) return;
      await click(`[data-pref="${key}"]`);
      await app.until(async () => Boolean((await wishes())[field]) === value, `${field} is not ${value}`);
      await app.until(() => shown(`return document.querySelector('[data-pref="${key}"]')?.checked === ${value};`), "The switch shows something else");
    };
    const was = Boolean(before.downloadOverMetered);
    try {
      await set("download", "downloadAutomatically", true);
      for (const value of [!was, was]) await set("metered", "downloadOverMetered", value);
    } finally { await set("download", "downloadAutomatically", Boolean(before.downloadAutomatically)); }
    assert.deepEqual([(await wishes()).downloadAutomatically, (await wishes()).downloadOverMetered].map(Boolean), [before.downloadAutomatically, before.downloadOverMetered].map(Boolean));
  });

  const menu = async () => { await click(".oas-menu-button"); await app.overlay([{ action: "click", selector: '.os-context-menu [data-i18n="Toggle Admin Mode"]' }]); };
  const lock = () => click('[data-tb-item="settings.admin"] button');
  for (const [name, job, press] of [["from the app's menu", "menu-administrator-lock", menu], ["with the lock in the title bar", "administrator-lock", lock]]) {
    await app.test(`A person locks Settings and unlocks it again ${name}`, { job, way: "person" }, async () => {
      if (!(await state()).isElevated) await unlock("security");
      await press();
      await locked(true);
      await click('.sidebar-btn[data-tab="security"]');
      await app.until(() => shown('return Boolean(document.querySelector("#btn-tab-unlock")?.getClientRects().length);'), "The page is not locked");
      passwordFor(`Settings, ${name}`);
      await press();
      await locked(false);
    });
  }
  await app.test("Where the password is changed is opened and pointed at, and nothing is done", { job: "person-step-start", way: "assistant" }, async () => {
    await app.assistant("settings.person-step.start", { step: "my-password" });
    const now = await state();
    assert.equal(now.activePanel, "my-account");
    assert.equal(now.personStep?.step, "my-password");
    assert.equal(await shown('return document.querySelector("#input-current-password").value;'), "");
  });
  await app.test("After closing Settings it is locked again", { job: ["administrator-lock", "menu-administrator-lock"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    assert.equal((await state()).isElevated, false);
  });
} finally { await app.finish(); }
