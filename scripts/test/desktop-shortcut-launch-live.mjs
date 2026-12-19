import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2], appId = "org.appmage.Calculator";
assert.match(uid || "", /^\d+$/u);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (cause) {
    let response; try { response = JSON.parse(cause.stdout); } catch {}
    const step = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || response?.error || (cause.stderr || cause.message).slice(0, 400)), { code: step?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "desktop"]), overlay = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (live, id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(live), "command", id, "--value", JSON.stringify(value)]), live, id).data;
const state = async () => (await command(target, "app.state.read", { id: "desktop.shortcuts.state" })).value;
const popup = async () => (await command(overlay, "app.state.read", { id: "desktop.overlay.state" })).value;
assert.equal((await popup()).activeComponent, null);
const initial = await state(), shortcut = { appId, workspace: initial.workspace };
assert.equal(initial.appIds.includes(appId), false, "Refuse existing shortcut fixture");
const saved = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
const windowsBefore = await rpc("DesktopWindowRpc.listWindows");
assert.equal(windowsBefore.some(item => item.appId === appId), false, "Refuse existing application window");
const directory = await mkdtemp("/tmp/appmage-shortcut-launch-");
let ownsShortcut = false, menu = null;
const ownedWindows = [], checks = [];
async function evaluate(code, live = target) {
  const file = `${directory}/step.js`; await writeFile(file, code);
  return cli(["ui", "eval", file, "--surface", live.controllerInstanceId]);
}
async function closeOwned(native) {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.windowInstanceId === native.windowInstanceId);
  if (!matches.length) return;
  assert.equal(matches.length, 1); assert.equal(matches[0].id, native.id); assert.equal(matches[0].nativeIncarnation, native.nativeIncarnation);
  await rpc("DesktopWindowRpc.performAction", { id: native.id, expectedIncarnation: native.nativeIncarnation, action: "close" });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && (await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === native.windowInstanceId)) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === native.windowInstanceId), false);
}
async function observeReady() {
  const deadline = Date.now() + 15000; let native;
  while (Date.now() < deadline) {
    const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === appId);
    assert.ok(matches.length <= 1, "Ambiguous application launch");
    if (matches[0]?.nativeIncarnation && matches[0].windowInstanceId) { native = matches[0]; if (!ownedWindows.some(item => item.windowInstanceId === native.windowInstanceId)) ownedWindows.push(native); break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(native, "Owned shortcut launch must be observed");
  let appTarget;
  for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
    const matches = (await cli(["ui", "surfaces", "--compact"])).filter(item => item.appId === appId && item.windowInstanceId === native.windowInstanceId);
    assert.ok(matches.length <= 1, "Ambiguous live app target");
    if (matches[0]?.readinessPhase === "ready") { appTarget = matches[0]; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(appTarget, "Exact launched app must become operationally ready");
  const ready = await cli(["ui", "resolve", "--app-id", appId, "--window", native.windowInstanceId]);
  assert.equal(ready.readinessPhase, "ready"); assert.equal(ready.windowInstanceId, native.windowInstanceId);
  return native;
}
try {
  ownsShortcut = true; await command(target, "desktop.shortcut.app.present.set", { ...shortcut, value: true });
  await assert.rejects(command(target, "desktop.shortcut.app.open", { ...shortcut, workspace: "stale" }), { code: "STALE_TARGET" });
  const refused = await evaluate(`const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0], original = owner.rpc;
    const icon = [...document.querySelectorAll('[data-app-id]')].find(item => item.dataset.appId === ${JSON.stringify(appId)});
    if (!icon) throw new Error('TARGET_NOT_FOUND');
    owner.rpc = function(method, params) { return method === 'DesktopAppRegistryRpc.launchApp' ? Promise.resolve({ success: false }) : original.call(this, method, params); };
    try {
      icon.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      for (const deadline = Date.now() + 3000; Date.now() < deadline && !icon.querySelector('[data-shortcut-error]');) await new Promise(resolve => setTimeout(resolve, 25));
      return { code: icon.querySelector('[role=alert]')?.textContent, stateCode: owner.readAppShortcuts().errors.find(item => item.appId === ${JSON.stringify(appId)})?.code };
    } finally { owner.rpc = original; }`);
  assert.deepEqual(refused, { code: "VERIFICATION_FAILED", stateCode: "VERIFICATION_FAILED" });
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(item => item.appId === appId), false);
  checks.push("mounted-failed-launch-boundary-visible-without-window");
  const semantic = await command(target, "desktop.shortcut.app.open", shortcut); ownedWindows.push(semantic);
  const actual = await observeReady(); assert.equal(actual.nativeIncarnation, semantic.nativeIncarnation); await closeOwned(actual);
  checks.push("semantic-exact-native-and-app-readiness");
  assert.deepEqual(await evaluate(`const nodes = [...document.querySelectorAll('[data-app-id]')].filter(item => item.dataset.appId === ${JSON.stringify(appId)});
    if (nodes.length !== 1 || nodes[0].dataset.command !== 'desktop.shortcut.app.open') throw new Error('AMBIGUOUS_TARGET');
    nodes[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return { dispatched: true };`), { dispatched: true });
  await closeOwned(await observeReady()); checks.push("actual-mounted-double-click");
  assert.equal((await popup()).activeComponent, null);
  const requestId = `shortcut-menu-${crypto.randomUUID()}`;
  await evaluate(`const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0], original = owner.rpc;
    const nodes = [...document.querySelectorAll('[data-app-id]')].filter(item => item.dataset.appId === ${JSON.stringify(appId)});
    if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    owner.rpc = function(method, params) { return original.call(this, method, method === 'DesktopWindowRpc.requestContextMenu' ? { ...params, requestId: ${JSON.stringify(requestId)}, desktopTarget: ${JSON.stringify(target)}, overlayTarget: ${JSON.stringify(overlay)}, expiresAt: Date.now() + 5000 } : params); };
    try { nodes[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 50 })); } finally { owner.rpc = original; }
    return { dispatched: true };`);
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const current = await popup();
    if (current.target?.requestId === requestId && current.menu?.mounted) { menu = current.target; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(menu, "Owned menu must mount");
  await evaluate(`const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(menu.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(menu.generation)}) throw new Error('STALE_TARGET');
    const buttons = [...document.querySelectorAll('[data-command-id]')].filter(item => item.dataset.commandId === 'desktop_icon_open');
    if (buttons.length !== 1 || buttons[0].disabled) throw new Error('AMBIGUOUS_TARGET'); buttons[0].click(); return { clicked: true };`, overlay);
  await closeOwned(await observeReady()); checks.push("actual-mounted-context-open");
} finally {
  try {
    const active = await popup(); if (menu && active.target?.requestId === menu.requestId && active.target?.generation === menu.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...menu, reason: "owned-shortcut-cleanup" });
    // Lost dispatch acknowledgement may have created our application; baseline explicitly had none.
    for (const native of (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === appId)) {
      if (!ownedWindows.some(item => item.windowInstanceId === native.windowInstanceId)) ownedWindows.push(native);
    }
    for (const native of ownedWindows) await closeOwned(native);
    if (ownsShortcut && (await state()).appIds.includes(appId)) await command(target, "desktop.shortcut.app.present.set", { ...shortcut, value: false });
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(saved));
    assert.equal((await popup()).activeComponent, null);
    assert.deepEqual((await rpc("DesktopWindowRpc.listWindows")).map(item => [item.windowInstanceId, item.nativeIncarnation]).sort(), windowsBefore.map(item => [item.windowInstanceId, item.nativeIncarnation]).sort());
  } finally { await rm(directory, { recursive: true, force: true }); }
}
assert.deepEqual(await state(), initial);
process.stdout.write(`${JSON.stringify({ ok: true, checks, target: { controllerInstanceId: target.controllerInstanceId, generation: target.generation }, cleanup: true }, null, 2)}\n`);
