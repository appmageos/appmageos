// Settings, the pages AI Agent, Avatar, Security, Firewall, Hardware and About: the avatar's size and the
// Assistant's name are changed as a person does it and the Assistant's way, and are put back at the end. What an
// administrator has to allow, a model of several gigabytes or an AI account is "not run", with the reason.
// Run: just test-app-script <instance> <uid> settings/tests/live/assistant-security.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const settings = () => app.rpc("AiAgentRpc.getAgentSettings");
/** What the desktop is told: the settings group every surface listens to. */
const told = () => app.rpc("OSConfigurationRpc.getSettings", { name: "ai" });
const save = (change) => app.rpc("AiAgentRpc.saveAgentSettings", { settings: change });
const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];
/** A page as a person opens it: a click in the list at the side. */
const clickPage = async (panelId) => {
  await app.person([{ action: "wait", selector: `[data-tab="${panelId}"]`, state: "visible" }, { action: "click", selector: `[data-tab="${panelId}"]` }]);
  return app.until(async () => {
    const { activePanel, loadState } = (await app.assistant("app.state.read", { id: "settings.state" })).value;
    return activePanel === panelId && loadState?.panelId === panelId && ["ready", "locked"].includes(loadState.phase) && loadState.phase;
  }, `The page ${panelId} did not open`);
};
const reopen = async (panelId) => { await app.close(); await app.openFromLauncher(); await clickPage(panelId); };

const before = await settings();
const NAME = `Live ${randomUUID().slice(0, 6)}`;
const [SIZE, OTHER] = ["standard", "large", "mini"].filter((id) => id !== before.avatar?.sizeId);
app.cleanup(async () => {
  await save({ name: before.name, avatar: { sizeId: before.avatar?.sizeId, soundEnabled: before.avatar?.soundEnabled } });
  const after = await settings();
  assert.deepEqual([after.name, after.avatar?.sizeId], [before.name, before.avatar?.sizeId], "The name or the size was not put back");
});

try {
  // ---- Avatar ----
  await app.test("A person chooses the avatar's size", { job: "avatar-size", way: "person" }, async () => {
    await app.openFromLauncher();
    await clickPage("avatar");
    await app.person([{ action: "wait", selector: "#av-size", state: "visible" }, { action: "select", selector: "#av-size", value: SIZE }]);
    await app.until(async () => (await settings()).avatar.sizeId === SIZE, "The size was not kept");
    assert.equal((await told()).avatar.sizeId, SIZE);
  });
  await app.test("The size is still there after a change on the page AI Agent and after closing Settings", { job: "avatar-size", way: "reopen" }, async () => {
    await save({ name: before.name });
    await reopen("avatar");
    assert.equal(await shown('return document.querySelector("#av-size").value;'), SIZE);
    assert.equal((await told()).avatar.sizeId, SIZE);
  });
  await app.test("The Assistant changes the size and leaves the rest of the avatar", { job: "avatar-size", way: "assistant" }, async () => {
    const { avatar } = await settings();
    await save({ avatar: { sizeId: OTHER } });
    assert.deepEqual((await settings()).avatar, { ...avatar, sizeId: OTHER });
  });
  await app.test("A change that is no settings at all is refused, and nothing changes", { job: ["avatar-size", "ai-agent-name"], way: "failure" }, async () => {
    const now = await settings();
    await assert.rejects(app.rpc("AiAgentRpc.saveAgentSettings", { settings: "x" }));
    const after = await settings();
    assert.deepEqual([after.name, after.avatar], [now.name, now.avatar]);
  });

  // ---- AI Agent ----
  await app.test("A person gives the Assistant a name", { job: "ai-agent-name", way: "person" }, async () => {
    await clickPage("ai-agent");
    // Without a provider the Assistant's card is closed.
    await app.person([{ action: "wait", selector: "#aia-provider-badge", state: "visible" }, { action: "eval", code: 'if (!document.querySelector("#aia-name").getClientRects().length) document.querySelector(".settings-accordion-header:has(#aia-provider-badge)").click(); return true;' }]);
    await app.person([{ action: "wait", selector: "#aia-name", state: "visible" }, { action: "type", selector: "#aia-name", value: NAME }, { action: "eval", code: 'document.querySelector("#aia-name").blur(); return true;' }]);
    await app.until(async () => (await settings()).name === NAME, "The name was not kept");
  });
  await app.test("The name is still there after closing Settings", { job: "ai-agent-name", way: "reopen" }, async () => {
    await reopen("ai-agent");
    assert.equal(await shown('return document.querySelector("#aia-name").value;'), NAME);
  });
  await app.test("The Assistant changes its name", { job: "ai-agent-name", way: "assistant" }, async () => {
    await save({ name: `${NAME} B` });
    assert.equal((await settings()).name, `${NAME} B`);
  });

  // ---- What the pages show ----
  const READS = {
    "ai-models": ["ai-models-list", "LocalModelsRpc.list"], security: ["security-status", "SecurityRpc.getStatus"], firewall: ["firewall-status", "FirewallRpc.getPolicy"],
    hardware: ["hardware-list", "SystemRpc.getHardwareInventory"], about: ["about-system", "SystemRpc.getSystemInfo"],
  };
  for (const [panelId, [job, method]] of Object.entries(READS)) {
    const phase = await clickPage(panelId).catch((error) => error.message);
    if (phase === "locked") app.notRun(`The page ${panelId} opens with its contents`, { job, way: "person" }, "An administrator unlocks Settings first");
    else await app.test(`The page ${panelId} opens with its contents`, { job, way: "person" }, async () => assert.equal(phase, "ready"));
    await app.test(`The Assistant reads what the page ${panelId} shows`, { job, way: "assistant" }, () => app.rpc(method));
  }
  await app.test("The page About names this computer's kernel", { job: "about-system", way: "reopen" }, async () => {
    await reopen("about");
    await app.until(() => shown(`return document.body.textContent.includes(${JSON.stringify(os.release())});`), "The page does not name the running kernel");
  });

  // ---- Refused without an administrator: a record that isn't there, so nothing changes even if it were let through ----
  await app.test("Quarantine isn't touched without an administrator", { job: ["security-quarantine-delete", "security-quarantine-release"], way: "failure" }, async () => {
    const list = JSON.stringify(await app.rpc("SecurityRpc.listEvents"));
    for (const method of ["SecurityRpc.deleteEvent", "SecurityRpc.releaseEvent"]) await assert.rejects(app.rpc(method, { eventId: randomUUID() }), method);
    assert.equal(JSON.stringify(await app.rpc("SecurityRpc.listEvents")), list);
  });
  await app.test("Remote login isn't changed without an administrator", { job: "firewall-remote-login", way: "failure" }, async () => {
    const now = await app.rpc("FirewallRpc.getRemoteLogin");
    await assert.rejects(app.rpc("FirewallRpc.setRemoteLogin", { enabled: Boolean(now.enabled) }));
    assert.deepEqual(await app.rpc("FirewallRpc.getRemoteLogin"), now);
  });

  const ADMIN = "An administrator types the password; a script never does";
  app.notRun("Check files, refresh the signatures, quarantine, on and off", { job: ["security-scan", "security-update-signatures", "security-quarantine-delete", "security-quarantine-release", "security-turn-on-off"], way: "person" }, ADMIN);
  app.notRun("The firewall and remote login", { job: ["firewall-turn-on-off", "firewall-box-access", "firewall-rules", "firewall-remote-login"], way: "person" }, ADMIN);
  app.notRun("Download and delete a model", { job: ["ai-models-download", "ai-models-download-cancel", "ai-models-delete"], way: "person" }, "A model is several hundred megabytes to gigabytes");
  app.notRun("Models, voice, pictures and videos of the Assistant", { job: ["ai-agent-model", "ai-agent-voice-conversation", "ai-agent-make-pictures", "ai-agent-make-videos"], way: "person" }, "Needs an AI account");
  app.notRun("The tour of the desktop", { job: "about-welcome-tour", way: "person" }, "The tour covers the screen until a person ends it");
} finally {
  await app.finish();
}
