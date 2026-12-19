import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { let response; try { response = JSON.parse(error.stdout); } catch {}
    const step = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || response?.error || error.stderr || error.message), { code: step?.code || response?.code || "CLI_FAILED" }); }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = (await cli(["ui", "surfaces"])).filter(item => item.surface === "desktop");
assert.equal(surfaces.length, 1); assert.equal(surfaces[0].readinessPhase, "ready");
const target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, surfaces[0][key]]));
async function command(id, value) { return semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id).data; }
const state = async () => (await command("app.state.read", { id: "desktop.system-icons.state" })).value;
const initialState = await state(); const workspace = initialState.workspace;
const saved = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" }); assert.ok(saved);
const originalWindows = await rpc("DesktopWindowRpc.listWindows");
assert.equal(originalWindows.some(win => win.appId === "org.appmage.Files"), false, "Refuse navigating an existing user Files window");
const owned = []; const directory = await mkdtemp("/tmp/appmage-system-icons-"); let changed = false;
const overlay = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const overlayCommand = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(overlay), "command", id, "--value", JSON.stringify(value)]), overlay, id).data;
const overlayState = async () => (await overlayCommand("app.state.read", { id: "desktop.overlay.state" })).value;
assert.equal((await overlayState()).activeComponent, null, "Refuse user popup");
const ownedMenus = new Set();
let filesPreferences;
async function close(window) {
  if (window.closed) return;
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.windowInstanceId === window.windowInstanceId);
  if (!matches.length) { window.closed = true; return; }
  assert.equal(matches.length, 1); assert.equal(matches[0].id, window.id); assert.equal(matches[0].nativeIncarnation, window.nativeIncarnation);
  await rpc("DesktopWindowRpc.performAction", { id: window.id, expectedIncarnation: window.nativeIncarnation, action: "close" });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === window.windowInstanceId)) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === window.windowInstanceId), false); window.closed = true;
}
async function evalOwned(code) {
  const path = `${directory}/step.js`; await writeFile(path, code);
  return cli(["ui", "eval", path, "--surface", target.controllerInstanceId]);
}
async function contextMenu(action) {
  const requestId = `system-icon-menu-${crypto.randomUUID()}`; ownedMenus.add(requestId);
  await evalOwned(`
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const owner = owners[0]; const nodes = [...owner.element.querySelectorAll('[data-system-icon]')].filter(node => node.dataset.systemIcon === 'home');
    if (nodes.length !== 1 || !nodes[0].isConnected) throw new Error('TARGET_NOT_FOUND');
    const original = owner.rpc;
    owner.rpc = function(method, params) { return original.call(this, method, method === 'DesktopWindowRpc.requestContextMenu' ? { ...params,
      requestId: ${JSON.stringify(requestId)}, desktopTarget: ${JSON.stringify(target)}, overlayTarget: ${JSON.stringify(overlay)}, expiresAt: Date.now() + 5000 } : params); };
    try { const rect = nodes[0].getBoundingClientRect(); nodes[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.x + 10, clientY: rect.y + 10 })); }
    finally { owner.rpc = original; } return { dispatched: true };
  `);
  let current; const deadline = Date.now() + 5000;
  do { current = await overlayState(); if (current.target?.requestId === requestId && current.menu?.mounted) break; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline);
  assert.equal(current.target?.requestId, requestId); assert.equal(current.menu?.type, "desktop_item"); assert.equal(current.menu.mounted, true);
  const path = `${directory}/menu-click.js`; await writeFile(path, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(current.target.generation)}) throw new Error('STALE_TARGET');
    const buttons = [...document.querySelectorAll('[data-command-id]')].filter(node => node.dataset.commandId === ${JSON.stringify(action)} && node.isConnected && !node.disabled);
    if (buttons.length !== 1) throw new Error('AMBIGUOUS_TARGET'); buttons[0].click(); return { clicked: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", path, "--surface", overlay.controllerInstanceId]), { clicked: true });
}
const outcomes = [];
try {
  filesPreferences = await evalOwned(`return Object.fromEntries(['appmage.files.config', 'appmage.files.lastPath'].map(key => [key, localStorage.getItem(key)]));`);
  // Inspect the real mounted controls before the first mutation.
  const inspected = await evalOwned(`return [...document.querySelectorAll('[data-system-icon]')].map(node => ({ iconId: node.dataset.systemIcon, command: node.dataset.command, mounted: node.isConnected }));`);
  for (const icon of initialState.icons) assert.equal(inspected.filter(item => item.iconId === icon.iconId && item.command === "desktop.system-icon.open" && item.mounted).length, Number(icon.visible));
  for (const iconId of ["home", "trash"]) {
    changed = true;
    await command("desktop.system-icon.visible.set", { iconId, workspace, value: false });
    assert.equal((await state()).icons.find(icon => icon.iconId === iconId).visible, false);
    await assert.rejects(command("desktop.system-icon.open", { iconId, workspace }), { code: "CONTROL_NOT_ACTIONABLE" });
    await command("desktop.system-icon.visible.set", { iconId, workspace, value: true });
  }
  outcomes.push("saved and mounted hide/show for Home/Trash; hidden launch refused");
  await assert.rejects(command("desktop.system-icon.visible.set", { iconId: "home", workspace: "stale", value: false }), { code: "STALE_TARGET" });
  await assert.rejects(command("desktop.system-icon.visible.set", { iconId: "other", workspace, value: false }), { code: "INVALID_COMMAND_INPUT" });
  const opened = await command("desktop.system-icon.open", { iconId: "home", workspace }); owned.push(opened); await close(opened);
  outcomes.push("semantic Home launch proves exact native incarnation, not directory readiness");
  const before = await rpc("DesktopWindowRpc.listWindows");
  assert.deepEqual(await evalOwned(`
    const nodes = [...document.querySelectorAll('[data-system-icon]')].filter(node => node.dataset.systemIcon === 'trash');
    if (nodes.length !== 1 || !nodes[0].isConnected || nodes[0].disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
    nodes[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return { dispatched: true };
  `), { dispatched: true });
  const deadline = Date.now() + 6000; let launched;
  do {
    const windows = await rpc("DesktopWindowRpc.listWindows");
    const additions = windows.filter(win => win.appId === "org.appmage.Files" && !before.some(old => old.windowInstanceId === win.windowInstanceId && old.nativeIncarnation === win.nativeIncarnation));
    assert.ok(additions.length <= 1, "Ambiguous human launch");
    if (additions.length === 1 && additions[0].nativeIncarnation) { launched = additions[0]; owned.push(launched); break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.ok(launched, "Mounted Trash double-click did not create a tracked Files window"); await close(launched);
  outcomes.push("actual Trash double-click shares executor and creates a new native incarnation");
  await contextMenu("desktop_icon_open");
  const menuDeadline = Date.now() + 6000; let menuWindow;
  do { const windows = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === "org.appmage.Files");
    assert.ok(windows.length <= 1); if (windows.length === 1 && windows[0].nativeIncarnation) { menuWindow = windows[0]; owned.push(menuWindow); break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < menuDeadline);
  assert.ok(menuWindow, "Actual menu Open did not launch Files"); await close(menuWindow);
  await contextMenu("desktop_system_icon_hide");
  const hideDeadline = Date.now() + 5000;
  do { if (!(await state()).icons.find(icon => icon.iconId === "home").visible && (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).hiddenSystemIcons?.includes("home")) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < hideDeadline);
  assert.equal((await state()).icons.find(icon => icon.iconId === "home").visible, false);
  assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).hiddenSystemIcons.includes("home"), true);
  outcomes.push("actual mounted context-menu Open and Hide share executor and saved readback");
} finally {
  try {
    const menu = await overlayState();
    if (ownedMenus.has(menu.target?.requestId)) await rpc("DesktopWindowRpc.closeTransientSurface", { ...menu.target, reason: "owned-system-icon-cleanup" });
    for (const window of owned) await close(window);
  } finally {
    try {
      if (filesPreferences) {
        assert.deepEqual(await evalOwned(`
          const expected = ${JSON.stringify(filesPreferences)};
          for (const [key, value] of Object.entries(expected)) { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); }
          return { restored: Object.entries(expected).every(([key, value]) => localStorage.getItem(key) === value) };
        `), { restored: true });
      }
      if (changed) {
        for (const icon of initialState.icons) await command("desktop.system-icon.visible.set", { iconId: icon.iconId, workspace, value: icon.visible });
        // Restore the exact original hidden-array shape/order only, never overwrite the rest of the layout.
        assert.deepEqual(await evalOwned(`
          const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
          if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
          const owner = owners[0]; if (owner.currentWorkspaceKey !== ${JSON.stringify(workspace)}) throw new Error('STALE_TARGET');
          ${Object.hasOwn(saved, "hiddenSystemIcons") ? `owner.layout.hiddenSystemIcons = ${JSON.stringify(saved.hiddenSystemIcons)};` : "delete owner.layout.hiddenSystemIcons;"}
          await owner.flushLayout(); return { restored: true };
        `), { restored: true });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
assert.deepEqual(await state(), initialState);
assert.equal((await overlayState()).activeComponent, null);
assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(saved), "Original layout changed");
assert.deepEqual((await rpc("DesktopWindowRpc.listWindows")).map(win => [win.windowInstanceId, win.nativeIncarnation]).sort(), originalWindows.map(win => [win.windowInstanceId, win.nativeIncarnation]).sort());
process.stdout.write(`${JSON.stringify({ ok: true, target, outcomes, cleanup: { layoutRestored: true, filesPreferencesRestored: true, ownedWindowsClosed: true, ownedMenusClosed: true }, pending: ["Files directory readiness", "arbitrary desktop file/launcher control"] }, null, 2)}\n`);
