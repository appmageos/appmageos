// Installed boundary stubs exercise error presentation without clipboard access.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile), uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
async function cli(args) { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
const rpc = (method, value = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
const exact = value => Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, value[key]]));
const host = exact(await cli(["ui", "resolve", "--surface", "shell:system_overlay"]));
const command = (id, value) => cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]).then(result => semanticResult(result, host, id));
const state = async id => (await command("app.state.read", { id })).data.value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse an unrelated popup");
const beforeWindows = await rpc("DesktopWindowRpc.listWindows");
assert.equal(beforeWindows.some(win => win.appId === "org.appmage.Settings"), false, "Refuse existing Settings navigation");
const identities = list => list.map(win => `${win.id}:${win.nativeIncarnation}`).sort();
const previousActive = beforeWindows.find(win => win.active), directory = await mkdtemp("/tmp/appmage-launcher-failure-");
const runToken = crypto.randomUUID(), checks = [];
process.stdout.write(JSON.stringify({ phase: "owned-probe-start", runToken }) + "\n");
let popup, ownedSettings;
async function wait(probe, message) {
  const deadline = Date.now() + 20000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 60)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function evaluate(code, requirePopup = true) {
  const file = `${directory}/step.js`;
  await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0];
    ${requirePopup ? `if (owner.activeTransient?.requestId !== ${JSON.stringify(popup.requestId)} || owner.activeTransient?.generation !== ${JSON.stringify(popup.generation)}) throw new Error('STALE_TARGET');` : ""}
    const launcher = owner.instances.launcher; if (!launcher) throw new Error('TARGET_NOT_FOUND'); ${code}`);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
try {
  const requestId = `launcher-failure-${runToken}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "launcher", requireIdle: true, expectedController: host,
    behavior: { dismissOnFocusLoss: false }, deadlineMs: 180000 });
  assert.equal(opened.success, true); popup = { requestId, generation: opened.generation };
  await wait(async () => (await state("desktop.launcher.state")).active, "Launcher not ready");
  await command("desktop.launcher.search.set", { query: "2+2" });
  const math = (await state("desktop.launcher.state")).results.filter(item => item.providerId === "calculator");
  assert.equal(math.length, 1);
  for (const boundary of ["backend", "clipboard"]) {
    await evaluate(`if (launcher.__ownedFailureProbe) throw new Error('Existing diagnostic seam');
      const originalRpc = launcher.rpc, originalCopy = launcher.writeLauncherClipboard;
      launcher.__ownedFailureProbe = { token: ${JSON.stringify(runToken)}, originalRpc, originalCopy };
      ${boundary === "backend" ? `launcher.rpc = function(method, input) { if (method === 'OmniSearchRpc.executeAction') return Promise.reject(Object.assign(new Error('Owned rejection'), { code: 'ACTION_FAILED' })); return originalRpc.call(this, method, input); };`
        : `launcher.writeLauncherClipboard = async function() { throw Object.assign(new Error('Owned simulated boundary denial'), { code: 'CLIPBOARD_DENIED' }); };`}
      const rows = [...launcher.root.querySelectorAll('.os-omnisearch-item')].filter(node => node.dataset.id === ${JSON.stringify(math[0].id)});
      if (rows.length !== 1) throw new Error('AMBIGUOUS_TARGET'); rows[0].click(); return { dispatched: true };`);
    const code = boundary === "backend" ? "ACTION_FAILED" : "CLIPBOARD_DENIED";
    await wait(async () => (await state("desktop.launcher.state")).actionError === code, "Owned failure was not exposed in Live UI");
    assert.deepEqual((await state("desktop.overlay.state")).target, popup);
    assert.deepEqual(await evaluate(`const alert = launcher.root.querySelector('.os-launcher-action-error'); return { visible: !alert.hidden, literal: alert.textContent === launcher.t('Operation failed') };`), { visible: true, literal: true });
    await evaluate(`const probe = launcher.__ownedFailureProbe;
      if (probe?.token !== ${JSON.stringify(runToken)}) throw new Error('STALE_TARGET');
      launcher.rpc = probe.originalRpc; launcher.writeLauncherClipboard = probe.originalCopy; launcher.__ownedFailureProbe = null; return { restored: true };`);
    checks.push(`human-${boundary}-failure-visible-and-popup-retained`);
  }
  await command("desktop.launcher.search.set", { query: "wifi" });
  const settings = (await state("desktop.launcher.state")).results.filter(item => item.providerId === "settings" && item.id === "settings:panel:wifi");
  assert.equal(settings.length, 1);
  await evaluate(`const rows = [...launcher.root.querySelectorAll('.os-omnisearch-item')].filter(node => node.dataset.id === ${JSON.stringify(settings[0].id)});
    if (rows.length !== 1) throw new Error('AMBIGUOUS_TARGET'); rows[0].click(); return { dispatched: true };`);
  ownedSettings = await wait(async () => {
    const wins = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === "org.appmage.Settings");
    assert.ok(wins.length <= 1, "AMBIGUOUS_TARGET"); return wins[0]?.nativeIncarnation ? wins[0] : null;
  }, "Owned Settings destination did not appear");
  await wait(async () => (await cli(["ui", "surfaces", "--compact"])).some(item => item.windowInstanceId === ownedSettings.windowInstanceId && item.appId === "org.appmage.Settings" && item.readinessPhase === "ready" && item.currentView === "wifi"), "Actual Settings Wi-Fi internal view not ready");
  await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== popup.requestId, "Successful action did not dismiss its owned popup");
  checks.push("human-settings-provider-ready-wifi-view-recovery");
} finally {
  try {
    if (popup) assert.deepEqual(await evaluate(`const probe = launcher.__ownedFailureProbe;
      if (probe?.token === ${JSON.stringify(runToken)}) { launcher.rpc = probe.originalRpc; launcher.writeLauncherClipboard = probe.originalCopy; launcher.__ownedFailureProbe = null; }
      return { cleaned: !launcher.__ownedFailureProbe };`, false), { cleaned: true });
    if (ownedSettings) {
      const current = (await rpc("DesktopWindowRpc.listWindows")).find(win => win.windowInstanceId === ownedSettings.windowInstanceId);
      if (current) {
        assert.deepEqual([current.id, current.nativeIncarnation], [ownedSettings.id, ownedSettings.nativeIncarnation], "STALE_TARGET");
        await rpc("DesktopWindowRpc.performAction", { id: current.id, expectedIncarnation: current.nativeIncarnation, action: "close" });
        await wait(async () => !(await rpc("DesktopWindowRpc.listWindows")).some(win => win.windowInstanceId === current.windowInstanceId), "Owned destination cleanup failed");
      }
    }
    if (popup && (await state("desktop.overlay.state")).target?.requestId === popup.requestId) await rpc("DesktopWindowRpc.closeTransientSurface", { ...popup, reason: "owned-launcher-failure-cleanup" });
    if (previousActive && (await rpc("DesktopWindowRpc.listWindows")).some(win => win.id === previousActive.id && win.nativeIncarnation === previousActive.nativeIncarnation)) await rpc("DesktopWindowRpc.performAction", { id: previousActive.id, expectedIncarnation: previousActive.nativeIncarnation, action: "activate" });
    assert.deepEqual(identities(await rpc("DesktopWindowRpc.listWindows")), identities(beforeWindows));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(JSON.stringify({ ok: true, scope: "Installed isolated failure boundary and real Settings provider; no native clipboard access or positive permission proof", exactTarget: host, checks, cleanup: true }) + "\n");
