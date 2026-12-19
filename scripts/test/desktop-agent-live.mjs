import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile), uid = process.argv[2], launch = process.argv[3] === "launch";
assert.match(uid || "", /^\d+$/);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response;
    for (const output of [error.stdout, error.stderr]) {
      try { response = JSON.parse(String(output || "").replace(/\x1b\[[0-9;]*m/g, "").trim()); if (response) break; } catch {}
    }
    const failed = response?.results?.find(item => !item.ok);
    throw Object.assign(new Error(failed?.error || response?.error || "Agent popover CLI failed"), { code: failed?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
assert.ok(host.commands.some(item => item.id === "desktop.agent.avatar.set"), "Installed Agent contract missing; sync first");
const semantic = async (target, id, input) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id).data;
const command = async (id, input) => {
  try { return await semantic(host, id, input); }
  catch (error) { error.message = `${id}: ${error.message}`; throw error; }
};
const state = async id => (await command("app.state.read", { id })).value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse replacing an existing popup");
const baseline = await rpc("AiAgentRpc.getAgentSettings");
const baselineWake = await rpc("WakeWordRpc.getState");
assert.equal(baselineWake.config.enabled, false, "Refuse disturbing an active wakeword listener");
const baselinePhones = await rpc("AccountRpc.listAccounts");
const baselineWindows = await rpc("DesktopWindowRpc.listWindows");
const fixtureApps = ["org.appmage.Agent", "org.appmage.Settings"];
if (launch) assert.equal(baselineWindows.some(win => fixtureApps.includes(win.appId)), false, "Refuse existing Assistant/Settings windows");
const directory = await mkdtemp("/tmp/appmage-agent-live-");
let owned, expectedAvatar = baseline.avatar.enabled;
const fixtures = new Map(), jobs = [];
async function wait(probe, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function open() {
  assert.equal((await state("desktop.overlay.state")).activeComponent, null);
  const requestId = `agent-test-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "agent", deadlineMs: 120000, requireIdle: true,
    expectedController: { surface: "shell:system_overlay", controllerInstanceId: host.controllerInstanceId, generation: host.generation } });
  assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
  await wait(async () => { const current = await state("desktop.agent.state"); if (!current.ready) return false; assert.deepEqual(current.target, owned); return current; }, "Agent popover did not become operational");
}
async function evalOwned(source) {
  const file = `${directory}/owned.js`;
  await writeFile(file, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const agent = roots[0].instances.agent;
    if (!agent?.element?.isConnected) throw new Error('TARGET_NOT_READY');
    ${source}
  `);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
async function human(role, commandId, checked) {
  assert.deepEqual(await evalOwned(`
    const controls = [...agent.element.querySelectorAll('[data-role="${role}"]')];
    if (controls.length !== 1 || controls[0].disabled || controls[0].getAttribute('aria-disabled') === 'true' || controls[0].dataset.command !== ${JSON.stringify(commandId)}) throw new Error('Missing actionable human binding');
    ${checked === undefined ? "controls[0].click();" : `controls[0].checked = ${checked}; controls[0].dispatchEvent(new Event('change', { bubbles: true }));`}
    return { dispatched: true };
  `), { dispatched: true });
}
async function close() {
  if (owned) await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-agent-test-cleanup" });
  if (owned) await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== owned.requestId, "Owned popup did not close");
  owned = null;
}
async function observeFixture(appId) {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === appId);
  assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: application windows");
  if (!matches.length) return null;
  const win = matches[0];
  assert.equal(typeof win.nativeIncarnation, "string");
  if (fixtures.has(appId)) assert.deepEqual({ id: win.id, nativeIncarnation: win.nativeIncarnation }, fixtures.get(appId).identity, "STALE_TARGET: owned native window replaced");
  else fixtures.set(appId, { identity: { id: win.id, nativeIncarnation: win.nativeIncarnation }, window: win });
  return win.windowInstanceId ? win : null;
}
try {
  await open();
  assert.deepEqual(await evalOwned("return { nativeMappingDelegated: Boolean(roots[0].avatarLayer) && typeof roots[0].avatarLayer._ensureOverlaySurfaceMapped === 'undefined' };"),
    { nativeMappingDelegated: true }, "Installed avatar must not retain the duplicate native-mapping path");
  await assert.rejects(command("desktop.agent.avatar.set", { target: { ...owned, generation: owned.generation + 1 }, enabled: !expectedAvatar }), { code: "STALE_TARGET" });
  expectedAvatar = !expectedAvatar;
  await command("desktop.agent.avatar.set", { target: owned, enabled: expectedAvatar });
  assert.equal((await rpc("AiAgentRpc.getAgentSettings")).avatar.enabled, expectedAvatar);
  const rendered = await evalOwned("return { avatar: agent.element.querySelector('[data-role=avatar-toggle]').checked, bindings: agent._commandBindings.size };");
  assert.equal(rendered.avatar, expectedAvatar); assert.equal(rendered.bindings, 7);
  await human("avatar-toggle", "desktop.agent.avatar.set", baseline.avatar.enabled);
  await wait(async () => { const current = await state("desktop.agent.state"); return current.ready && current.avatarEnabled === baseline.avatar.enabled; }, "Human avatar preference did not settle");
  expectedAvatar = baseline.avatar.enabled;
  assert.equal((await rpc("AiAgentRpc.getAgentSettings")).avatar.enabled, expectedAvatar);
  jobs.push("avatar-semantic-human-canonical");
  // Idempotent master/wakeword writes exercise bindings without enabling an
  // unconfigured provider or microphone listening. Actual enable gates remain separate.
  if (!baseline.enabled || baseline.assistantAvailable === true) {
    await command("desktop.agent.enabled.set", { target: owned, enabled: baseline.enabled });
    await human("agent-toggle", "desktop.agent.enabled.set", baseline.enabled);
    await wait(async () => { const current = await state("desktop.agent.state"); return current.ready && current.enabled === baseline.enabled; }, "Human master preference did not settle");
    jobs.push("master-idempotent-semantic-human");
  }
  await command("desktop.agent.wakeword.set", { target: owned, enabled: false });
  await human("wakeword-toggle", "desktop.agent.wakeword.set", false);
  await wait(async () => (await state("desktop.agent.state")).ready, "Human wakeword preference did not settle");
  assert.equal((await rpc("WakeWordRpc.getState")).config.enabled, false);
  jobs.push("wakeword-disabled-semantic-human");
  const current = await state("desktop.agent.state");
  if (!current.phoneAccountIds.length) {
    await assert.rejects(command("desktop.agent.calls.set", { target: owned, enabled: true, accountIds: [] }), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.equal((await evalOwned("return { disabled: agent.element.querySelector('[data-role=calls-toggle]').disabled }; ")).disabled, true);
    jobs.push("calls-no-opted-in-lines-disabled");
  }
  await close();
  if (launch) for (const [destination, role] of [["chat", "open-chat"], ["ai-agent", "open-settings"], ["avatar", "open-avatar-settings"]]) {
    for (const path of ["semantic", "human"]) {
      await open();
      if (path === "semantic") await command("desktop.agent.application.open", { target: owned, destination });
      else { await new Promise(resolve => setTimeout(resolve, 1000)); await human(role, "desktop.agent.application.open"); }
      const appId = destination === "chat" ? "org.appmage.Agent" : "org.appmage.Settings";
      const win = await wait(() => observeFixture(appId), "Application native window did not settle");
      await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== owned.requestId, "Launching popup did not dismiss");
      owned = null;
      const target = await wait(async () => {
        try { return await cli(["ui", "resolve", "--app-id", appId, "--window", win.windowInstanceId]); }
        catch (error) { if (!["TARGET_NOT_FOUND", "TARGET_NOT_READY"].includes(error.code)) throw error; return null; }
      }, "Application UI did not become ready");
      if (destination !== "chat") await wait(async () => {
        const settings = (await semantic(target, "app.state.read", { id: "settings.state" })).value;
        return settings.activePanel === destination && ["ready", "locked"].includes(settings.loadState?.phase);
      }, "Settings internal view was not observed");
      else {
        const file = `${directory}/assistant-ready.js`;
        await writeFile(file, "const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsAgentApp'); return { ready: roots.length === 1 && Boolean(roots[0].composer && roots[0].host?.isConnected) }; ");
        await wait(async () => (await cli(["ui", "eval", file, "--surface", target.controllerInstanceId])).ready, "Assistant did not mount its composer");
      }
      await observeFixture(appId);
      jobs.push(`${destination}-${path}-window-view`);
    }
  }
} catch (error) {
  error.message = `Agent installed gate after [${jobs.join(",")}]: ${error.message}`;
  throw error;
} finally {
  try {
    const current = await rpc("AiAgentRpc.getAgentSettings");
    assert.ok(current.avatar.enabled === expectedAvatar || current.avatar.enabled === baseline.avatar.enabled, "Refuse overwriting a concurrent avatar change");
    if (current.avatar.enabled !== baseline.avatar.enabled) await rpc("AiAgentRpc.saveAgentSettings", { settings: { avatar: { enabled: baseline.avatar.enabled } }, scope: "user" });
    await close();
    if (launch) for (const appId of fixtureApps) {
      const win = await observeFixture(appId); // Discover effects even after command failure.
      if (win) await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close", expectedIncarnation: win.nativeIncarnation });
    }
    const identity = windows => windows.map(win => ({ id: win.id, incarnation: win.nativeIncarnation })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    await wait(async () => hash(identity(await rpc("DesktopWindowRpc.listWindows"))) === hash(identity(baselineWindows)), "Window inventory not restored");
    assert.equal(hash(await rpc("AccountRpc.listAccounts")), hash(baselinePhones), "Phone policies must not change");
    const after = await rpc("AiAgentRpc.getAgentSettings");
    // Read-time capabilities may change independently; compare authored fields.
    const authored = settings => Object.fromEntries(Object.entries(settings).filter(([key]) => !["systemCapabilities", "capabilitiesMap", "assistantAvailable", "chatAvailable", "codingAgentAvailable", "voiceMode", "sttAvailable", "sttRealtimeAvailable", "ttsAvailable", "ttsStreamingAvailable", "activeBackendCount", "qualityWarnings"].includes(key)));
    assert.equal(hash(authored(after)), hash(authored(baseline)), "Agent authored preferences not restored");
    assert.equal(hash((await rpc("WakeWordRpc.getState")).config), hash(baselineWake.config));
    const finalHost = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
    assert.equal(finalHost.controllerInstanceId, host.controllerInstanceId); assert.equal(finalHost.generation, host.generation);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(JSON.stringify({ ok: true, scope: "Agent popover installed controls", jobs, launchTested: launch, restored: true,
  target: { controllerInstanceId: host.controllerInstanceId, generation: host.generation },
  notTested: ["microphone/wakeword enable and recognition", "real inbound phone policy mutation", "Assistant conversation execution"] }) + "\n");
