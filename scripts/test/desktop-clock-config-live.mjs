// Existing Clock/World preferences through the production contract and mounted form.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2], mode = process.argv[3] || "clock";
assert.match(uid || "", /^\d+$/u); assert.ok(["clock", "world", "world-install"].includes(mode));
const type = mode === "clock" ? "clock" : "world";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || result?.error || (cause.stderr || cause.message).slice(0, 400)), { code: step?.code || result?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "desktop"]);
assert.equal(target.readinessPhase, "ready");
const command = async (id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id).data;
const state = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
const initial = await state("desktop.widgets.state"), savedBefore = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
assert.ok(Array.isArray(savedBefore.widgets), "Require persisted baseline");
const widgetId = `clock-config-owned-${crypto.randomUUID()}`, widgetTarget = { widgetId, workspace: initial.workspace };
const directory = await mkdtemp("/tmp/appmage-clock-config-");
async function evaluate(code) {
  const file = `${directory}/step.js`; await writeFile(file, code);
  return cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
}
const ownerCode = `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
  if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0];`;
assert.deepEqual(await evaluate(`${ownerCode} return { composer: Boolean(owner.element.querySelector('.desktop-composer')) };`), { composer: false }, "Refuse user composer");
let contentId = null, ownsInstall = false;
const tasks = [], contentBefore = type === "world" ? (await rpc("AppCenterRpc.getContentExtensions")).installed : null;
const checks = [];
try {
  if (!initial.catalog.some(item => item.type === type && item.installed)) {
    assert.equal(mode, "world-install", "Explicit owned content installation required");
    assert.equal(savedBefore.widgets.some(item => item.type === type), false, "Refuse changing content used by existing widgets");
    assert.equal(savedBefore.widgetFavorites?.includes(type) || false, false, "Refuse existing favorite");
    const catalog = await rpc("AppCenterRpc.search", { provider: "appmage", query: type });
    const matches = (catalog.apps || []).filter(item => item.contentType === "widget" && item.runtimeId === type);
    assert.equal(matches.length, 1, "Require exact trusted content catalog identity"); contentId = matches[0].id;
    assert.equal(contentBefore.includes(contentId), false);
    const details = await rpc("AppCenterRpc.getAppDetails", { provider: "appmage", appId: contentId });
    assert.equal(details.runtimeId, type); assert.equal(details.contentType, "widget");
    ownsInstall = true;
    const installed = await rpc("AppCenterRpc.install", { provider: "appmage", appId: contentId });
    assert.equal(installed.success, true); if (installed.taskId) tasks.push(installed.taskId);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await state("desktop.widgets.state")).catalog.some(item => item.type === type && item.installed)) await new Promise(resolve => setTimeout(resolve, 50));
  }
  await command("desktop.widget.create", { type, ...widgetTarget });
  const change = { zones: ["UTC", "Asia/Calcutta"], ...(type === "clock" ? { showWeather: false, location: "Owned test place", latitude: 0, longitude: 0 } : {}) };
  await command("desktop.widget.clock.configure", { ...widgetTarget, value: change });
  const expected = { type, ...change };
  assert.deepEqual(await state("desktop.widget.clock.state", widgetTarget), expected);
  const persisted = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId);
  for (const [key, value] of Object.entries(change)) assert.deepEqual(persisted[key], value);
  const loaded = await evaluate(`${ownerCode}
    const widget = owner.layout.widgets.find(item => item.id === ${JSON.stringify(widgetId)});
    const normalized = owner.normalizeLayout({ widgets: [structuredClone(widget)] }).widgets.find(item => item.id === widget.id);
    const card = [...document.querySelectorAll('[data-widget-id]')].find(item => item.dataset.widgetId === widget.id);
    return { preferences: owner.widgetClockValues(normalized), mounted: Boolean(card?.isConnected), weatherHidden: !card?.querySelector('.widget-weather-summary') };`);
  assert.deepEqual(loaded.preferences, expected); assert.equal(loaded.mounted, true); assert.equal(loaded.weatherHidden, true);
  checks.push("semantic-saved-and-loaded-preferences");
  await assert.rejects(command("desktop.widget.clock.configure", { ...widgetTarget, value: { zones: ["Not/A_Timezone"] } }), { code: "INVALID_TIME_ZONE" });
  await assert.rejects(command("desktop.widget.clock.configure", { ...widgetTarget, workspace: "stale", value: { zones: [] } }), { code: "STALE_TARGET" });
  if (type === "world") await assert.rejects(command("desktop.widget.clock.configure", { ...widgetTarget, value: { showWeather: false } }), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual(await state("desktop.widget.clock.state", widgetTarget), expected);
  checks.push("invalid-and-stale-refusal-without-mutation");
  const human = await evaluate(`${ownerCode}
    const matches = owner.layout.widgets.filter(item => item.id === ${JSON.stringify(widgetId)});
    if (matches.length !== 1 || owner.currentWorkspaceKey !== ${JSON.stringify(initial.workspace)}) throw new Error('STALE_TARGET');
    if (owner.element.querySelector('.desktop-composer')) throw new Error('Refuse user composer');
    owner.showWidgetConfiguration(matches[0]); const dialog = owner.element.querySelector('.widget-config-composer');
    dialog.dataset.ownedClockConfig = ${JSON.stringify(widgetId)};
    const form = dialog.querySelector('form'), before = JSON.stringify(matches[0]);
    form.querySelector('[name=zones]').value = 'Not/A_Timezone'; form.requestSubmit();
    const refused = owner.element.contains(dialog) && dialog.querySelector('[role=alert]')?.textContent === 'INVALID_TIME_ZONE' && JSON.stringify(matches[0]) === before;
    if (!refused) throw new Error('Invalid form changed preferences');
    form.querySelector('[name=zones]').value = 'UTC\\nEurope/Berlin';
    if (${JSON.stringify(type)} === 'clock') { form.querySelector('[name=showWeather]').checked = false; form.querySelector('[name=location]').value = 'Owned human place'; form.querySelector('[name=latitude]').value = '0'; form.querySelector('[name=longitude]').value = '0'; }
    form.requestSubmit(); await owner.rerenderPromise; await owner.flushLayout();
    return { refused, closed: !owner.element.contains(dialog) };`);
  assert.deepEqual(human, { refused: true, closed: true });
  const humanExpected = { type, zones: ["UTC", "Europe/Berlin"], ...(type === "clock" ? { showWeather: false, location: "Owned human place", latitude: 0, longitude: 0 } : {}) };
  assert.deepEqual(await state("desktop.widget.clock.state", widgetTarget), humanExpected);
  const humanSaved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId);
  for (const [key, value] of Object.entries(humanExpected)) assert.deepEqual(humanSaved[key], value);
  checks.push("mounted-form-refusal-and-saved-configuration");
} finally {
  try {
    await evaluate(`${ownerCode}
      const dialog = owner.element.querySelector('.widget-config-composer');
      if (dialog?.dataset.ownedClockConfig === ${JSON.stringify(widgetId)}) dialog.remove(); return { cleaned: true };`);
    const current = await state("desktop.widgets.state");
    if (current.widgets.some(item => item.id === widgetId)) { assert.equal(current.workspace, initial.workspace); await command("desktop.widget.remove", widgetTarget); }
    if (ownsInstall && (await rpc("AppCenterRpc.getContentExtensions")).installed.includes(contentId)) {
      assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.some(item => item.type === type), false);
      const removed = await rpc("AppCenterRpc.uninstall", { provider: "appmage", appId: contentId });
      assert.equal(removed.success, true); if (removed.taskId) tasks.push(removed.taskId);
    }
    for (const id of tasks) assert.equal((await rpc("TaskRunnerRpc.removeTask", { id })).success, true);
    if (contentBefore) assert.deepEqual((await rpc("AppCenterRpc.getContentExtensions")).installed.sort(), [...contentBefore].sort());
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(savedBefore), "Original layout changed");
  } finally { await rm(directory, { recursive: true, force: true }); }
}
const after = await cli(["ui", "resolve", "--surface", "desktop"]);
assert.equal(after.controllerInstanceId, target.controllerInstanceId); assert.equal(after.generation, target.generation);
process.stdout.write(`${JSON.stringify({ ok: true, type, checks, target: { controllerInstanceId: target.controllerInstanceId, generation: target.generation }, cleanup: true, scope: "existing preferences and mounted form; not weather network delivery or full desktop qualification" }, null, 2)}\n`);
