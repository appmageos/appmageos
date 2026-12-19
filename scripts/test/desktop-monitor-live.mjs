import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const configure = process.argv[3] === "configure";
const launch = process.argv[3] === "launch";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response; try { response = JSON.parse(error.stdout); } catch {}
    const failed = response?.results?.find(item => !item.ok);
    throw Object.assign(new Error(failed?.error || response?.error || "Monitor CLI failed"), { code: failed?.code || response?.code || "CLI_FAILED" });
  }
}
const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
if (launch) assert.ok(host.commands?.some(item => item.id === "desktop.monitor.task-manager.open"), "Installed launch contract is missing; sync before running this test");
const panel = configure ? await cli(["ui", "resolve", "--surface", "shell:panel"]) : null;
const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]), host, id).data;
const state = async id => (await command("app.state.read", { id })).value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse replacing user popup");
const directory = await mkdtemp("/tmp/appmage-monitor-live-");
let owned, originalView, baseline, baselinePanel, preferencesDirty = false, lastPreferences;
async function inspectPanel() {
  const current = await cli(["ui", "resolve", "--surface", "shell:panel"]);
  assert.equal(current.controllerInstanceId, panel.controllerInstanceId); assert.equal(current.generation, panel.generation);
  const file = `${directory}/panel.js`;
  await writeFile(file, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopPanel');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const monitor = owners[0].applets.get('systemmonitor');
    if (!monitor?.element?.isConnected) throw new Error('TARGET_NOT_READY');
    return { settings: JSON.stringify(monitor.settings), showIcons: monitor.settings.showIcons,
      metrics: monitor.settings.metrics, badgeIds: [...monitor.element.querySelectorAll('[data-metric]')].map(item => item.dataset.metric),
      iconCount: monitor.element.querySelectorAll('.system-monitor-badge-item .bi').length };
  `);
  return cli(["ui", "eval", file, "--surface", panel.controllerInstanceId]);
}
async function waitForPanel(showIcons, metrics) {
  const deadline = Date.now() + 5000;
  let current;
  do { current = await inspectPanel();
    if (current.showIcons === showIcons && JSON.stringify(current.metrics) === JSON.stringify(metrics) && JSON.stringify(current.badgeIds) === JSON.stringify(metrics) && current.iconCount === (showIcons ? metrics.length : 0)) return current;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error('Panel monitor did not show the confirmed preference');
}
async function clickPreference(selector, commandId) {
  const file = `${directory}/preference-human.js`;
  await writeFile(file, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const buttons = [...roots[0].instances.systemmonitor.element.querySelectorAll(${JSON.stringify(selector)})];
    if (buttons.length !== 1 || buttons[0].disabled || buttons[0].dataset.command !== ${JSON.stringify(commandId)}) throw new Error('Preference control is not uniquely actionable');
    buttons[0].click(); return { dispatched: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
}
async function waitForPreference(predicate) {
  const deadline = Date.now() + 5000;
  do { const current = await state("desktop.monitor.state"); if (predicate(current)) return current;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error('Human preference operation was not observed');
}
async function inspect(humanView) {
  const file = `${directory}/inspect.js`;
  await writeFile(file, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || owners[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const monitor = owners[0].instances.systemmonitor;
    if (!monitor?.element?.isConnected) throw new Error('TARGET_NOT_READY');
    ${humanView ? `
      const buttons = [...monitor.element.querySelectorAll('[data-monitor-view]')].filter(item => item.dataset.monitorView === ${JSON.stringify(humanView)});
      if (buttons.length !== 1 || buttons[0].dataset.command !== 'desktop.monitor.view.select') throw new Error('Missing production tab binding');
      buttons[0].click();
    ` : ""}
    const cpu = monitor.lastSnapshot?.summary?.cpuUsage;
    const gauge = monitor.element.querySelector('#sys-val-cpu');
    return { view: monitor.activeTab, persisted: localStorage.getItem('appmage.system-monitor.v2'), settings: JSON.stringify(monitor.settings),
      reloadedOrder: monitor.loadSettings().widgets.map(item => item.id),
      moveBoundariesDisabled: monitor.activeTab !== 'customize' ? null : (() => {
        const ids = monitor.settings.widgets.map(item => item.id);
        const buttons = [...monitor.element.querySelectorAll('[data-monitor-widget][data-monitor-direction]')];
        return buttons.find(item => item.dataset.monitorWidget === ids[0] && item.dataset.monitorDirection === 'up')?.disabled === true
          && buttons.find(item => item.dataset.monitorWidget === ids.at(-1) && item.dataset.monitorDirection === 'down')?.disabled === true;
      })(),
      cpuObserved: typeof cpu === 'number' && Number.isFinite(cpu), cpuGauge: gauge?.textContent || null, cpuExpected: typeof cpu === 'number' ? Math.round(cpu) + '%' : null };
  `);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
async function waitFor(view) {
  const deadline = Date.now() + 5000;
  do {
    const current = await state("desktop.monitor.state");
    if (current.active && (!view || current.view === view)) { assert.deepEqual(current.target, owned); return current; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error("Monitor state did not settle");
}
if (launch) {
  const appId = "org.appmage.TaskManager";
  const baselineWindows = await rpc("DesktopWindowRpc.listWindows");
  if (baselineWindows.some(item => item.appId === appId)) {
    await rm(directory, { recursive: true, force: true });
    assert.fail("Refuse touching an existing Task Manager");
  }
  let fixture;
  const windowIdentity = windows => windows.map(item => ({ id: item.id, nativeIncarnation: item.nativeIncarnation })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const wait = async (probe, message) => {
    const deadline = Date.now() + 10000;
    do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } while (Date.now() < deadline);
    throw new Error(message);
  };
  const observeFixture = async () => {
    const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === appId);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: Task Manager windows");
    if (!matches.length) return null;
    const current = matches[0];
    assert.equal(typeof current.nativeIncarnation, "string");
    if (fixture) assert.deepEqual({ id: current.id, nativeIncarnation: current.nativeIncarnation }, { id: fixture.id, nativeIncarnation: fixture.nativeIncarnation }, "STALE_TARGET: Task Manager native window replaced");
    else fixture = current;
    return current.windowInstanceId ? current : null;
  };
  try {
    for (const path of ["semantic", "human"]) {
      const requestId = `monitor-launch-${crypto.randomUUID()}`;
      const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "systemmonitor", deadlineMs: 30000 });
      assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
      await waitFor();
      const before = await inspect();
      if (path === "semantic") {
        await assert.rejects(command("desktop.monitor.task-manager.open", { target: { ...owned, generation: owned.generation + 1 } }), { code: "STALE_TARGET" });
        await command("desktop.monitor.task-manager.open", { target: owned });
      } else {
        // Exercise ordinary user dwell beyond the host's stale focus-loss grace.
        await new Promise(resolve => setTimeout(resolve, 1000));
        await clickPreference("#btn-launch-taskmgr", "desktop.monitor.task-manager.open");
      }
      const win = await wait(observeFixture, "Task Manager launch did not produce a settled window");
      await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== owned.requestId, "Launching popup did not close");
      const current = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
      assert.equal(current.controllerInstanceId, host.controllerInstanceId); assert.equal(current.generation, host.generation);
      const appTarget = await wait(async () => {
        try { return await cli(["ui", "resolve", "--app-id", appId, "--window", win.windowInstanceId]); }
        catch (error) { if (error.code !== "TARGET_NOT_FOUND" && error.code !== "TARGET_NOT_READY") throw error; return null; }
      }, "Task Manager UI did not register");
      await wait(async () => {
        const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(appTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "task-manager.state" })]), appTarget, "app.state.read");
        return result.data.value.ready === true;
      }, "Task Manager was not operationally ready");
      const file = `${directory}/preservation.js`;
      await writeFile(file, "return { persisted: localStorage.getItem('appmage.system-monitor.v2') };");
      assert.equal(fingerprint((await cli(["ui", "eval", file, "--surface", host.controllerInstanceId])).persisted), fingerprint(before.persisted));
      await observeFixture();
    }
  } finally {
    try {
      // Discover even if the launch command failed after creating its window.
      await observeFixture();
      if (fixture) {
        await rpc("DesktopWindowRpc.performAction", { id: fixture.id, expectedIncarnation: fixture.nativeIncarnation, action: "close" });
        await wait(async () => !(await rpc("DesktopWindowRpc.listWindows")).some(item => item.id === fixture.id && item.nativeIncarnation === fixture.nativeIncarnation), "Owned Task Manager did not close");
      }
      if (owned && (await state("desktop.overlay.state")).target?.requestId === owned.requestId) await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-monitor-launch-cleanup" });
      if (owned) await wait(async () => (await state("desktop.overlay.state")).target?.requestId !== owned.requestId, "Owned monitor cleanup did not settle");
      assert.deepEqual(windowIdentity(await rpc("DesktopWindowRpc.listWindows")), windowIdentity(baselineWindows), "Original window inventory must be preserved");
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  process.stdout.write(JSON.stringify({ ok: true, scope: "monitor Task Manager launch/reuse through semantic and actual human bindings, exact native identity, operational readiness and owned cleanup", target: { controllerInstanceId: host.controllerInstanceId, generation: host.generation }, restored: true }) + "\n");
  process.exit(0);
}
try {
  const requestId = `monitor-test-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "systemmonitor", behavior: { dismissOnFocusLoss: false }, deadlineMs: 30000 });
  assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
  const initial = await waitFor(); originalView = initial.view; baseline = await inspect();
  assert.ok(initial.widgets.length <= 6); assert.ok(initial.views.includes(originalView));
  await assert.rejects(command("desktop.monitor.view.select", { target: { ...owned, generation: owned.generation + 1 }, view: "customize" }), { code: "STALE_TARGET" });
  for (const view of ["customize", "performance"]) { await command("desktop.monitor.view.select", { target: owned, view }); await waitFor(view); }
  for (const view of ["customize", "performance"]) { await inspect(view); await waitFor(view); }
  if (configure) {
    baselinePanel = await inspectPanel();
    await command("desktop.monitor.view.select", { target: owned, view: "customize" });
    assert.equal((await inspect()).moveBoundariesDisabled, true);
    lastPreferences = baseline;
    preferencesDirty = true;
    await command("desktop.monitor.icons.set", { target: owned, enabled: !initial.showIcons });
    lastPreferences = await inspect();
    await waitForPanel(!initial.showIcons, JSON.parse(lastPreferences.settings).metrics);
    const humanFile = `${directory}/icons-human.js`;
    await writeFile(humanFile, `
      const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
      const button = roots[0].instances.systemmonitor.element.querySelector('#btn-toggle-icons');
      if (button?.dataset.command !== 'desktop.monitor.icons.set') throw new Error('Icons control is not command-bound');
      button.click(); return { dispatched: true };
    `);
    assert.deepEqual(await cli(["ui", "eval", humanFile, "--surface", host.controllerInstanceId]), { dispatched: true });
    const restoredIconsDeadline = Date.now() + 5000;
    while (Date.now() < restoredIconsDeadline && (await state("desktop.monitor.state")).showIcons !== initial.showIcons) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await state("desktop.monitor.state")).showIcons, initial.showIcons);
    lastPreferences = await inspect();
    await waitForPanel(initial.showIcons, JSON.parse(lastPreferences.settings).metrics);
    const widget = initial.widgets[0];
    for (const field of ["showApplet", "showGraph"]) {
      await command("desktop.monitor.widget.visibility.set", { target: owned, id: widget.id, field, enabled: !widget[field] });
      lastPreferences = await inspect();
      await waitForPanel(initial.showIcons, JSON.parse(lastPreferences.settings).metrics);
      await clickPreference(`#btn-toggle-${field === "showApplet" ? "applet" : "graph"}-${widget.id}`, "desktop.monitor.widget.visibility.set");
      await waitForPreference(current => current.widgets.find(item => item.id === widget.id)?.[field] === widget[field]);
      lastPreferences = await inspect();
    }
    const second = initial.widgets[1]; assert.ok(second);
    await command("desktop.monitor.widget.move", { target: owned, id: second.id, direction: "up" });
    lastPreferences = await inspect();
    await waitForPanel(initial.showIcons, JSON.parse(lastPreferences.settings).metrics);
    assert.equal((await state("desktop.monitor.state")).widgets[0].id, second.id);
    assert.equal(lastPreferences.reloadedOrder[0], second.id, 'Saved order must survive the production loader');
    await clickPreference(`[data-monitor-widget="${second.id}"][data-monitor-direction="down"]`, "desktop.monitor.widget.move");
    await waitForPreference(current => JSON.stringify(current.widgets.map(item => item.id)) === JSON.stringify(initial.widgets.map(item => item.id)));
    lastPreferences = await inspect();
    assert.deepEqual((await state("desktop.monitor.state")).widgets.map(item => item.id), initial.widgets.map(item => item.id));
    lastPreferences = await inspect();
    await command("desktop.monitor.view.select", { target: owned, view: "performance" });
  }
  const snapshotDeadline = Date.now() + 10000;
  let observed;
  do { observed = await state("desktop.monitor.state");
    if (observed.snapshotCoverage === "observed") break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < snapshotDeadline);
  assert.equal(observed.snapshotCoverage, "observed");
  assert.equal(typeof observed.cpuUsage, "number"); assert.equal(typeof observed.memoryTotalBytes, "number");
  const final = await inspect();
  if (!configure) assert.equal(fingerprint(final.persisted), fingerprint(baseline.persisted));
  assert.equal(fingerprint(final.settings), fingerprint(baseline.settings));
  assert.equal(final.cpuObserved, true);
  if (final.cpuGauge !== null) assert.equal(final.cpuGauge, final.cpuExpected);
} finally {
  try {
    if (owned && preferencesDirty) {
      const current = await inspect();
      if (lastPreferences) assert.equal(fingerprint(current.persisted), fingerprint(lastPreferences.persisted), "Refuse overwriting a concurrent preference change");
      const restoreFile = `${directory}/restore.js`;
      await writeFile(restoreFile, `
        const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
        const owner = roots[0].instances.systemmonitor;
        const original = ${JSON.stringify(baseline.persisted)};
        if (original === null) localStorage.removeItem('appmage.system-monitor.v2'); else localStorage.setItem('appmage.system-monitor.v2', original);
        owner.settings = owner.loadSettings(); owner.renderContent();
        window.dispatchEvent(new CustomEvent('system-monitor-settings-changed', { detail: owner.settings }));
        owner.appClient?.socket?.emit('system-monitor-settings-changed', ${JSON.stringify(baselinePanel ? JSON.parse(baselinePanel.settings) : {})});
        return { restored: localStorage.getItem('appmage.system-monitor.v2') === original };
      `);
      assert.deepEqual(await cli(["ui", "eval", restoreFile, "--surface", host.controllerInstanceId]), { restored: true });
      const restored = await inspect();
      assert.equal(fingerprint(restored.persisted), fingerprint(baseline.persisted)); assert.equal(fingerprint(restored.settings), fingerprint(baseline.settings));
      const restoredPanel = await waitForPanel(baselinePanel.showIcons, baselinePanel.metrics);
      assert.equal(fingerprint(restoredPanel.settings), fingerprint(baselinePanel.settings));
    }
    if (owned && originalView) await command("desktop.monitor.view.select", { target: owned, view: originalView });
  }
  finally { try { if (owned) await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-monitor-cleanup" }); }
    finally { await rm(directory, { recursive: true, force: true }); } }
}
const deadline = Date.now() + 5000;
while (Date.now() < deadline && (await state("desktop.overlay.state")).target?.requestId === owned.requestId) await new Promise(resolve => setTimeout(resolve, 50));
assert.notEqual((await state("desktop.overlay.state")).target?.requestId, owned.requestId);
process.stdout.write(JSON.stringify({ ok: true, scope: "monitor numeric state and internal views through semantic/human bindings, settings preservation and owned cleanup", configurationTested: configure, target: { surface: host.surface, controllerInstanceId: host.controllerInstanceId, generation: host.generation }, restored: true }) + "\n");
