import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile), uid = process.argv[2];
assert.match(uid || "", /^\d+$/);
const mode = process.argv[3] || "native";
assert.ok(["native", "context"].includes(mode));
async function cli(args) { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
const rpc = (method, value = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
const exact = value => Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, value[key]]));
const panel = exact(await cli(["ui", "resolve", "--surface", "shell:panel"]));
const host = exact(await cli(["ui", "resolve", "--surface", "shell:system_overlay"]));
const desktop = exact(await cli(["ui", "resolve", "--surface", "desktop"]));
const command = async (target, id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
const overlay = async () => (await command(host, "app.state.read", { id: "desktop.overlay.state" })).data.value;
assert.equal((await overlay()).activeComponent, null, "Refuse user-owned popup");
const state = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(panel), "command", "app.state.read", "--value", '{"id":"desktop.panel.state"}']), panel, "app.state.read").data.value;
const before = await rpc("DesktopWindowRpc.listWindows"), appId = "org.appmage.Calculator";
assert.equal(before.some(win => win.appId === appId), false, "Refuse existing Calculator windows");
const identities = values => values.map(win => `${win.id}:${win.nativeIncarnation}`).sort();
const originalPins = await rpc("DesktopWindowRpc.getPinnedAppIds");
const previousActive = before.find(win => win.active);
const directory = await mkdtemp("/tmp/appmage-dock-native-"), owned = new Map();
const checks = [];
const ownedMenus = new Set();
let dockIdentity;
async function wait(probe, message) {
  const deadline = Date.now() + 15000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 60)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function windowFor(instance) {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === appId && win.windowInstanceId === instance);
  assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET");
  const win = matches[0], observed = owned.get(instance);
  if (win && observed) assert.deepEqual([win.id, win.nativeIncarnation], [observed.id, observed.nativeIncarnation], "STALE_TARGET");
  return win;
}
async function launch() {
  const instance = `dock-native-${crypto.randomUUID()}`;
  owned.set(instance, null);
  const result = await rpc("DesktopAppRegistryRpc.launchApp", { id: appId, startupIntent: "new", windowInstanceId: instance });
  assert.equal(result.success, true); assert.equal(result.windowInstanceId, instance);
  const win = await wait(async () => { const value = await windowFor(instance); return value?.nativeIncarnation ? value : null; }, "Owned native window did not appear");
  owned.set(instance, { id: win.id, nativeIncarnation: win.nativeIncarnation });
  await wait(async () => {
    const surfaces = await cli(["ui", "surfaces", "--compact"]);
    const matches = surfaces.filter(item => item.appId === appId && item.windowInstanceId === instance);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET"); return matches[0]?.readinessPhase === "ready";
  }, "Owned app did not become ready");
  return instance;
}
async function evaluate(code) {
  const file = `${directory}/step.js`;
  await writeFile(file, `const panels = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopPanel');
    if (panels.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const dock = panels[0].applets.get(${JSON.stringify(dockIdentity.id)})?.dockComponent;
    if (dock?.agentDockInstanceId !== ${JSON.stringify(dockIdentity.instanceId)} || !dock.element?.isConnected) throw new Error('STALE_TARGET');
    ${code}`);
  return cli(["ui", "eval", file, "--surface", panel.controllerInstanceId]);
}
const iconCode = `const icons = [...dock.element.querySelectorAll('.os-dock-icon')].filter(node => node.dataset.appId === ${JSON.stringify(appId)});
  if (icons.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const icon = icons[0];`;
async function openMenu() {
  const requestId = `dock-context-${crypto.randomUUID()}`;
  ownedMenus.add(requestId);
  const opened = await command(panel, "desktop.dock.context.open", { appletId: dockIdentity.id, dockInstanceId: dockIdentity.instanceId, appId, requestId });
  assert.equal(opened.verification.passed, true);
  const current = await overlay(); assert.equal(current.target?.requestId, requestId);
  return current.target;
}
async function clickMenu(target, action, recordId = null) {
  const file = `${directory}/menu-click.js`;
  await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const owner = owners[0];
    if (owner.activeTransient?.requestId !== ${JSON.stringify(target.requestId)} || owner.activeTransient?.generation !== ${JSON.stringify(target.generation)}) throw new Error('STALE_TARGET');
    const controls = [...document.querySelectorAll('[data-command-id]')].filter(node => node.isConnected && !node.disabled && node.dataset.commandId === ${JSON.stringify(action)} && (${JSON.stringify(recordId)} === null || node.dataset.recordId === ${JSON.stringify(recordId)}));
    if (controls.length !== 1) throw new Error('AMBIGUOUS_TARGET'); controls[0].click(); return { dispatched: true };`);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
  await wait(async () => (await overlay()).target?.requestId !== target.requestId, "Owned menu did not close");
}
try {
  const first = await launch();
  dockIdentity = await wait(async () => {
    const candidates = (await state()).applets.filter(item => item.mounted && item.dock?.appIds.includes(appId));
    assert.ok(candidates.length <= 1, "AMBIGUOUS_TARGET"); return candidates[0] && { id: candidates[0].id, instanceId: candidates[0].dock.instanceId };
  }, "Owned application icon not rendered");
  const firstWindow = await windowFor(first);
  assert.deepEqual(await evaluate(`try { await dock.performCompositorAction(${JSON.stringify({ id: firstWindow.id, nativeIncarnation: `stale-${firstWindow.nativeIncarnation}` })}, 'activate'); return { code: 'NO_REFUSAL' }; }
    catch (error) { return { code: error.code }; }`), { code: "STALE_TARGET" });
  assert.deepEqual(await evaluate(`${iconCode} icon.click(); return { dispatched: true };`), { dispatched: true });
  await wait(async () => (await windowFor(first))?.minimized === true, "Human dock click did not minimize owned window");
  checks.push("human-minimize");
  await evaluate(`${iconCode} icon.click(); return { dispatched: true };`);
  await wait(async () => { const win = await windowFor(first); return win?.active && win.minimized === false; }, "Human dock click did not restore owned window");
  checks.push("human-restore-native-lock");
  const second = await launch();
  if (mode === "context") {
    const focusMenu = await openMenu();
    await clickMenu(focusMenu, "focus_instance", firstWindow.id);
    await wait(async () => (await windowFor(first))?.active === true, "Context menu did not activate exact owned window");
    checks.push("human-context-focus-native-lock");
    const closeMenu = await openMenu();
    const snapshotFile = `${directory}/menu-snapshot.js`;
    await writeFile(snapshotFile, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(closeMenu.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(closeMenu.generation)}) throw new Error('STALE_TARGET');
      return owners[0].activeTransient.props;`);
    const snapshot = await cli(["ui", "eval", snapshotFile, "--surface", host.controllerInstanceId]);
    assert.equal(snapshot.appId, appId);
    assert.equal(snapshot.items.find(item => item.action === "close_all").targets.length, 2);
    const late = await launch();
    // Launch naturally dismisses a focus-loss menu. Redisplay only its captured
    // production model, not a newly enumerated/rebuilt Close All list.
    const current = await overlay();
    if (current.target?.requestId === closeMenu.requestId) await rpc("DesktopWindowRpc.closeTransientSurface", { ...closeMenu, reason: "owned-snapshot-redisplay" });
    assert.equal((await overlay()).activeComponent, null, "Do not replace an unrelated popup");
    const snapshotId = `dock-snapshot-${crypto.randomUUID()}`; ownedMenus.add(snapshotId);
    const reopened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId: snapshotId, component: "context_menu", lane: "interactive", requireIdle: true,
      expectedController: host, source: { appId, coordinateSpace: "screen" }, anchor: { x: 10, y: 10, width: 0, height: 0 }, props: snapshot });
    assert.equal(reopened.success, true);
    const snapshotTarget = await wait(async () => { const value = await overlay(); return value.target?.requestId === snapshotId && value.menu?.mounted ? value.target : null; }, "Snapshot menu did not mount");
    await clickMenu(snapshotTarget, "close_all");
    await wait(async () => !(await windowFor(first)) && !(await windowFor(second)), "Close All did not close its owned snapshot");
    assert.ok(await windowFor(late), "Close All adopted a later window");
    checks.push("human-close-snapshot-late-window-preserved");
  } else {
  await wait(async () => (await evaluate(`return { count: dock.runningStates[${JSON.stringify(appId)}]?.windows?.length || 0 };`)).count === 2, "Dock did not observe both owned windows");
  await evaluate(`${iconCode} icon.click(); return { dispatched: true };`);
  await wait(async () => (await windowFor(first))?.active === true, "Human dock cycle did not activate first owned window");
  checks.push("human-cycle");
  await rpc("DesktopWindowRpc.performAction", { id: owned.get(second).id, expectedIncarnation: owned.get(second).nativeIncarnation, action: "activate" });
  await wait(async () => (await windowFor(second))?.active === true, "Owned second window activation failed");
  await evaluate(`${iconCode} icon.dispatchEvent(new MouseEvent('mouseenter')); return { dispatched: true };`);
  await wait(async () => (await evaluate(`return { count: document.querySelectorAll('.dock-previews-container .preview-item').length };`)).count === 2, "Human hover previews did not mount");
  await evaluate(`const items = [...document.querySelectorAll('.dock-previews-container .preview-item')].filter(node => node.dataset.winId === ${JSON.stringify(firstWindow.id)});
    if (items.length !== 1) throw new Error('AMBIGUOUS_TARGET'); items[0].click(); return { dispatched: true };`);
  await wait(async () => (await windowFor(first))?.active === true, "Owned preview activation did not reach compositor");
  checks.push("human-preview-native-lock");
  const literal = "Literal <b>owned dock</b>";
  const rendered = await evaluate(`${iconCode}
    const windows = dock.runningStates[${JSON.stringify(appId)}].windows.map(win => win.id === ${JSON.stringify(firstWindow.id)} ? { ...win, title: ${JSON.stringify(literal)} } : win);
    dock.showHoverPreviews(icon, windows);
    const items = [...document.querySelectorAll('.dock-previews-container .preview-item')].filter(node => node.dataset.winId === ${JSON.stringify(firstWindow.id)});
    if (items.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    return { title: items[0].querySelector('.preview-title').textContent, markupChildren: items[0].querySelector('.preview-title').children.length };`);
  assert.deepEqual(rendered, { title: literal, markupChildren: 0 });
  checks.push("literal-owned-preview-renderer");
  }
} finally {
  try {
    const current = await overlay();
    if (ownedMenus.has(current.target?.requestId)) await rpc("DesktopWindowRpc.closeTransientSurface", { ...current.target, reason: "owned-dock-context-cleanup" });
    if (dockIdentity) await evaluate("dock.hideHoverPreviews(); dock.clearHidePreviewsTimer(); return { cleaned: true };");
    for (const [instance, observed] of owned) {
      const win = await windowFor(instance);
      if (win) {
        assert.ok(observed, "Unconfirmed owned native identity requires investigation");
        await rpc("DesktopWindowRpc.performAction", { id: win.id, expectedIncarnation: observed.nativeIncarnation, action: "close" });
        await wait(async () => !(await windowFor(instance)), "Owned native window cleanup failed");
      }
    }
    if (previousActive) {
      const current = (await rpc("DesktopWindowRpc.listWindows")).find(win => win.id === previousActive.id && win.nativeIncarnation === previousActive.nativeIncarnation);
      if (current) await rpc("DesktopWindowRpc.performAction", { id: current.id, expectedIncarnation: current.nativeIncarnation, action: "activate" });
    }
    assert.deepEqual(identities(await rpc("DesktopWindowRpc.listWindows")), identities(before));
    assert.deepEqual(await rpc("DesktopWindowRpc.getPinnedAppIds"), originalPins);
    await state();
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(JSON.stringify({ ok: true, scope: mode === "context" ? "Owned dock context focus and finite Close All snapshot; not whole dock" : "Owned dock native minimize/restore/cycle/preview and stale refusal; not whole dock", exactTarget: panel, desktopTarget: desktop, checks, cleanup: true }) + "\n");
