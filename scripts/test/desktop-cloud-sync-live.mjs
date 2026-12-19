import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const mode = process.argv[3] || "read-only";
assert.ok(["read-only", "owned-launch"].includes(mode), "Use an explicit supported test mode");
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response;
    for (const text of [error.stdout, error.stderr]) { try { response = JSON.parse(String(text || "").replace(/\x1b\[[0-9;]*m/g, "").trim()); if (response) break; } catch {} }
    const failed = response?.results?.find(item => !item.ok);
    throw Object.assign(new Error(failed?.error || response?.error || `Cloud Sync ${args.slice(0, 2).join(" ")} failed (${error.code || "unknown"}): ${String(error.message).slice(0, 200)}`), { code: failed?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const resolved = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
assert.ok(resolved.commands?.some(command => command.id === "desktop.cloud-sync.refresh"), "Installed Cloud Sync contract is missing");
const host = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter(key => resolved[key] != null).map(key => [key, resolved[key]]));
const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]), host, id).data;
const state = async id => (await command("app.state.read", { id })).value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse replacing a user's popup");
const directory = await mkdtemp("/tmp/appmage-cloud-sync-live-");
let owned, originalView;
const ownedWindows = [];
if (mode === "owned-launch") {
  const existing = await rpc("DesktopWindowRpc.listWindows");
  assert.ok(Array.isArray(existing));
  assert.equal(existing.filter(win => ["org.appmage.Files", "org.appmage.Settings"].includes(win.appId)).length, 0, "Refuse touching existing user Files/Settings windows");
}
const wait = async probe => {
  const deadline = Date.now() + 10000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline);
  throw new Error("Cloud Sync state did not settle");
};
async function inspect(humanView, applicationDestination) {
  const file = `${directory}/inspect.js`;
  await writeFile(file, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const cloud = roots[0].instances.cloudsync;
    if (!cloud?.element?.isConnected) throw new Error('TARGET_NOT_READY');
    ${humanView ? `const tabs = [...cloud.element.querySelectorAll('[data-cloud-sync-view]')].filter(item => item.dataset.cloudSyncView === ${JSON.stringify(humanView)});
      if (tabs.length !== 1 || tabs[0].dataset.command !== 'desktop.cloud-sync.view.select' || tabs[0].disabled) throw new Error('Missing actionable shared tab binding'); tabs[0].click();` : ""}
    ${applicationDestination ? `const buttons = [...cloud.element.querySelectorAll('.os-cs-footer-btn')];
      if (buttons.length !== 2 || buttons.some(button => button.dataset.command !== 'desktop.cloud-sync.application.open')) throw new Error('Missing shared application links');
      const button = buttons[${applicationDestination === "files" ? 0 : 1}];
      if (button.disabled) throw new Error('Application link disabled'); button.click();` : ""}
    return { view: cloud.activeTab, ready: cloud.dataReady, bindingCount: cloud._commandBindings.size,
      text: cloud.element.querySelector('.os-cs-status-text')?.textContent || '' };
  `);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
let passed = false;
try {
  const requestId = `cloud-sync-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "cloudsync", requireIdle: true, expectedController: { surface: "shell:system_overlay", controllerInstanceId: host.controllerInstanceId, generation: host.generation }, deadlineMs: 120000 });
  assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
  const initial = await wait(async () => { const current = await state("desktop.cloud-sync.state"); return current.active && current.readiness === "ready" ? current : null; });
  assert.deepEqual(initial.target, owned); originalView = initial.view;
  await assert.rejects(command("desktop.cloud-sync.view.select", { target: { ...owned, generation: owned.generation + 1 }, view: "volumes" }), { code: "STALE_TARGET" });
  for (const view of ["activity", "volumes", "accounts"]) {
    await command("desktop.cloud-sync.view.select", { target: owned, view });
    assert.equal((await state("desktop.cloud-sync.state")).view, view); assert.equal((await inspect()).view, view);
  }
  for (const view of ["volumes", "accounts", "activity"]) {
    await inspect(view);
    await wait(async () => (await state("desktop.cloud-sync.state")).view === view);
  }
  await command("desktop.cloud-sync.refresh", { target: owned });
  const refreshed = await state("desktop.cloud-sync.state");
  assert.equal(refreshed.readiness, "ready"); assert.deepEqual(refreshed.target, owned);
  assert.equal((await inspect()).text.includes("Last synchronized just now"), false);
  const again = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  assert.equal(again.controllerInstanceId, host.controllerInstanceId); assert.equal(again.generation, host.generation);
  if (mode === "owned-launch") {
    await command("desktop.cloud-sync.view.select", { target: owned, view: originalView });
    const launched = await command("desktop.cloud-sync.application.open", { target: owned, destination: "files" });
    ownedWindows.push(launched);
    assert.equal(launched.appId, "org.appmage.Files");
    await wait(async () => (await state("desktop.overlay.state")).activeComponent === null);
    owned = null;
    const files = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === launched.appId && win.windowInstanceId === launched.windowInstanceId);
    assert.equal(files.length, 1); assert.equal(files[0].nativeIncarnation, launched.nativeIncarnation);

    const nextRequest = `cloud-sync-launch-${crypto.randomUUID()}`;
    const next = await rpc("DesktopWindowRpc.openTransientSurface", { requestId: nextRequest, component: "cloudsync", requireIdle: true, expectedController: { surface: host.surface, controllerInstanceId: host.controllerInstanceId, generation: host.generation }, deadlineMs: 120000 });
    assert.equal(next.success, true); owned = { requestId: nextRequest, generation: next.generation };
    await wait(async () => (await state("desktop.cloud-sync.state")).readiness === "ready");
    await inspect(null, "storage");
    const settings = await wait(async () => {
      const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === "org.appmage.Settings");
      assert.ok(matches.length <= 1, "Do not select newest ambiguous Settings window");
      return matches[0] || null;
    });
    ownedWindows.push(settings);
    await wait(async () => (await state("desktop.overlay.state")).activeComponent === null);
    owned = null;
  }
  passed = true;
} finally {
  try {
    if (owned) {
      const current = await state("desktop.overlay.state");
      assert.deepEqual(current.target, owned, "Do not modify a replacement popup");
      try { if (originalView) await command("desktop.cloud-sync.view.select", { target: owned, view: originalView }); }
      finally {
        await rpc("DesktopWindowRpc.dismissTransientSurface", owned);
        await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== owned.requestId);
      }
    }
  } finally {
    for (const window of ownedWindows) {
      const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.id === window.id);
      if (matches.length) {
        assert.equal(matches.length, 1);
        assert.equal(matches[0].nativeIncarnation, window.nativeIncarnation, "Never close a replaced window");
        await rpc("DesktopWindowRpc.performAction", { id: window.id, expectedIncarnation: window.nativeIncarnation, action: "close" });
        await wait(async () => !(await rpc("DesktopWindowRpc.listWindows")).some(item => item.id === window.id));
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
}
if (passed) process.stdout.write(`${JSON.stringify({ passed: true, cleanup: true, exactTarget: host, jobs: ["discovery", "view-select", "human-tabs", "refresh", "stale-target", "dismiss", ...(mode === "owned-launch" ? ["files-native-launch", "human-settings-launch", "owned-window-cleanup"] : [])], scope: "Read-only inventories/owned popups; optional owned native launch proves window identity, not destination readiness/view/folder. No cloud records/transfers." })}\n`);
