// TASK-518 owned migration proof, not exhaustive Settings/hardware qualification.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Settings", uid = process.argv[2];
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "settings-package-test-"));
const windowInstanceId = `settings-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
let target, desktop, originalTab, attempted = false, failure, failureState;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data; try { data = JSON.parse(error.stdout); } catch {}
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || error.stderr || error.message), { code: step?.code || data?.code });
  }
}
const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = () => cli(["ui", "surfaces", "--compact"]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
async function wait(check, label) {
  const deadline = Date.now() + 20000;
  for (;;) { const value = await check(); if (value) return value; assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 100)); }
}
async function evaluate(owner, code) {
  const file = path.join(scratch, `${crypto.randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code }] }));
  const response = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(response.ok, true); assert.equal(response.generation, owner.generation, "STALE_TARGET");
  return response.results[0].value;
}
async function command(id, input = {}) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async (id = "settings.state") => (await command("app.state.read", { id })).value;
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId, tab: "appearance" });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Settings must become operationally ready");
  launchMs.push(Date.now() - start);
  await wait(async () => (await state()).loadState?.phase === "ready", "Initial Settings panel must finish");
}
async function close() {
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc });
  attempted = false;
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "SETTINGS_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "SETTINGS_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  originalTab = await evaluate(desktop, 'return localStorage.getItem("settings.activeTab");');
  await open();
  const initial = await evaluate(target, `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsSettingsApp');
    if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];
    return {route:location.pathname,search:Boolean((c.settingsShell?.element||c.settingsShell?.container)?.querySelector('#settings-search-input')),
      commands:c.applicationContract.describe().commands.map(x=>x.id),states:c.applicationContract.describe().states.map(x=>x.id),
      hasMirror:Boolean(c.domain||c.commands)};`);
  assert.equal(initial.route, "/settings"); assert.equal(initial.search, true); assert.equal(initial.hasMirror, false);
  assert.equal(initial.commands.length, 3); assert.equal(initial.states.length, 2);
  const panels = (await state("settings.panels")).panels;
  assert.ok(panels.length >= 28); assert.ok(panels.some(panel => panel.id === "wifi"));
  await command("settings.search.set", { query: `no-panel-${crypto.randomUUID()}` });
  assert.equal(await evaluate(target, `return [...document.querySelectorAll('.settings-sidebar .sidebar-btn')].filter(b=>b.style.display!=='none').length;`), 0);
  await command("settings.search.set", { query: "" });
  const humanQuery = await evaluate(target, `const b=document.querySelector('[data-tab="wifi"]');if(!b)throw new Error('CONTROL_NOT_FOUND');return b.textContent.trim();`);
  await evaluate(target, `const input=document.querySelector('#settings-search-input');if(!input)throw new Error('CONTROL_NOT_FOUND');input.value=${JSON.stringify(humanQuery)};input.dispatchEvent(new Event('input',{bubbles:true}));return true;`);
  await wait(async () => (await state()).searchQuery === humanQuery, "Human search must update the same actual state"); jobs.push("human:sidebar-search");
  assert.ok((await command("app.events.read", {})).events.some(event => event.stateId === "settings.state"), "Real shell changes must reach the shared state journal");
  await command("settings.search.set", { query: "" });
  for (const panelId of ["wifi", "display", "audio", "keyboard", "avatar", "about"]) {
    const loaded = await command("settings.panel.open", { panelId });
    assert.equal(loaded.phase, "ready"); assert.equal((await state()).activePanel, panelId);
    const actual = await evaluate(target, `return {panel:document.querySelector('.sidebar-btn.active')?.dataset.tab,busy:document.querySelector('.settings-content')?.getAttribute('aria-busy'),route:location.pathname};`);
    assert.equal(actual.panel, panelId); assert.equal(actual.busy, "false"); assert.equal(actual.route, "/settings");
  }
  await evaluate(target, `const button=document.querySelector('[data-tab="appearance"]');if(!button)throw new Error('CONTROL_NOT_FOUND');button.click();return true;`);
  await wait(async () => { const current=await state();return current.activePanel==='appearance'&&current.loadState.phase==='ready'; }, "Human navigation must use actual panel load state"); jobs.push("human:panel-navigation");
  const locked = panels.find(panel => panel.adminOnly);
  if (locked) assert.equal((await command("settings.panel.open", { panelId: locked.id })).phase, "locked");
  await assert.rejects(command("settings.panel.open", { panelId: "not-a-real-panel" }), { code: "PANEL_NOT_FOUND" });
  await assert.rejects(command("settings.search.set", { query: "x", extra: true }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "settings.panel.open", "--value", '{"panelId":"about"}'])); jobs.push("invalid-and-stale-refusal");
  const assetStatus = await evaluate(target, `return await Promise.all(['/app-sdk/appearance','/app-sdk/presets','/app-sdk/avatar-data','/app-sdk/resource-picker','/app-sdk/server','/app-sdk/src/client/appearance.js'].map(async url=>({url,status:(await fetch(url)).status})));`);
  assert.deepEqual(assetStatus.map(row => row.status), [200, 200, 200, 200, 404, 404]); jobs.push("sdk-public-export-boundary");
  const first = target; await close(); await open();
  assert.notEqual(target.controllerInstanceId, first.controllerInstanceId); jobs.push("fresh-remount");
} catch (error) { failure = error; if (target) failureState = await state().catch(() => null); }
finally {
  try {
    if (attempted) await close();
    assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "Concurrent Settings window; refuse preference restoration");
    assert.ok(!(await surfaces()).some(row => row.appId === APP), "Concurrent Settings controller; refuse preference restoration");
    if (originalTab !== undefined) {
      assert.equal(await evaluate(desktop, 'return localStorage.getItem("settings.activeTab");'), null, "Concurrent Settings preference change; refuse overwrite");
      await evaluate(desktop, `${originalTab === null ? 'localStorage.removeItem("settings.activeTab");' : `localStorage.setItem("settings.activeTab",${JSON.stringify(originalTab)});`}return true;`);
      assert.equal(await evaluate(desktop, 'return localStorage.getItem("settings.activeTab");'), originalTab);
    }
    await rm(scratch, { recursive: true, force: true });
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureState, exactTarget: target, jobs, launchMs, cleanup: !failure,
  scope: "Settings package migration only. No saved settings changes, elevation approval, hardware radio toggle, account or destructive operations." })}\n`);
process.exitCode = failure ? 1 : 0;
