import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2]; assert.match(uid || "", /^\d+$/u);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || result?.error || "os-cfg failed"), { code: step?.code || result?.code });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "desktop"]), overlay = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (live, id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(live), "command", id, "--value", JSON.stringify(value)]), live, id).data;
const popup = async () => (await command(overlay, "app.state.read", { id: "desktop.overlay.state" })).value;
assert.equal((await popup()).activeComponent, null);
const initial = (await command(target, "app.state.read", { id: "desktop.shortcuts.state" })).value;
const saved = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
const appId = "org.appmage.Calculator", workspace = initial.workspace;
const hadShortcut = (saved.launchers || []).some(item => item.id === appId);
const directory = await mkdtemp("/tmp/appmage-icon-alignment-");
const ownerCode = `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
  if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0];`;
async function evaluate(code, live = target) { const file = `${directory}/step.js`; await writeFile(file, code); return cli(["ui", "eval", file, "--surface", live.controllerInstanceId]); }
let menu = null, expected = null, ownsShortcut = false;
const checks = [];
try {
  if (!hadShortcut) { await command(target, "desktop.shortcut.app.present.set", { appId, workspace, value: true }); ownsShortcut = true; }
  await evaluate(`${ownerCode} if (owner.currentWorkspaceKey !== ${JSON.stringify(workspace)}) throw new Error('STALE_TARGET');
    owner.layout.positions[${JSON.stringify(`app:${appId}`)}] = {x:700,y:700}; owner.saveLayout(); await owner.rerender(); await owner.flushLayout(); return { seeded: true };`);
  expected = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
  await assert.rejects(command(target, "desktop.icons.align", { workspace: "stale" }), { code: "STALE_TARGET" });
  await command(target, "desktop.icons.align", { workspace });
  expected = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
  assert.notDeepEqual(expected.positions[`app:${appId}`], { x: 700, y: 700 });
  checks.push("semantic-saved-rendered-alignment-including-app-shortcut-and-stale-refusal");
  const requestId = `alignment-${crypto.randomUUID()}`;
  await evaluate(`const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopRoot');
    if (roots.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const root = roots[0], original = root.rpc;
    root.rpc = function(method, params) { return original.call(this, method, method === 'DesktopWindowRpc.openTransientSurface' ? { ...params, requestId: ${JSON.stringify(requestId)}, requireIdle: true, expectedController: ${JSON.stringify(overlay)}, notAfter: Date.now()+5000, deadlineMs: 10000 } : params); };
    try { root.showDesktopContextMenu(30,50); } finally { root.rpc = original; } return { opened: true };`);
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const current = await popup(); if (current.target?.requestId === requestId && current.activeComponent === "context_menu") { menu = current.target; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(menu, "Owned desktop menu must mount");
  await evaluate(`const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(menu.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(menu.generation)}) throw new Error('STALE_TARGET');
    const buttons = [...document.querySelectorAll('[data-command-id]')].filter(item => item.dataset.commandId === 'desktop_align_icons');
    if (buttons.length !== 1) throw new Error('AMBIGUOUS_TARGET'); buttons[0].click(); return { clicked: true };`, overlay);
  for (const deadline = Date.now() + 5000; Date.now() < deadline && (await popup()).activeComponent;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await popup()).activeComponent, null);
  await evaluate(`${ownerCode} const proof = await owner.verifyIconAlignment({workspace:${JSON.stringify(workspace)}}); if (!proof.passed) throw new Error('VERIFICATION_FAILED'); return proof;`);
  expected = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
  checks.push("existing-Align-Icons-context-menu-and-independent-position-verification");
} finally {
  try {
    const current = await popup(); if (menu && current.target?.requestId === menu.requestId && current.target?.generation === menu.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...menu, reason: "owned-alignment-cleanup" });
    if (expected) {
      assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(expected), "Concurrent layout update: refuse to overwrite");
      if (ownsShortcut) { await command(target, "desktop.shortcut.app.present.set", { appId, workspace, value: false }); ownsShortcut = false; }
      await evaluate(`${ownerCode} if (owner.currentWorkspaceKey !== ${JSON.stringify(workspace)}) throw new Error('STALE_TARGET');
        owner.layout.positions = ${JSON.stringify(saved.positions)}; owner.saveLayout(); await owner.rerender(); await owner.flushLayout(); return { restored: true };`);
    }
    if (ownsShortcut) await command(target, "desktop.shortcut.app.present.set", { appId, workspace, value: false });
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(saved), "Original layout changed");
    assert.equal((await popup()).activeComponent, null);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(`${JSON.stringify({ ok: true, checks, target: { controllerInstanceId: target.controllerInstanceId, generation: target.generation }, cleanup: true }, null, 2)}\n`);
