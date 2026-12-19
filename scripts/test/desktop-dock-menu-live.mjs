// Default opens menus only; explicit pins mode exercises reversible pin state.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/); assert.ok(Number(uid) > 0);
const mode = process.argv[3] || "menu"; assert.ok(["menu", "pins", "startup", "shortcuts"].includes(mode));
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { let response; try { response = JSON.parse(error.stdout); } catch {}
    const step = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || response?.error || "Dock CLI failed"), { code: step?.code || response?.code || "CLI_FAILED" }); }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const panel = await cli(["ui", "resolve", "--surface", "shell:panel"]);
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
const command = async (target, id, value = {}) => {
  const exact = id === "desktop.dock.context.open" ? { ...target, componentInstanceId: dock.dock.componentInstanceId } : target;
  return semanticResult(await cli(["ui", "semantic", JSON.stringify(exact), "command", id, "--value", JSON.stringify(value)]), exact, id);
};
const state = async () => (await command(host, "app.state.read", { id: "desktop.overlay.state" })).data.value;
assert.equal((await state()).activeComponent, null, "Refuse user-owned active popup");
const panelState = (await command(panel, "app.state.read", { id: "desktop.panel.state" })).data.value;
const docks = panelState.applets.filter(item => item.mounted && item.dock?.instanceId && item.dock.appIds.length);
assert.equal(docks.length, 1, "Require one discovered dock fixture target");
const dock = docks[0];
assert.ok(dock.dock.componentInstanceId, "Actual dock scope must be projected, not flattened into panel");
const originalPins = await rpc("DesktopWindowRpc.getPinnedAppIds");
const originalDock = await rpc("OSConfigurationRpc.getSettings", { name: "dock" });
const originalCanvas = mode === "shortcuts" ? await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" }) : null;
const shortcuts = mode === "shortcuts" ? (await command(desktop, "app.state.read", { id: "desktop.shortcuts.state" })).data.value : null;
let appId = mode === "pins" ? [...originalPins].reverse().find(id => dock.dock.appIds.includes(id)) : dock.dock.appIds.includes("org.appmage.Terminal") ? "org.appmage.Terminal" : dock.dock.appIds[0];
if (mode === "startup") {
  appId = null;
  for (const candidate of dock.dock.appIds.filter(id => id.startsWith("org.appmage."))) {
    if (!(await rpc("SystemRpc.isAppAutostart", { appId: candidate }))) { appId = candidate; break; }
  }
}
if (mode === "shortcuts") {
  assert.ok(Array.isArray(originalCanvas?.launchers), "Require already materialized shortcut membership for exact restoration");
  appId = dock.dock.appIds.find(id => id.startsWith("org.appmage.") && !shortcuts.appIds.includes(id) && !originalCanvas.launchers.some(item => item.id === id));
}
assert.ok(dock.dock.appIds.includes(appId), "Require a rendered pinned app for reversible pin test");
const beforeAppId = originalPins[originalPins.indexOf(appId) + 1];
const restorePin = () => rpc("DesktopWindowRpc.setAppPinned", { appId, pinned: true, ...(beforeAppId ? { beforeAppId } : {}) });
const args = { appletId: dock.id, dockInstanceId: dock.dock.instanceId, appId, requestId: `dock-menu-${crypto.randomUUID()}` };
const windowIds = values => values.map(item => `${item.id}\0${item.nativeIncarnation}`).sort();
const originalWindows = windowIds(await rpc("DesktopWindowRpc.listWindows"));
const originalStartup = mode === "startup" ? await rpc("SystemRpc.listStartupApps") : null;
if (mode === "startup") assert.equal(await rpc("SystemRpc.isAppAutostart", { appId }), false, "Only a new owned startup entry is permitted");
const directory = await mkdtemp("/tmp/appmage-dock-menu-test-");
const owned = new Set();
let semanticVerified = false, humanVerified = false;
let pinTouched = false, pinVerified = false;
let startupTouched = false, startupVerified = false;
let shortcutTouched = false, shortcutVerified = false;
async function humanItem(action, target) {
  const file = `${directory}/menu-action.js`;
  await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(target.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(target.generation)}) throw new Error('STALE_TARGET');
    const controls = [...document.querySelectorAll('[data-command-id]')].filter(node => node.isConnected && !node.disabled && node.dataset.commandId === ${JSON.stringify(action)});
    if (controls.length !== 1) throw new Error('AMBIGUOUS_TARGET'); controls[0].click(); return { dispatched: true };`);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
}
async function closeOwned() {
  const current = await state();
  if (owned.has(current.target?.requestId)) {
    const closed = await rpc("DesktopWindowRpc.closeTransientSurface", { ...current.target, reason: "owned-dock-menu-test-cleanup" });
    assert.equal(closed.success, true);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && owned.has((await state()).target?.requestId)) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(owned.has((await state()).target?.requestId), false, "Owned popup cleanup failed");
  }
}
try {
  await assert.rejects(command(panel, "desktop.dock.context.open", { ...args, dockInstanceId: "stale-owned-fixture" }), { code: "STALE_TARGET" });
  assert.equal((await state()).activeComponent, null);
  owned.add(args.requestId);
  const opened = await command(panel, "desktop.dock.context.open", args);
  assert.equal(opened.verification.passed, true);
  const visible = await state();
  assert.equal(visible.target.requestId, args.requestId); assert.equal(visible.menu.appId, appId);
  assert.equal(visible.menu.mounted, true); assert.ok(visible.menu.items.length > 0);
  owned.add(`${args.requestId}-blocked`);
  await assert.rejects(command(panel, "desktop.dock.context.open", { ...args, requestId: `${args.requestId}-blocked` }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.deepEqual((await state()).target, visible.target);
  semanticVerified = true;
  await closeOwned();
  // Real installed human event; only the existing model seam is wrapped to
  // assign an owned request. Menu items, app lookup and construction stay real.
  const humanId = `${args.requestId}-human`; owned.add(humanId);
  const file = `${directory}/human-context.js`;
  await writeFile(file, `
    const panels = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopPanel');
    if (panels.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const dock = panels[0].applets.get(${JSON.stringify(dock.id)})?.dockComponent;
    if (dock?.agentDockInstanceId !== ${JSON.stringify(dock.dock.instanceId)}) throw new Error('STALE_TARGET');
    const icons = [...dock.element.querySelectorAll('.os-dock-icon')].filter(item => item.dataset.appId === ${JSON.stringify(appId)});
    if (icons.length !== 1 || !icons[0].isConnected) throw new Error('TARGET_NOT_FOUND');
    const original = dock.showDockContextMenu;
    let called = false;
    dock.showDockContextMenu = function(x, y, app) { called = true; return original.call(this, x, y, app, { requestId: ${JSON.stringify(humanId)},
      desktopTarget: ${JSON.stringify({ surface: desktop.surface, controllerInstanceId: desktop.controllerInstanceId, generation: desktop.generation })},
      overlayTarget: ${JSON.stringify({ surface: host.surface, controllerInstanceId: host.controllerInstanceId, generation: host.generation })}, expiresAt: Date.now() + 4000 }); };
    try { const rect = icons[0].getBoundingClientRect(); icons[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 })); }
    finally { dock.showDockContextMenu = original; }
    if (!called) throw new Error('Human context binding did not invoke dock model');
    return { called };
  `);
  const inspectFile = `${directory}/inspect.js`;
  await writeFile(inspectFile, `return [...document.querySelectorAll('.os-dock-icon')].map(element => element.dataset.appId);`);
  assert.ok((await cli(["ui", "eval", inspectFile, "--surface", panel.controllerInstanceId])).includes(appId));
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", panel.controllerInstanceId]), { called: true });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await state()).target?.requestId !== humanId) await new Promise(resolve => setTimeout(resolve, 50));
  const human = await state();
  assert.equal(human.target?.requestId, humanId); assert.equal(human.menu?.mounted, true); assert.equal(human.menu?.appId, appId);
  humanVerified = true;
  if (mode === "shortcuts") {
    await closeOwned();
    const value = { appId, workspace: shortcuts.workspace, value: true };
    await assert.rejects(command(desktop, "desktop.shortcut.app.present.set", { ...value, workspace: "stale-owned" }), { code: "STALE_TARGET" });
    shortcutTouched = true;
    assert.equal((await command(desktop, "desktop.shortcut.app.present.set", value)).verification.passed, true);
    assert.equal((await command(desktop, "desktop.shortcut.app.present.set", { ...value, value: false })).verification.passed, true);
    for (const present of [true, false]) {
      const requestId = `${args.requestId}-shortcut-${present}`; owned.add(requestId);
      await command(panel, "desktop.dock.context.open", { ...args, requestId });
      const menu = await state(); assert.equal(menu.target?.requestId, requestId);
      await humanItem(present ? "desktop_app_shortcut_add" : "desktop_app_shortcut_remove", menu.target);
      const deadline = Date.now() + 5000;
      let current;
      do { current = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
        if (current.launchers.some(item => item.id === appId) === present) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      assert.equal(current.launchers.some(item => item.id === appId), present);
      const identity = (await command(desktop, "app.state.read", { id: "desktop.shortcuts.state" })).data.value;
      assert.equal(identity.appIds.includes(appId), present); assert.equal(identity.workspace, shortcuts.workspace);
    }
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(originalCanvas));
    shortcutVerified = true;
  }
  if (mode === "startup") {
    async function clickStartup(action, target) {
      const file = `${directory}/startup-click.js`;
      await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(target.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(target.generation)}) throw new Error('STALE_TARGET');
        const buttons = [...document.querySelectorAll('[data-command-id]')].filter(node => node.isConnected && !node.disabled && node.dataset.commandId === ${JSON.stringify(action)});
        if (buttons.length !== 1) throw new Error('AMBIGUOUS_TARGET'); buttons[0].click(); return { dispatched: true };`);
      assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
    }
    startupTouched = true;
    await clickStartup("startup_app_add", human.target);
    const addedDeadline = Date.now() + 5000;
    while (Date.now() < addedDeadline && !(await rpc("SystemRpc.isAppAutostart", { appId }))) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await rpc("SystemRpc.isAppAutostart", { appId }), true);
    const added = await rpc("SystemRpc.listStartupApps");
    assert.equal(added.filter(item => item.id === `${appId}.desktop`).length, 1);
    assert.deepEqual(added.filter(item => item.id !== `${appId}.desktop`), originalStartup);
    await closeOwned();
    const removeId = `${args.requestId}-remove`; owned.add(removeId);
    await command(panel, "desktop.dock.context.open", { ...args, requestId: removeId });
    const removal = await state(); assert.equal(removal.target?.requestId, removeId);
    await clickStartup("startup_app_remove", removal.target);
    const removedDeadline = Date.now() + 5000;
    while (Date.now() < removedDeadline && (await rpc("SystemRpc.isAppAutostart", { appId }))) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await rpc("SystemRpc.isAppAutostart", { appId }), false);
    assert.deepEqual(await rpc("SystemRpc.listStartupApps"), originalStartup);
    startupVerified = true;
  }
  if (mode === "pins") {
    const clickFile = `${directory}/human-unpin.js`;
    await writeFile(clickFile, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0];
      if (owner.activeTransient?.requestId !== ${JSON.stringify(humanId)} || owner.activeTransient?.generation !== ${JSON.stringify(human.target.generation)}) throw new Error('STALE_TARGET');
      const controls = [...document.querySelectorAll('[data-command-id="unpin"]')].filter(item => item.isConnected && !item.disabled);
      if (controls.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      controls[0].click(); return { dispatched: true };
    `);
    pinTouched = true;
    assert.deepEqual(await cli(["ui", "eval", clickFile, "--surface", host.controllerInstanceId]), { dispatched: true });
    const pinDeadline = Date.now() + 5000;
    let currentPins;
    do { currentPins = await rpc("DesktopWindowRpc.getPinnedAppIds");
      if (!currentPins.includes(appId)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < pinDeadline);
    assert.deepEqual(currentPins, originalPins.filter(id => id !== appId));
    const restored = await restorePin();
    assert.equal(restored.success, true); assert.equal(restored.verificationScope, "persisted-settings");
    assert.deepEqual(restored.pinnedAppIds, originalPins);
    pinVerified = true;
  }
} finally {
  try {
    try { await closeOwned(); }
    finally { if (pinTouched) {
      const currentPins = await rpc("DesktopWindowRpc.getPinnedAppIds");
      if (!currentPins.includes(appId)) await restorePin();
    } }
  }
  finally { await rm(directory, { recursive: true, force: true }); }
  if (startupTouched && (await rpc("SystemRpc.isAppAutostart", { appId }))) await rpc("SystemRpc.toggleAppAutostart", { appId, enable: false });
  if (shortcutTouched) {
    const live = (await command(desktop, "app.state.read", { id: "desktop.shortcuts.state" })).data.value;
    assert.equal(live.workspace, shortcuts.workspace, "Do not clean a replacement workspace");
    if (live.appIds.includes(appId)) await command(desktop, "desktop.shortcut.app.present.set", { appId, workspace: shortcuts.workspace, value: false });
  }
}
assert.deepEqual(await rpc("DesktopWindowRpc.getPinnedAppIds"), originalPins, "Pins changed while opening menu");
assert.deepEqual(windowIds(await rpc("DesktopWindowRpc.listWindows")), originalWindows, "App windows changed while opening menu");
assert.deepEqual(await rpc("OSConfigurationRpc.getSettings", { name: "dock" }), originalDock, "Other dock settings changed");
if (mode === "startup") assert.deepEqual(await rpc("SystemRpc.listStartupApps"), originalStartup);
if (mode === "shortcuts") assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(originalCanvas));
process.stdout.write(JSON.stringify({ ok: true, scope: mode === "shortcuts" ? "owned semantic/human shortcut membership with full original layout preservation" : mode === "startup" ? "owned human startup add/remove, owning readback and original entry preservation" : mode === "pins" ? "mounted human unpin and exact RPC repin with persisted proof and full dock restoration" : "dock menu open only, stale dock and active popup rejection, human context binding, pins/windows unchanged and cleanup", appId, semanticVerified, humanVerified, pinVerified, startupVerified, shortcutVerified, exactTarget: { controllerInstanceId: panel.controllerInstanceId, generation: panel.generation }, cleanup: true }) + "\n");
