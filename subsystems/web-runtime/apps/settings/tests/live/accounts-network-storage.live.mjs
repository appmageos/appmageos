// Settings, the account, network and storage pages: a phone line of our own is added, renamed, paused, set up and
// removed as a person does it and the Assistant's way, and what the pages show is compared with the system.
// The line's server is this computer, on a port nobody answers: nothing leaves the machine and no call is made.
// What an administrator has to allow, a real account, a radio or a storage server is "not run", with the reason.
// Run: just test-app-script <instance> <uid> settings/tests/live/accounts-network-storage.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const run = randomUUID().slice(0, 8);
const LINE = `Live test ${run}`, OTHER = `Live test ${run} B`, RENAMED = `Live test ${run} renamed`;

const accounts = async () => {
  const answer = await app.rpc("AccountRpc.listAccounts");
  return Array.isArray(answer) ? answer : answer.accounts;
};
const mine = async () => (await accounts()).filter((item) => item.label?.startsWith(`Live test ${run}`));
const line = async (label) => (await mine()).find((item) => item.label === label);
/** A page as a person opens it: a click in the list at the side. */
const clickPage = async (panelId) => {
  await app.person([{ action: "wait", selector: `[data-tab="${panelId}"]`, state: "visible" }, { action: "click", selector: `[data-tab="${panelId}"]` }]);
  return app.until(async () => {
    const { activePanel, loadState } = (await app.assistant("app.state.read", { id: "settings.state" })).value;
    return activePanel === panelId && loadState?.panelId === panelId && ["ready", "locked"].includes(loadState.phase) && loadState.phase;
  }, `The page ${panelId} did not open`);
};
const card = (id) => `.oa-card[data-account-id="${id}"]`;
const phoneCard = (id) => `.phone-settings-card[data-account="${id}"]`;
const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];

app.cleanup(async () => {
  for (const item of await mine()) await app.rpc("AccountRpc.removeAccount", { accountId: item.id });
  assert.equal((await mine()).length, 0, "The test lines are still there");
});

try {
  // ---- Add ----
  await app.test("A person adds a phone line with its form", { job: ["online-accounts-add", "online-accounts-list"], way: "person" }, async () => {
    await app.openFromLauncher();
    await clickPage("online-accounts");
    await app.person([
      { action: "wait", selector: "#btn-add-online-account, #btn-add-first-account", state: "visible" },
      { action: "click", selector: "#btn-add-online-account, #btn-add-first-account" },
      { action: "wait", selector: '.oa-provider-item[data-provider-id="sip-voip"][data-preset-id="custom"]', state: "visible" },
      { action: "click", selector: '.oa-provider-item[data-provider-id="sip-voip"][data-preset-id="custom"]' },
      { action: "wait", selector: "#account-label", state: "visible" },
      { action: "type", selector: "#account-label", value: LINE },
      { action: "type", selector: "#field-server", value: "127.0.0.1" },
      { action: "type", selector: "#field-username", value: "1001" },
      { action: "type", selector: "#field-password", value: randomUUID() },
      { action: "type", selector: "#field-port", value: "9" },
      { action: "click", selector: "#btn-submit-account" },
    ]);
    const added = await app.until(() => line(LINE), "The line is not in the list of accounts");
    await app.person([{ action: "wait", selector: card(added.id), state: "visible", timeout: 20_000 }]);
  });
  await app.test("The Assistant adds a line", { job: ["online-accounts-add", "online-accounts-list"], way: "assistant" }, async () => {
    await app.rpc("AccountRpc.addAccount", { providerId: "sip-voip", label: OTHER, username: "1002", config: { server: "127.0.0.1", port: 9 },
      credentials: { server: "127.0.0.1", port: 9, username: "1002", password: randomUUID() } });
    assert.ok(await line(OTHER));
  });
  await app.test("A line without a password is not added", { job: ["online-accounts-add", "online-accounts-list"], way: "failure" }, async () => {
    const before = (await mine()).length;
    await assert.rejects(app.rpc("AccountRpc.addAccount", { providerId: "sip-voip", label: `${LINE} no password`, credentials: { server: "127.0.0.1", username: "1003" } }));
    assert.equal((await mine()).length, before);
  });

  // ---- Change and pause ----
  await app.test("A person renames the line and pauses it", { job: ["online-accounts-change", "online-accounts-pause"], way: "person" }, async () => {
    const { id } = await line(LINE);
    await app.person([{ action: "click", selector: `${card(id)} .btn-configure-account` }, { action: "wait", selector: "#cfg-label", state: "visible" },
      { action: "type", selector: "#cfg-label", value: RENAMED }, { action: "click", selector: ".btn-save-config" }]);
    await app.until(() => line(RENAMED), "The new name was not kept");
    await app.person([{ action: "wait", selector: `${card(id)} .btn-toggle-pause[data-paused="false"]`, state: "visible" }, { action: "click", selector: `${card(id)} .btn-toggle-pause` }]);
    await app.until(async () => (await line(RENAMED)).paused === true, "The line was not paused");
  });
  await app.test("The Assistant renames a line and pauses it", { job: ["online-accounts-change", "online-accounts-pause"], way: "assistant" }, async () => {
    const { id } = await line(OTHER);
    await app.rpc("AccountRpc.updateAccount", { accountId: id, label: `${OTHER}2` });
    await app.rpc("AccountRpc.pauseAccount", { accountId: id });
    const now = (await mine()).find((item) => item.id === id);
    assert.equal(now.label, `${OTHER}2`);
    assert.equal(now.paused, true);
  });
  await app.test("An account that isn't there can't be changed or paused", { job: ["online-accounts-change", "online-accounts-pause"], way: "failure" }, async () => {
    const none = `acc_none_${run}`, before = JSON.stringify((await mine()).map(({ id, label, paused }) => ({ id, label, paused })));
    await assert.rejects(app.rpc("AccountRpc.updateAccount", { accountId: none, label: "x" }));
    await assert.rejects(app.rpc("AccountRpc.pauseAccount", { accountId: none }));
    assert.equal(JSON.stringify((await mine()).map(({ id, label, paused }) => ({ id, label, paused }))), before);
  });
  await app.test("Name and pause are still there after closing Settings", { job: ["online-accounts-add", "online-accounts-list", "online-accounts-change", "online-accounts-pause"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await clickPage("online-accounts");
    const { id, paused } = await line(RENAMED);
    assert.equal(paused, true);
    await app.person([{ action: "wait", selector: `${card(id)} .btn-toggle-pause[data-paused="true"]`, state: "visible" }]);
  });

  // ---- Resume ----
  await app.test("A person resumes the line", { job: "online-accounts-resume", way: "person" }, async () => {
    const { id } = await line(RENAMED);
    await app.person([{ action: "click", selector: `${card(id)} .btn-toggle-pause` }]);
    await app.until(async () => !(await line(RENAMED)).paused, "The line was not resumed");
  });
  await app.test("The Assistant resumes a line", { job: "online-accounts-resume", way: "assistant" }, async () => {
    const { id } = await line(`${OTHER}2`);
    await app.rpc("AccountRpc.resumeAccount", { accountId: id });
    assert.ok(!(await line(`${OTHER}2`)).paused);
  });
  await app.test("An account that isn't there can't be resumed", { job: "online-accounts-resume", way: "failure" }, () =>
    assert.rejects(app.rpc("AccountRpc.resumeAccount", { accountId: `acc_none_${run}` })));

  // ---- Phone ----
  const PHONE = ["phone-caller-id", "phone-voicemail", "phone-ring-time", "phone-ringtone", "phone-call-waiting", "phone-assistant-instructions"];
  await app.test("A person sets the line up on the page Phone", { job: PHONE, way: "person" }, async () => {
    const { id } = await line(RENAMED), at = (name) => `${phoneCard(id)} [name="${name}"]`;
    await clickPage("phone");
    await app.person([
      { action: "wait", selector: phoneCard(id), state: "visible" },
      { action: "type", selector: at("callerIdNumber"), value: "+12125551234" },
      { action: "type", selector: at("callerIdDisplayName"), value: "Test" },
      { action: "check", selector: at("voicemailEnabled"), value: true },
      { action: "type", selector: at("voicemailTarget"), value: "*97" },
      { action: "type", selector: at("ringTimeoutSeconds"), value: "45" },
      { action: "select", selector: at("ringtone"), value: "classic" },
      { action: "select", selector: at("callWaiting"), value: "disabled" },
      { action: "type", selector: at("agentIncomingInstructions"), value: "Take a message." },
      { action: "click", selector: `${phoneCard(id)} [data-phone-save]` },
    ]);
    const { config } = await app.until(async () => { const now = await line(RENAMED); return now.config?.ringTimeoutSeconds === 45 && now; }, "The page did not save");
    assert.deepEqual([config.callerIdNumber, config.callerIdDisplayName, config.voicemailEnabled, config.voicemailTarget, config.ringtone, config.callWaiting, config.agentIncomingInstructions],
      ["+12125551234", "Test", true, "*97", "classic", false, "Take a message."]);
  });
  await app.test("The Assistant sets a line up", { job: PHONE, way: "assistant" }, async () => {
    const { id } = await line(`${OTHER}2`);
    const config = { callerIdNumber: "+12125551235", callerIdDisplayName: "Other", voicemailEnabled: true, voicemailTarget: "*98", ringTimeoutSeconds: 50, ringtone: "classic", callWaiting: false, agentIncomingInstructions: "Say hello." };
    await app.rpc("AccountRpc.updateAccount", { accountId: id, config });
    const now = (await line(`${OTHER}2`)).config;
    for (const [key, value] of Object.entries(config)) assert.equal(now[key], value, key);
    assert.equal((await line(RENAMED)).config.ringTimeoutSeconds, 45, "the other line is untouched");
  });
  await app.test("A line that isn't there can't be set up", { job: PHONE, way: "failure" }, async () => {
    await assert.rejects(app.rpc("AccountRpc.updateAccount", { accountId: `acc_none_${run}`, config: { ringTimeoutSeconds: 20 } }));
    assert.equal((await line(RENAMED)).config.ringTimeoutSeconds, 45);
  });
  await app.test("The page Phone shows the kept settings after closing Settings", { job: [...PHONE, "online-accounts-resume"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await clickPage("phone");
    const { id, paused } = await line(RENAMED);
    assert.ok(!paused);
    await app.person([{ action: "wait", selector: phoneCard(id), state: "visible" }]);
    const value = await shown(`const c = document.querySelector(${JSON.stringify(phoneCard(id))}); return ["callerIdNumber", "ringTimeoutSeconds", "ringtone", "callWaiting"].map((name) => c.querySelector('[name="' + name + '"]').value);`);
    assert.deepEqual(value, ["+12125551234", "45", "classic", "disabled"]);
  });

  // ---- Remove ----
  await app.test("A person removes the line after the question", { job: "online-accounts-remove", way: "person" }, async () => {
    const { id } = await line(RENAMED);
    await clickPage("online-accounts");
    await app.person([{ action: "wait", selector: `${card(id)} .btn-card-delete-account`, state: "visible" }, { action: "click", selector: `${card(id)} .btn-card-delete-account` }]);
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }]);
    assert.ok(await line(RENAMED), "nothing is removed before the answer");
    await app.overlay([{ action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
    await app.until(async () => !(await line(RENAMED)), "The line was not removed");
  });
  await app.test("The Assistant removes a line", { job: "online-accounts-remove", way: "assistant" }, async () => {
    await app.rpc("AccountRpc.removeAccount", { accountId: (await line(`${OTHER}2`)).id });
    assert.equal((await mine()).length, 0);
  });
  await app.test("Removing an account that isn't there leaves the others", { job: "online-accounts-remove", way: "failure" }, async () => {
    const before = (await accounts()).length;
    await app.rpc("AccountRpc.removeAccount", { accountId: `acc_none_${run}` }).catch(() => {});
    assert.equal((await accounts()).length, before);
  });
  await app.test("Removed lines don't come back after closing Settings", { job: "online-accounts-remove", way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await clickPage("online-accounts");
    assert.equal((await mine()).length, 0);
    assert.equal(await shown(`return document.body.textContent.includes(${JSON.stringify(`Live test ${run}`)});`), false);
  });

  // ---- What the pages show ----
  const adapters = async () => (await readdir("/sys/class/net")).filter((name) => /^(en|eth)/u.test(name)).sort();
  await app.test("The page Network names the wired adapters of this computer", { job: "network-list", way: "person" }, async () => {
    await clickPage("network");
    const names = await adapters();
    await app.until(() => shown(`return ${JSON.stringify(names)}.every((name) => document.body.textContent.includes(name));`), `The page does not name ${names.join(", ")}`);
  });
  await app.test("The Assistant reads the same adapters", { job: "network-list", way: "assistant" }, async () => {
    const seen = (await app.rpc("SystemRpc.getNetworkInterfaces")).map((item) => item.name);
    for (const name of await adapters()) assert.ok(seen.includes(name), name);
  });
  const READS = { updates: "updates-history", printers: "printers-list", "cloud-drives": "cloud-drives-list", sync: "sync-list", backup: "backup-list", "connected-devices": "connected-devices-list", mesh: "mesh-status", "appmage-account": "appmage-account-status" };
  const RPCS = { updates: "UpdateRpc.getHistory", printers: "SystemRpc.getPrinters", "cloud-drives": "StorageRpc.listDrives", sync: "StorageRpc.listSyncPolicies", backup: "StorageRpc.listBackups", "connected-devices": "DeviceTrustRpc.list", mesh: "MeshRpc.status", "appmage-account": "AppMageAccountRpc.status" };
  for (const [panelId, job] of Object.entries(READS)) {
    await app.test(`The page ${panelId} opens with its contents`, { job, way: "person" }, async () => {
      assert.equal(await clickPage(panelId), "ready");
    });
    await app.test(`The Assistant reads what the page ${panelId} shows`, { job, way: "assistant" }, () => app.rpc(RPCS[panelId]));
  }

  // The server address was the page Portal Connection; a saved task may still open it by that id.
  await app.test("The server address is a closed row of the AppMage Account page", { job: "appmage-account-server-address", way: "person" }, async () => {
    await clickPage("wifi");
    await clickPage("appmage-account");
    const { portalUrl } = await app.rpc("SupernetRpc.getStatus");
    await app.until(() => shown(`const row = document.querySelector('[data-testid="server-address-card"]'); return Boolean(row) && !row.classList.contains("expanded") && row.textContent.includes(${JSON.stringify(portalUrl)});`), "The row is missing, open, or shows another address");
  });
  await app.test("The old page id opens the page with that row open", { job: "appmage-account-server-address", way: "assistant" }, async () => {
    await clickPage("wifi");
    await app.assistant("settings.panel.open", { panelId: "portal-connection" });
    await app.until(() => shown(`return Boolean(document.querySelector('[data-testid="server-address-card"].expanded'));`), "The row is not open");
    assert.equal(await shown(`return document.querySelector('[data-address-act="save"]').disabled;`), true, "locked without an administrator");
  });
  await app.test("The server address isn't changed without an administrator", { job: "appmage-account-change-server-address", way: "failure" }, async () => {
    const { portalUrl } = await app.rpc("SupernetRpc.getStatus");
    await assert.rejects(app.rpc("SupernetRpc.setPortalUrl", { url: portalUrl }));
    assert.equal((await app.rpc("SupernetRpc.getStatus")).portalUrl, portalUrl);
  });

  // ---- Refused without an administrator: the value that is there already, so nothing changes even if it were let through ----
  const before = await app.rpc("UpdateRpc.getPreferences").then((answer) => answer.preferences, () => null);
  await app.test("The update settings aren't changed without an administrator", { job: "updates-prefer-notify", way: "failure" }, async () => {
    assert.equal(typeof before?.notifyAvailable, "boolean");
    await assert.rejects(app.rpc("UpdateRpc.setPreferences", { notifyAvailable: before.notifyAvailable }));
    assert.deepEqual((await app.rpc("UpdateRpc.getPreferences")).preferences, before);
  });

  const ADMIN = "An administrator types the password; a script never does";
  app.notRun("The settings of updates", { job: ["updates-prefer-check", "updates-prefer-notify", "updates-prefer-download", "updates-prefer-metered", "updates-prefer-restart", "updates-download", "updates-cancel", "updates-restart"], way: "person" }, ADMIN);
  app.notRun("Add and remove a printer", { job: ["printers-add", "printers-remove"], way: "person" }, "An administrator approves it with a password; tried by login-and-users.live.mjs");
  app.notRun("Mesh on, off and leave", { job: ["mesh-turn-on-off", "mesh-leave"], way: "person" }, `${ADMIN}, and it needs an account`);
  app.notRun("Wi-Fi", { job: ["wifi-list", "wifi-turn-on-off", "wifi-join", "wifi-join-hidden", "wifi-disconnect", "wifi-automatic", "wifi-forget"], way: "person" }, "Needs a Wi-Fi adapter and a network of our own");
  app.notRun("Bluetooth", { job: ["bluetooth-turn-on-off", "bluetooth-search", "bluetooth-search-stop", "bluetooth-pair", "bluetooth-connect", "bluetooth-disconnect", "bluetooth-forget"], way: "person" }, "Needs a Bluetooth adapter and a device");
  app.notRun("Cloud drives, synced folders and backups", { job: ["cloud-drives-create", "cloud-drives-turn-on-off", "cloud-drives-refresh", "cloud-drives-access", "cloud-drives-open", "cloud-drives-remove", "sync-create", "sync-now", "sync-turn-on-off", "sync-repair", "sync-remove", "backup-create", "backup-run", "backup-fetch-restore", "backup-remove"], way: "person" }, "Needs a storage server of our own with TLS");
  app.notRun("The AppMage account and syncing", { job: ["appmage-account-sign-in", "appmage-account-sign-out", "appmage-account-sync-now"], way: "person" }, "Needs an account of the portal");
  app.notRun("Paired devices", { job: ["connected-devices-rename", "connected-devices-forget"], way: "person" }, "Needs a paired device");
} finally {
  await app.finish();
}
