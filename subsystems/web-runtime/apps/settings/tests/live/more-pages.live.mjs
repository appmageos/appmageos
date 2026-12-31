// Settings, what no other script does yet: the Assistant's background model, its question before administrator commands, a permission
// profile, the avatar and what it can be asked to show, what sites and devices may do, a remembered choice of app, an own theme.
// Everything is put back, and read from what the system stores. What this computer can't show is named with its reason.
// Run: just test-app-script <instance> <uid> settings/tests/live/more-pages.live.mjs [case]
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const [, , uid, only] = process.argv;
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), rest = (ms) => ({ action: "sleep", ms });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 20_000 }), type = (selector, value) => ({ action: "type", selector, value });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const page = (id) => app.person([click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(1500)]);
const section = async (name) => { if (await ev(`return Boolean(document.querySelector('.settings-accordion-group[data-section="${name}"]:not(.expanded)'));`)) await app.person([click(`.settings-accordion-group[data-section="${name}"] .settings-accordion-title`), rest(700)]); };
const same = (read, wanted, what) => app.until(async () => JSON.stringify(await read()) === JSON.stringify(wanted), what, 20_000);
const answer = (yes) => app.overlay([wait(".oud-message"), rest(400), click(`.oud-actions button:${yes ? "last" : "first"}-child`)]);
const agent = () => app.rpc("AiAgentRpc.getAgentSettings", {}), trust = () => app.rpc("DeviceTrustRpc.list", {});

const CASES = [], add = (id, tab, name, job, run) => CASES.push({ id, tab, name, job, run });
add("password", "ai-agent", "The Assistant asks for the password each time, and not", ["ai-agent-ask-password", "ai-agent-ask-password-less"], async () => {
  const before = (await agent()).privileged?.askEveryTime === true;
  await section("primary-assistant");
  for (const value of [!before, before]) { await app.person([{ action: "check", selector: "#aia-privileged-every-time", value }]); await same(async () => (await agent()).privileged?.askEveryTime === true, value, "It is not stored"); }
});
add("background", "ai-agent", "Another model for work in the background", "ai-agent-background-model", async () => {
  const read = async () => (await agent()).backgroundModel?.model ?? null, before = await read(), pick = (model) => app.person([click("#aia-background-model .amp-trigger"), wait(".amp-pop:not([hidden]) .amp-pick"), rest(400), click(`.amp-pop:not([hidden]) .amp-pick[data-model=${JSON.stringify(model)}]`), rest(500)]);
  await section("primary-assistant");
  await app.person([click("#aia-background-model .amp-trigger"), wait(".amp-pop:not([hidden]) .amp-pick")]);
  const all = await ev('return [...document.querySelectorAll(".amp-pop:not([hidden]) .amp-pick:not(:disabled)")].map((e) => e.dataset.model).filter(Boolean);');
  await app.person([click("#aia-background-model .amp-trigger"), rest(300)]);
  const other = all.find((id) => id !== before); if (!other) return app.notHere("No second model can be chosen on this computer");
  if (before && !all.includes(before)) return app.notHere("The model that is chosen now could not be chosen again");
  await pick(other); await same(read, other, "The other model is not stored");
  await pick(before ?? ""); await same(read, before, "The first model did not come back");
});
add("profile", "ai-agent", "An own permission profile: copied, changed, saved, deleted", "ai-agent-profile-save", async () => {
  const list = async () => (await app.rpc("AiAgentRpc.listPermissionProfiles", {})).profiles, before = (await list()).map((one) => one.id).sort(), NAME = `Live test ${Date.now() % 10000}`;
  await section("assistant-permissions");
  await app.person([click('.aia-profile-card [data-act="duplicate"]'), wait(".aia-profile-editor .aia-editor-name"), { action: "clear", selector: ".aia-editor-name" }, type(".aia-editor-name", NAME), { action: "select", selector: '.aia-profile-editor [data-risk="read"]', value: "ask" }, click('.aia-profile-editor [data-act="save"]'), wait(".aia-profile-editor", "absent")]);
  const made = await app.until(async () => (await list()).find((one) => one.name === NAME), "The profile is not saved", 20_000);
  assert.equal(made.riskDefaults.read, "ask");
  await app.person([click(`.aia-profile-card[data-profile=${JSON.stringify(made.id)}] [data-act="delete"]`)]); await answer(true);
  await same(async () => (await list()).map((one) => one.id).sort(), before, "The profile is still there");
});
add("avatar", "ai-agent", "The avatar off and on, and what it is asked to show", ["ai-agent-avatar", "avatar-show-hide"], async () => {
  const read = async () => (await agent()).avatar?.enabled === true, before = await read();
  await section("avatar-companion");
  if (await ev('return document.querySelector("#aia-avatar-enabled").disabled;')) return app.notHere("No model can speak for the avatar on this computer");
  for (const value of [!before, before]) { await app.person([{ action: "check", selector: "#aia-avatar-enabled", value }]); await same(read, value, "It is not stored"); await app.person([rest(2500)]); }
});
add("motion", "avatar", "A motion and an expression reach the avatar on the desktop", ["avatar-try-motion", "avatar-try-expression"], async () => {
  const over = async (code) => (await app.look("shell:system_overlay", [{ action: "eval", code }]))[0];
  assert.equal(await over('const one = Object.values(app.layoutEngine.componentManager.componentInstances).find((c) => c?.avatarLayer)?.avatarLayer; if (!one?.socket) return false; window.__live = []; window.__heard = (data) => window.__live.push([data.action, data.gesture || data.emotion || data.params?.gesture || data.params?.emotion]); one.socket.on("agent:avatar-control", window.__heard); return true;'), true, "The desktop has no avatar part");
  try {
    const [gesture, emotion] = await ev('return [document.querySelector(".av-motion-card").dataset.gesture, document.querySelector(".av-emotion-badge").dataset.emotion];');
    await app.person([click(".av-motion-card"), rest(1500), click(".av-emotion-badge"), rest(1500)]);
    assert.deepEqual(JSON.parse(await over("return JSON.stringify(window.__live);")), [["gesture", gesture], ["emotion", emotion]]);
  } finally { await over('Object.values(app.layoutEngine.componentManager.componentInstances).find((c) => c?.avatarLayer).avatarLayer.socket.off("agent:avatar-control", window.__heard); return true;');  // An avatar that is off comes for what it is asked to show, and stays: away with it again.
    const { avatar } = await agent(); if (!avatar?.enabled) await app.rpc("AiAgentRpc.saveAgentSettings", { settings: { avatar } }); }
});
add("sites", "app-permissions", "A site's answer is taken back", "app-permissions-sites", async () => {
  const SITE = "https://live-test.invalid", KEY = "appmage.browser.permissions", has = () => ev(`return Boolean(JSON.parse(localStorage.getItem("${KEY}") || "{}")["${SITE}"]);`), rest0 = () => ev(`const all = JSON.parse(localStorage.getItem("${KEY}") || "{}"); delete all["${SITE}"]; return JSON.stringify(all);`), before = await rest0();
  await ev(`const all = JSON.parse(localStorage.getItem("${KEY}") || "{}"); all["${SITE}"] = { camera: false }; localStorage.setItem("${KEY}", JSON.stringify(all)); return true;`); // the answer to a site's question, as the Browser keeps it
  await page("appearance"); await page("app-permissions");
  await app.person([click(`.site-permissions-row[data-origin="${SITE}"] button`), wait(`.site-permissions-row[data-origin="${SITE}"]`, "absent")]);
  assert.equal(await has(), false); assert.equal(await rest0(), before);
});
add("policy", "connected-devices", "Who is asked about when a new device connects", "connected-devices-new-device-policy", async () => {
  const before = (await trust()).policy; if (before !== "ask") return app.notHere("Its owner chose something else than asking; that stays as it is");
  await app.person([click('input[name="cd-policy"][value="my-logins"]')]); await answer(false); assert.equal((await trust()).policy, "ask", "Cancel changed it");
  await app.person([rest(600), click('input[name="cd-policy"][value="my-logins"]')]); await answer(true);
  try { await same(async () => (await trust()).policy, "my-logins", "It is not stored"); } finally { await app.person([rest(800), click('input[name="cd-policy"][value="ask"]')]).catch(() => {}); }
  await same(async () => (await trust()).policy, "ask", "It is not back at asking");
});
add("unknown", "connected-devices", "Devices that can't be recognised are refused, and asked about again", "connected-devices-unrecognised", async () => {
  const read = async () => (await trust()).unrecognised || "ask", before = await read(); if (before === "allow") return app.notHere("Its owner allows them; that stays as it is");
  for (const value of [before === "off" ? "ask" : "off", before]) { await app.person([click(`input[data-unrecognised][value="${value}"]`), rest(500)]); await same(read, value, "It is not stored"); }
});
add("device", "connected-devices", "One paired device may no longer use something, and again", "connected-devices-permissions", async () => {
  const first = await ev('const e = document.querySelector("input[data-use]:checked"); return e && [e.dataset.id, e.dataset.use, e.value];'); if (!first) return app.notHere("No device is paired");
  const [id, use, before] = first, read = async () => (await trust()).devices.find((one) => one.deviceId === id).permissions[use];
  for (const value of [before === "off" ? "ask" : "off", before]) { await app.person([click(`input[data-use="${use}"][data-id=${JSON.stringify(id)}][value="${value}"]`), rest(500)]); await same(read, value, "It is not stored"); }
});
add("choice", "default-apps", "A remembered app for a kind of file is forgotten", "default-apps-reset", async () => {
  const MIME = "application/x-appmage-live-test", read = () => app.rpc("OSConfigurationRpc.getSettings", { name: "desktop.associations" }), before = await read();
  app.cleanup(async () => { if (JSON.stringify(await read()) !== JSON.stringify(before)) await app.rpc("OSConfigurationRpc.saveSettings", { name: "desktop.associations", settings: before }); });
  await app.rpc("OSConfigurationRpc.saveSettings", { name: "desktop.associations", settings: { ...before, [MIME]: "org.appmage.TextEditor" } });
  await page("appearance"); await page("default-apps");
  await app.person([click(`.btn-forget-assoc[data-mime="${MIME}"]`), wait(`.btn-forget-assoc[data-mime="${MIME}"]`, "absent")]);
  await same(async () => MIME in (await read()), false, "The choice is still stored");
});

// The same by command.
const BY_COMMAND = [
  ["An own permission profile: copied, changed, chosen, deleted", ["ai-agent-profile-copy", "ai-agent-profile-save", "ai-agent-profile-default", "ai-agent-profile-delete"], async () => {
    const all = () => app.rpc("AiAgentRpc.listPermissionProfiles", {}), before = await all(), newId = `live-test-${Date.now()}`;
    app.cleanup(async () => { if ((await all()).defaultId !== before.defaultId) await app.rpc("AiAgentRpc.setDefaultPermissionProfile", { id: before.defaultId }); });
    await app.rpc("AiAgentRpc.duplicatePermissionProfile", { id: before.defaultId, newId, name: "Live test" });
    try {
      const mine = async () => (await all()).profiles.find((one) => one.id === newId), copy = await mine();
      await app.rpc("AiAgentRpc.savePermissionProfile", { profile: { ...copy, riskDefaults: { ...copy.riskDefaults, read: "ask" } } }); assert.equal((await mine()).riskDefaults.read, "ask");
      await app.rpc("AiAgentRpc.setDefaultPermissionProfile", { id: newId }); assert.equal((await all()).defaultId, newId);
      await app.rpc("AiAgentRpc.setDefaultPermissionProfile", { id: before.defaultId });
    } finally { await app.rpc("AiAgentRpc.deletePermissionProfile", { id: newId }); }
    assert.deepEqual(await all(), before);
  }],
  ["The avatar comes, moves, shows a feeling and goes", ["avatar-show-hide", "avatar-try-motion", "avatar-try-expression"], async () => {
    const { avatar } = await agent();
    try {
      for (const what of [{ action: "show" }, { action: "gesture", gesture: "wave" }, { action: "emotion", emotion: "happy" }, { action: "hide" }]) await app.rpc("AiAgentRpc.controlAvatar", { ...what, wait: true, timeoutMs: 30_000 });
      const [visible] = await app.look("shell:system_overlay", [{ action: "eval", code: "return Object.values(app.layoutEngine.componentManager.componentInstances).find((c) => c?.avatarLayer).avatarLayer.controller?.getState?.()?.visible ?? false;" }]);
      assert.equal(visible, false, "It is still there");
    } finally { await app.rpc("AiAgentRpc.saveAgentSettings", { settings: { avatar } }); }
  }],
  ["Devices: who is asked about, unknown ones, and one device", ["connected-devices-new-device-policy", "connected-devices-unrecognised", "connected-devices-permissions"], async () => {
    const before = await trust(), device = before.devices.find((one) => one.permissions), back = async () => {
      await app.rpc("DeviceTrustRpc.setPolicy", { policy: before.policy }); await app.rpc("DeviceTrustRpc.setUnrecognised", { setting: before.unrecognised || "ask" });
      if (device) for (const [use, setting] of Object.entries(device.permissions)) await app.rpc("DeviceTrustRpc.setPermission", { deviceId: device.deviceId, use, setting });
    };
    if (before.policy !== "ask" || before.unrecognised === "allow" || !device) app.notHere("Its owner chose something else than asking, or no device is paired; that stays as it is");
    try {
      const [use, was] = Object.entries(device.permissions)[0], other = was === "off" ? "ask" : "off";
      await app.rpc("DeviceTrustRpc.setUnrecognised", { setting: "off" }); await app.rpc("DeviceTrustRpc.setPermission", { deviceId: device.deviceId, use, setting: other });
      const now = await trust(); assert.equal(now.unrecognised, "off"); assert.equal(now.devices.find((one) => one.deviceId === device.deviceId).permissions[use], other);
      await app.rpc("DeviceTrustRpc.setPolicy", { policy: "my-logins" }); assert.equal((await trust()).policy, "my-logins");
    } finally { await back(); }
    const after = await trust(); assert.deepEqual([after.policy, after.unrecognised, after.devices.map((one) => one.permissions)], [before.policy, before.unrecognised, before.devices.map((one) => one.permissions)]);
  }],
];

const NOT_HERE = [
  ["The running and paused work", "ai-agent-work", "Settings shows only whether there is any; the list is in the Assistant's own app"],
  ["Hear the avatar's voice", "avatar-try-voice", "It speaks with the paid voice service"],
  ["The model that answers in auto mode", "ai-agent-reviewer", "It decides what the person's Assistant may do; that stays as its owner chose it"],
  ["Sync between the person's computers", ["appmage-account-sync-turn-on-off", "appmage-account-sync-choose-kinds", "appmage-account-sync-choose-settings", "appmage-account-sync-choose-automatic", "appmage-account-sync-install-apps", "appmage-account-sync-list-computers"], "Would change the person's other computers; needs a test account and a second computer"],
  ["Another sign-in of the account, another portal, the mesh again", ["appmage-account-use-login", "portal-connection-change-address", "mesh-retry-connection"], "Would take this computer off the person's account"],
  ["Backups", ["backup-prepare", "backup-turn-on-off", "backup-read-snapshots", "backup-check", "backup-clean-up", "backup-browse", "backup-browse-close", "backup-put-back", "cloud-drives-remove-and-lose"], "Needs a storage server of our own with TLS"],
  ["Accounts that are missing", "online-accounts-nothing-missing", "The button only comes when accounts are missing after a sync"],
  ["Calls by the Assistant", ["phone-assistant-calls", "phone-assistant-answers"], "Changes the person's own phone line"],
  ["What an installed app may do", ["app-permissions-change", "app-permissions-change-take-back", "app-permissions-forget-file", "startup-window-options"], "No app from outside is installed on this computer"],
  ["Printers", ["printers-default", "printers-test-page"], "A printer is added with an administrator's password, which a script never types"],
  ["Stop a scan", "security-scan-cancel", "The page opens only with an administrator's password, which a script never types"],
  ["The photo on the sign-in screen", ["my-account-sign-in-photo", "my-account-sign-in-photo-remove"], "The person's own picture would be replaced"],
  ["Delete a theme", "appearance-delete-theme", "Only a theme the person installed can be deleted, and none is"],
];
try {
  if (!only) for (const [name, job, why] of NOT_HERE) app.notRun(name, { job, way: "person" }, why);
  let first = true;
  for (const { tab, name, job, run } of CASES.filter((one) => !only || one.id === only)) {
    if (first) { await app.openFromLauncher(); first = false; }
    await app.test(name, { job, way: "person" }, async () => { await page(tab); await run(); });
  }
  if (!only) {
    for (const [name, job, run] of BY_COMMAND) await app.test(`By command: ${name[0].toLowerCase()}${name.slice(1)}`, { job, way: "assistant" }, run);
    await app.close(); await app.openFromLauncher();
    for (const { tab, name, job, run } of CASES) await app.test(`After closing Settings: ${name[0].toLowerCase()}${name.slice(1)}`, { job, way: "reopen" }, async () => { await page(tab); await run(); });
  }
} finally { await app.finish(); }
