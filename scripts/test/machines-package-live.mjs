// TASK-518 structural proof only: read compute inventory, mutate owned UI tabs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Machines", uid = process.argv[2], KEY = "appmage.machines.tabsSession";
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "machines-package-test-"));
const windowInstanceId = `machines-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsMachinesApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, originalSession, expectedSession, baseline, failure, failureContext, attempted = false, isolated = false, cleanup = false, loadFailures = [];
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data; try { data = JSON.parse(error.stdout); } catch {}
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || error.stderr || error.message), { code: step?.code || data?.code });
  }
}
const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = () => cli(["ui", "surfaces", "--compact"]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
async function wait(check, label) {
  const deadline = Date.now() + 20000;
  for (;;) { const value = await check(); if (value) return value; assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 100)); }
}
async function evaluate(owner, code) {
  const file = path.join(scratch, `${crypto.randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code }] }));
  const result = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(result.ok, true); assert.equal(result.generation, owner.generation, "STALE_TARGET");
  return result.results[0].value;
}
const saved = () => evaluate(desktop, `return localStorage.getItem(${JSON.stringify(KEY)});`);
async function command(id, input = {}) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async (id = "machines.state", input = {}) => (await command("app.state.read", { id, input })).value;
async function entities() {
  const result = {};
  for (const [kind, name] of [["environments", "Environment"], ["workloads", "Workload"], ["components", "Component"], ["resources", "Resource"], ["blueprints", "Blueprint"]]) {
    const rows = await rpc(`Machines${name}Rpc.list`, { scope: "user" });
    assert.ok(Array.isArray(rows), `${kind} read must use the private backend`);
    result[kind] = rows.map(row => row.id).sort();
  }
  return result;
}
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Machines must become operationally ready");
  launchMs.push(Date.now() - start);
  const current = await state(); assert.equal(current.ready, true); assert.notEqual(current.load.status, "loading"); loadFailures = current.load.failed;
}
async function close() {
  expectedSession = await saved();
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc });
  attempted = false; assert.equal(await saved(), expectedSession, "Closing owner changed the tab-session fingerprint");
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "MACHINES_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "MACHINES_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  baseline = await entities(); originalSession = await saved();
  await evaluate(desktop, `localStorage.removeItem(${JSON.stringify(KEY)});return true;`); isolated = true;
  await open();
  const mounted = await evaluate(target, `${rootCode}return {route:location.pathname,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.length,states:c.applicationContract.describe().states.length,header:Boolean(c.header?.container?.isConnected),css:getComputedStyle(document.documentElement).getPropertyValue('--machines-health-running').trim()};`);
  assert.equal(mounted.route, "/machines"); assert.equal(mounted.mirror, false); assert.equal(mounted.commands, 42); assert.equal(mounted.states, 2);
  assert.equal(mounted.header, true); assert.equal(mounted.css, "#10b981"); jobs.push("owned-package-and-style-mount");
  for (const kind of ["environments", "workloads", "components", "resources", "blueprints", "images", "operations"]) {
    const page = await state("machines.inventory", { kind, limit: 1 });
    assert.equal(page.kind, kind); assert.ok(page.rows.length <= 1); assert.equal(page.ready, true);
  }
  for (const type of ["images", "blueprints", "launchpad"]) {
    await command("machines.scope.select", { type });
    assert.equal((await state()).activeTab.scope.type, type);
    assert.equal(await evaluate(target, "return location.pathname;"), "/machines");
  }
  const before = await state(), newTab = await command("machines.tab.new");
  await command("machines.tab.rename", { tabId: newTab.tabId, title: "Owned migration tab" });
  assert.equal((await state()).activeTab.title, "Owned migration tab");
  await command("machines.tab.select", { tabId: before.activeTab.id });
  await command("machines.tab.close", { tabId: newTab.tabId });
  const count = (await state()).tabCount;
  await evaluate(target, `${rootCode}if(!c.addTabButton?.isConnected)throw new Error('CONTROL_NOT_FOUND');c.addTabButton.click();return true;`);
  const human = await wait(async () => { const value = await state(); return value.tabCount === count + 1 ? value : null; }, "Mounted Add Tab must use the same executor");
  await command("machines.tab.close", { tabId: human.activeTab.id }); jobs.push("human:add-tab");
  await assert.rejects(command("machines.tab.select", { tabId: "not-an-owned-tab" }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(command("machines.scope.select", { type: "images", extra: true }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "machines.tab.new", "--value", "{}"]));
  assert.ok((await command("app.events.read")).events.some(row => row.stateId === "machines.state")); jobs.push("events-invalid-and-stale-refusal");
  const first = target; await close(); await open(); assert.notEqual(target.controllerInstanceId, first.controllerInstanceId); jobs.push("fresh-remount");
} catch (error) {
  failure = error;
  const rows = (await surfaces().catch(() => [])).filter(row => row.windowInstanceId === windowInstanceId);
  if (rows.length === 1) failureContext = await evaluate(rows[0], `return {route:location.pathname,mount:Boolean(document.getElementById('machines-app-host')),components:Object.values(app.layoutEngine?.componentManager?.componentInstances||{}).map(c=>c.constructor.name)};`).catch(() => null);
}
finally {
  try {
    if (attempted) await close();
    assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "Concurrent Machines window; refuse session restoration");
    assert.ok(!(await surfaces()).some(row => row.appId === APP), "Concurrent Machines controller; refuse session restoration");
    if (baseline) assert.deepEqual(await entities(), baseline, "Unrelated compute entity membership changed");
    if (isolated) {
      assert.equal(await saved(), expectedSession ?? null, "Concurrent session change; refuse restoration");
      await evaluate(desktop, `${originalSession === null ? `localStorage.removeItem(${JSON.stringify(KEY)});` : `localStorage.setItem(${JSON.stringify(KEY)},${JSON.stringify(originalSession)});`}return true;`);
      assert.equal(await saved(), originalSession);
    }
    await rm(scratch, { recursive: true, force: true }); cleanup = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureContext, exactTarget: target, jobs, launchMs, loadFailures, cleanup,
  scope: "Machines package/UI migration only. No compute creation, lifecycle mutation, image downloads, terminal execution or native approval. Full engine/account/hardware qualification remains separate." })}\n`);
process.exitCode = failure ? 1 : 0;
