import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2], mode = process.argv[3] || "metrics"; assert.match(uid || "", /^\d+$/u); assert.ok(["metrics", "settings"].includes(mode));
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || result?.error || (cause.stderr || cause.message).slice(0, 400)), { code: step?.code || result?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "desktop"]); assert.equal(target.readinessPhase, "ready");
const command = async (id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id).data;
const state = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
const initial = await state("desktop.widgets.state"), savedBefore = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
assert.ok(Array.isArray(savedBefore.widgets));
const originalWindows = mode === "settings" ? await rpc("DesktopWindowRpc.listWindows") : null;
if (originalWindows) assert.equal(originalWindows.some(item => item.appId === "org.appmage.Settings"), false, "Refuse existing user Settings window");
const widgetId = `system-widget-owned-${crypto.randomUUID()}`, widgetTarget = { widgetId, workspace: initial.workspace };
const directory = await mkdtemp("/tmp/appmage-system-widget-");
async function evaluate(code) { const file = `${directory}/step.js`; await writeFile(file, code); return cli(["ui", "eval", file, "--surface", target.controllerInstanceId]); }
const ownerCode = `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
  if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0];`;
const cardCode = `const cards = [...owner.element.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
  if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const card = cards[0];`;
assert.deepEqual(await evaluate(`${ownerCode} return { composer: Boolean(owner.element.querySelector('.desktop-composer')) };`), { composer: false });
async function verifyMetrics(expected) {
  assert.deepEqual(await state("desktop.widget.system.state", widgetTarget), { metrics: expected });
  const saved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId);
  assert.deepEqual(saved.metrics, expected);
  const rendered = await evaluate(`${ownerCode}
    const currentCard = () => [...owner.element.querySelectorAll('[data-widget-id]')].find(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
    for (const deadline = Date.now() + 5000; Date.now() < deadline && !currentCard()?.querySelector('.system-widget-health');) await new Promise(resolve => setTimeout(resolve, 25));
    const card = currentCard();
    if (!card?.querySelector('.system-widget-health')) throw new Error('TARGET_NOT_READY: live metrics not rendered ' + JSON.stringify({ connected: card?.isConnected, snapshot: Boolean(owner.systemMetricsSnapshot?.summary), skeleton: Boolean(card?.querySelector('.system-widget-skeleton')), cardClass: card?.className, bodyClass: card?.querySelector('.widget-body')?.className, bodyChildren: [...(card?.querySelector('.widget-body')?.children || [])].map(item => item.className), cached: Boolean(card?.querySelector('.widget-body')?.dataset.systemRenderKey) }));
    return [...card.querySelectorAll('[data-system-metric]')].map(item => item.dataset.systemMetric);`);
  assert.deepEqual(rendered, expected);
}
const checks = [];
const ownedWindows = [];
async function closeWindow(native) {
  const current = (await rpc("DesktopWindowRpc.listWindows")).find(item => item.windowInstanceId === native.windowInstanceId);
  if (!current) return;
  assert.equal(current.id, native.id); assert.equal(current.nativeIncarnation, native.nativeIncarnation);
  await rpc("DesktopWindowRpc.performAction", { id: native.id, expectedIncarnation: native.nativeIncarnation, action: "close" });
  for (const deadline = Date.now() + 10000; Date.now() < deadline && (await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === native.windowInstanceId);) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === native.windowInstanceId), false);
}
async function readyView(view) {
  let native;
  for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
    const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Settings");
    assert.ok(matches.length <= 1, "Ambiguous Settings window");
    if (matches[0]?.windowInstanceId && matches[0].nativeIncarnation) { native = matches[0]; if (!ownedWindows.some(item => item.windowInstanceId === native.windowInstanceId)) ownedWindows.push(native); break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(native, "Owned Settings launch must be observed");
  let ready;
  for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
    const matches = (await cli(["ui", "surfaces", "--compact"])).filter(item => item.appId === "org.appmage.Settings" && item.windowInstanceId === native.windowInstanceId);
    assert.ok(matches.length <= 1, "Ambiguous live Settings target");
    if (matches[0]?.readinessPhase === "ready" && matches[0].currentView === view) { ready = matches[0]; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Exact Settings ${view} internal view must be ready`);
  return native;
}
try {
  await command("desktop.widget.create", { type: "system", ...widgetTarget });
  if (mode === "settings") {
    let links;
    for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
      links = await state("desktop.widget.system.settings.state", widgetTarget);
      if (links.views.length === 4) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(links.views, ["wifi", "audio", "bluetooth", "display"]);
    for (const view of links.views) {
      const native = await command("desktop.widget.system.settings.open", { ...widgetTarget, view });
      ownedWindows.push(native);
      const ready = await readyView(view); assert.equal(ready.nativeIncarnation, native.nativeIncarnation); await closeWindow(ready);
      const clicked = await evaluate(`${ownerCode} ${cardCode}
        const buttons = [...card.querySelectorAll('[data-settings-tab]')].filter(item => item.dataset.settingsTab === ${JSON.stringify(view)});
        if (buttons.length !== 1 || buttons[0].dataset.command !== 'desktop.widget.system.settings.open') throw new Error('AMBIGUOUS_TARGET');
        buttons[0].click(); return { clicked: true };`);
      assert.deepEqual(clicked, { clicked: true }); await closeWindow(await readyView(view));
      checks.push(`semantic-and-mounted-${view}-exact-ready-internal-view`);
    }
  } else {
  await command("desktop.widget.system.metrics.set", { ...widgetTarget, value: [] }); await verifyMetrics([]);
  await command("desktop.widget.system.metrics.set", { ...widgetTarget, value: ["load", "cpu"] }); await verifyMetrics(["cpu", "load"]);
  checks.push("semantic-empty-and-selected-saved-rendered-preferences");
  await assert.rejects(command("desktop.widget.system.metrics.set", { ...widgetTarget, value: ["cpu", "cpu"] }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(command("desktop.widget.system.metrics.set", { ...widgetTarget, workspace: "stale", value: [] }), { code: "STALE_TARGET" });
  await verifyMetrics(["cpu", "load"]); checks.push("duplicate-and-stale-refusal");
  const human = await evaluate(`${ownerCode} ${cardCode}
    if (owner.element.querySelector('.desktop-composer')) throw new Error('Refuse user composer');
    card.querySelector('[data-widget-configure]').click(); const dialog = owner.element.querySelector('.widget-config-composer');
    if (!dialog) throw new Error('TARGET_NOT_READY: Configure did not open form'); dialog.dataset.ownedSystemWidget = ${JSON.stringify(widgetId)};
    const fields = [...dialog.querySelectorAll('[name=metric]')];
    if (fields.length !== 4) throw new Error('Missing metric controls');
    fields.forEach(field => { field.checked = field.value === 'memory'; field.dispatchEvent(new Event('change', { bubbles: true })); });
    dialog.querySelector('form').requestSubmit(); await owner.rerenderPromise; await owner.flushLayout();
    return { closed: !owner.element.contains(dialog) };`);
  assert.deepEqual(human, { closed: true }); await verifyMetrics(["memory"]);
  checks.push("mounted-configure-and-checkbox-form-saved-rendered-preferences");
  }
} finally {
  try {
    if (originalWindows) {
      for (const native of (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Settings")) if (!ownedWindows.some(item => item.windowInstanceId === native.windowInstanceId)) ownedWindows.push(native);
      for (const native of ownedWindows) await closeWindow(native);
      assert.deepEqual((await rpc("DesktopWindowRpc.listWindows")).map(item => [item.windowInstanceId, item.nativeIncarnation]).sort(), originalWindows.map(item => [item.windowInstanceId, item.nativeIncarnation]).sort());
    }
    await evaluate(`${ownerCode} const dialog = owner.element.querySelector('.widget-config-composer');
      if (dialog?.dataset.ownedSystemWidget === ${JSON.stringify(widgetId)}) dialog.remove(); return { cleaned: true };`);
    const current = await state("desktop.widgets.state");
    if (current.widgets.some(item => item.id === widgetId)) { assert.equal(current.workspace, initial.workspace); await command("desktop.widget.remove", widgetTarget); }
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(savedBefore), "Original layout changed");
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(`${JSON.stringify({ ok: true, mode, checks, target: { controllerInstanceId: target.controllerInstanceId, generation: target.generation }, cleanup: true, scope: mode === "settings" ? "existing four Settings shortcuts, exact native/ready internal views, no settings mutation" : "existing metric preferences and mounted form, not sensor accuracy" }, null, 2)}\n`);
