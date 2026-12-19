// A runtime-owned applet mounted through the production component factory, not persisted panel customization.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile); const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { let result; try { result = JSON.parse(error.stdout); } catch {} const step = result?.results?.find(item => !item.ok);
    throw Object.assign(new Error(step?.error || result?.error || error.stderr || error.message), { code: step?.code || result?.code || "CLI_FAILED" }); }
}
const rpc = (method, value = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
const resolved = await cli(["ui", "resolve", "--surface", "shell:panel"]);
const target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, resolved[key]]));
let controlComponentId;
async function command(id, value) {
  const exact = id === "desktop.panel.window.action" && controlComponentId ? { ...target, componentInstanceId: controlComponentId } : target;
  return semanticResult(await cli(["ui", "semantic", JSON.stringify(exact), "command", id, "--value", JSON.stringify(value)]), exact, id).data;
}
const state = async () => (await command("app.state.read", { id: "desktop.panel.state" })).value;
const baseline = await state(); assert.ok(baseline.applets.length < 31);
const existingControls = baseline.applets.filter(item => item.windowControls); assert.ok(existingControls.length <= 1, "Ambiguous existing controls applets");
const originalPanel = await rpc("OSConfigurationRpc.getSettings", { name: "panel" });
const originalWindows = await rpc("DesktopWindowRpc.listWindows");
const appletId = existingControls[0]?.id || `owned-window-controls-${crypto.randomUUID()}`; const windowInstanceId = `owned-window-controls-window-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-window-controls-"); let ownedWindow; let mounted = false;
async function ui(code) { const path = `${directory}/step.js`; await writeFile(path, code); return cli(["ui", "eval", path, "--surface", target.controllerInstanceId]); }
const ownerCode = `const panels = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopPanel'); if (panels.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const panel = panels[0];`;
async function window() {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.windowInstanceId === windowInstanceId);
  assert.ok(matches.length <= 1); if (matches[0] && ownedWindow) { assert.equal(matches[0].id, ownedWindow.id); assert.equal(matches[0].nativeIncarnation, ownedWindow.nativeIncarnation); } return matches[0];
}
async function until(probe, message) { const deadline = Date.now() + 6000; do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline); throw new Error(message); }
const outcomes = [];
try {
  await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calculator", startupIntent: "new", windowInstanceId });
  ownedWindow = await until(window, "Owned Calculator window missing"); assert.ok(ownedWindow.nativeIncarnation);
  // Inspect real live native-state fields before mounting or attempting actions.
  const observed = await ui(`${ownerCode} return panel.lastWindowStates.filter(item => (item.compositorId || item.id) === ${JSON.stringify(ownedWindow.id)}).map(item => ({ id: item.compositorId || item.id, nativeIncarnation: item.nativeIncarnation, type: item.type, active: item.active }));`);
  assert.equal(observed.length, 1); assert.equal(observed[0].nativeIncarnation, ownedWindow.nativeIncarnation);
  if (!existingControls.length) {
  mounted = true;
  assert.deepEqual(await ui(`${ownerCode}
    if (panel.applets.has(${JSON.stringify(appletId)}) || panel.element.querySelector('#panel-win-controls')) throw new Error('Refuse existing controls');
    const instance = await panel.createManagedComponent('WindowControlsApplet', panel.element.querySelector('.os-panel-left'), { panel, panelContext: panel.panelContext });
    panel.applets.set(${JSON.stringify(appletId)}, instance); instance.updateWindowState(panel.lastWindowStates);
    return { mounted: !!instance.element?.isConnected };
  `), { mounted: true });
  }
  const current = await until(async () => (await state()).applets.find(item => item.id === appletId && item.windowControls?.target?.windowId === ownedWindow.id), "Controls have no exact displayed native target");
  controlComponentId = current.windowControls.componentInstanceId;
  assert.ok(controlComponentId, "Actual controls scope must be projected, not borrowed from panel");
  assert.deepEqual(await ui(`${ownerCode} const child=panel.applets.get(${JSON.stringify(appletId)}); return { independent:child.applicationContract!==panel.applicationContract, ready:child._componentCapabilityReady, id:child._componentCapabilityInstanceId };`), { independent: true, ready: true, id: controlComponentId });
  const input = { appletId, appletInstanceId: current.windowControls.instanceId, ...current.windowControls.target };
  await assert.rejects(command("desktop.panel.window.action", { ...input, nativeIncarnation: "stale", action: "minimize" }), { code: "STALE_TARGET" });
  assert.deepEqual(await ui(`${ownerCode}
    const instance = panel.applets.get(${JSON.stringify(appletId)});
    const originalTarget = instance.agentWindowTarget;
    instance.agentWindowTarget = { ...originalTarget, nativeIncarnation: 'owned-stale-fixture' };
    try {
      const button = instance.element.querySelector('[data-action="win-maximize"]');
      if (!button?.isConnected || button.disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
      button.click(); const deadline = Date.now() + 6000;
      while ((instance.applicationContract.busy || !instance.agentWindowError) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      const region = instance.element.querySelector('.window-control-error');
      return { code: instance.agentWindowError, text: region?.textContent, role: region?.getAttribute('role'), childElements: region?.children.length };
    } finally { instance.agentWindowTarget = originalTarget; }
  `), { code: "STALE_TARGET", text: "STALE_TARGET", role: "alert", childElements: 0 });
  assert.equal((await window()).maximized, false, "Injected refusal must not affect native state");
  assert.equal((await state()).applets.find(item => item.id === appletId).windowControls.errorCode, "STALE_TARGET");
  await command("desktop.panel.window.action", { ...input, action: "toggle-maximize" }); assert.equal((await window()).maximized, true);
  assert.equal((await state()).applets.find(item => item.id === appletId).windowControls.errorCode, null, "Recovery clears the old visible error");
  outcomes.push("mounted human stale native refusal shows typed literal alert; semantic recovery clears error");
  outcomes.push("semantic maximize with exact native guard and independent compositor state");
  async function click(action) {
    assert.deepEqual(await ui(`${ownerCode}
      const instance = panel.applets.get(${JSON.stringify(appletId)}); if (instance?.agentWindowControlsInstanceId !== ${JSON.stringify(input.appletInstanceId)}) throw new Error('STALE_TARGET');
      if (instance.agentWindowTarget?.nativeIncarnation !== ${JSON.stringify(input.nativeIncarnation)}) throw new Error('STALE_TARGET');
      const button = instance.element.querySelector(${JSON.stringify(`[data-action='win-${action}']`)});
      if (!button?.isConnected || button.disabled || button.dataset.command !== 'desktop.panel.window.action') throw new Error('CONTROL_NOT_ACTIONABLE');
      const original = instance.applicationContract.execute; const outcomes = [];
      const logger = instance.log; const warn = logger.warn; const warnings = [];
      logger.warn = (...args) => { warnings.push({code: args[1]?.code || 'UNKNOWN'}); return warn.apply(logger, args); };
      instance.applicationContract.execute = async (...args) => { try { const value = await original.apply(instance.applicationContract, args); outcomes.push({ id: args[0], passed: value.verification?.passed }); return value; } catch(error) { outcomes.push({ id: args[0], code: error.code || 'FAILED' }); throw error; } };
      let events = 0; const observe = () => { events++; }; button.addEventListener('click', observe);
      try { button.click(); const deadline = Date.now() + 6000; while (instance.applicationContract.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25)); await Promise.resolve(); return { clicked: true, outcomes, warnings, events }; }
      finally { instance.applicationContract.execute = original; logger.warn = warn; button.removeEventListener('click', observe); }
    `), { clicked: true, outcomes: [{ id: "desktop.panel.window.action", passed: true }], warnings: [], events: 1 });
  }
  await click("maximize"); await until(async () => (await window())?.maximized === false, "Human restore not observed");
  await click("minimize"); await until(async () => (await window())?.minimized === true, "Human minimize not observed");
  await rpc("DesktopWindowRpc.performAction", { id: ownedWindow.id, expectedIncarnation: ownedWindow.nativeIncarnation, action: "unminimize" });
  await rpc("DesktopWindowRpc.performAction", { id: ownedWindow.id, expectedIncarnation: ownedWindow.nativeIncarnation, action: "activate" });
  await until(async () => (await state()).applets.find(item => item.id === appletId)?.windowControls?.target?.nativeIncarnation === ownedWindow.nativeIncarnation, "Controls did not regain owned target");
  await click("close"); await until(async () => !(await window()), "Human close not observed"); outcomes.push("mounted human restore/minimize/close with native post-state");
  assert.deepEqual(await ui(`${ownerCode}
    const instance = panel.applets.get(${JSON.stringify(appletId)}); const Constructor = instance.constructor;
    const fakePanel = { activeWindowTitle: 'Literal <b>window</b>', lastWindowStates: [{ id: 42, nativeIncarnation: 'fixture', active: true, type: 'native', appId: 'fixture', title: 'Literal <b>window</b>' }], applets: new Map() };
    const detached = new Constructor({ panel: fakePanel, appClient: panel.appClient }); fakePanel.applets.set('fixture', detached);
    try { await detached.initialize(); const element = await detached.render(); return { literal: element.querySelector('.pill-text').textContent, markupCount: element.querySelector('.pill-text').children.length }; }
    finally { detached.destroy(); }
  `), { literal: "Literal <b>window</b>", markupCount: 0 }); outcomes.push("real WebKit production title renderer treats markup as text");
} finally {
  try {
    const remaining = await window(); if (remaining) { assert.ok(remaining.nativeIncarnation, "Refuse unguarded cleanup close"); await rpc("DesktopWindowRpc.performAction", { id: remaining.id, expectedIncarnation: remaining.nativeIncarnation, action: "close" }); await until(async () => !(await window()), "Owned cleanup close failed"); }
  } finally {
    try { if (mounted) await ui(`${ownerCode} const instance = panel.applets.get(${JSON.stringify(appletId)}); if (instance) { instance.destroy(); instance.element?.remove(); panel.applets.delete(${JSON.stringify(appletId)}); } return { removed: !panel.applets.has(${JSON.stringify(appletId)}) };`); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
assert.deepEqual((await state()).applets.map(item => item.id).sort(), baseline.applets.map(item => item.id).sort());
assert.deepEqual(await rpc("OSConfigurationRpc.getSettings", { name: "panel" }), originalPanel);
assert.deepEqual((await rpc("DesktopWindowRpc.listWindows")).map(item => [item.windowInstanceId, item.nativeIncarnation]).sort(), originalWindows.map(item => [item.windowInstanceId, item.nativeIncarnation]).sort());
process.stdout.write(`${JSON.stringify({ ok: true, target, outcomes, cleanup: { fixtureRemoved: true, nativeWindowsRestored: true, panelPreferencesUnchanged: true }, scope: "production runtime-owned applet and native control slice; not marketplace installation or every window-menu action" }, null, 2)}\n`);
