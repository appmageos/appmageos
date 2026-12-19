// TASK-518: owned empty-thread Assistant window; no inference, approval or audio.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Agent", uid = process.argv[2], KEY = "appmage:agent:lastThreadId";
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "agent-package-test-"));
const windowInstanceId = `agent-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsAgentApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, preferences, expectedLast, failure, failureContext, attempted = false, checkedEmpty = false, cleanup = false;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data;
    for (const output of [error.stdout, error.stderr]) { try { data = JSON.parse(output); break; } catch {} }
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || data?.error || error.stderr || error.message), { code: step?.code || data?.code });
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
  const response = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(response.ok, true); assert.equal(response.generation, owner.generation, "STALE_TARGET");
  return response.results[0].value;
}
async function command(id, input = {}) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async () => (await command("app.state.read", { id: "agent.state", input: {} })).value;
const saved = () => evaluate(desktop, `return Object.fromEntries(Object.keys(localStorage).filter(key=>key.startsWith('appmage:agent:')||key.startsWith('appmage.agent.')).sort().map(key=>[key,localStorage.getItem(key)]));`);
const withoutLast = value => Object.fromEntries(Object.entries(value).filter(([key]) => key !== KEY));
async function assertEmptyThreads() {
  const rows = await rpc("AiAgentRpc.listThreads");
  assert.ok(Array.isArray(rows)); assert.equal(rows.length, 0, "THREAD_PRESENT: refuse user-history fixture");
}
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Assistant must become operationally ready");
  launchMs.push(Date.now() - start);
  const current = await state(); assert.equal(current.phase, "ready"); assert.equal(current.messageCount, 0); assert.equal(current.voice.enabled, false);
  expectedLast = (await saved())[KEY] ?? null; assert.equal(expectedLast, current.threadId);
}
async function close() {
  // Launch may have written its new empty-view ID even if readiness failed.
  if (expectedLast === undefined && desktop) expectedLast = (await saved())[KEY] ?? null;
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc }); attempted = false;
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "ASSISTANT_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "ASSISTANT_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  await assertEmptyThreads(); checkedEmpty = true; preferences = await saved();
  await open();
  const mounted = await evaluate(target, `${rootCode}return {route:location.pathname,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.length,states:c.applicationContract.describe().states.length,children:[c.sidebar,c.timeline,c.composer].every(child=>child?.container?.isConnected),style:getComputedStyle(c.host).display,menus:c.agentMenuState().entries.map(entry=>entry.stableId).filter(Boolean)};`);
  assert.equal(mounted.route, "/agent"); assert.equal(mounted.mirror, false); assert.equal(mounted.commands, 1); assert.equal(mounted.states, 1);
  assert.equal(mounted.children, true); assert.equal(mounted.style, "flex"); assert.deepEqual(mounted.menus, ["agent.history.clear"]);
  await wait(() => evaluate(target, `return Boolean(window.hljs&&document.querySelector('script[src$="/agent/src/client/vendor/highlight.js"]')&&[...document.styleSheets].some(sheet=>sheet.href?.endsWith('/agent/src/client/vendor/highlight-theme.css')));`), "Private highlighter must load from its owning package");
  jobs.push("package-real-children-and-private-vendor-mount");
  for (const filter of ["pinned", "starred", "archived", "all"]) {
    await command("agent.sidebar.filter.set", { filter }); assert.equal((await state()).filter, filter);
  }
  await evaluate(target, `${rootCode}const button=c.sidebar.container.querySelector('.aga-sidebar-filter-btn');if(!button?.isConnected)throw new Error('CONTROL_NOT_FOUND');button.click();const option=c.sidebar.container.querySelector('[data-filter=pinned]');if(!option||c.sidebar._filterMenu.style.display!=='flex')throw new Error('CONTROL_NOT_FOUND');option.click();return true;`);
  await wait(async () => (await state()).filter === "pinned", "Human dropdown must use the same filter helper");
  jobs.push("human-sidebar-filter-binding"); await command("agent.sidebar.filter.set", { filter: "all" });
  await assert.rejects(command("agent.sidebar.filter.set", { filter: "invented" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "agent.sidebar.filter.set", "--value", JSON.stringify({ filter: "pinned" })]), { code: "STALE_TARGET" });
  assert.equal((await state()).filter, "all");
  assert.ok((await command("app.events.read")).events.some(row => row.stateId === "agent.state")); jobs.push("events-invalid-and-stale-refusal");
  const first = target; await close(); await open(); assert.notEqual(target.controllerInstanceId, first.controllerInstanceId);
  assert.equal((await state()).filter, "all"); jobs.push("fresh-remount");
} catch (error) {
  failure = error;
  const rows = (await surfaces().catch(() => [])).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
  if (rows.length === 1) failureContext = await evaluate(rows[0], `return {route:location.pathname,mount:Boolean(document.getElementById('agent-app-host')),components:Object.values(app.layoutEngine?.componentManager?.componentInstances||{}).map(c=>c.constructor.name)};`).catch(() => null);
} finally {
  try {
    if (attempted) await close();
    if (checkedEmpty) await assertEmptyThreads();
    if (preferences) {
      assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "Concurrent Assistant window; refuse restoration");
      assert.ok(!(await surfaces()).some(row => row.appId === APP), "Concurrent Assistant controller; refuse restoration");
      const current = await saved(); assert.deepEqual(withoutLast(current), withoutLast(preferences));
      assert.equal(current[KEY] ?? null, expectedLast !== undefined ? expectedLast : preferences[KEY] ?? null, "Concurrent thread preference; refuse restoration");
      await evaluate(desktop, `${Object.hasOwn(preferences, KEY) ? `localStorage.setItem(${JSON.stringify(KEY)},${JSON.stringify(preferences[KEY])});` : `localStorage.removeItem(${JSON.stringify(KEY)});`}return true;`);
      assert.deepEqual(await saved(), preferences);
    }
    await rm(scratch, { recursive: true, force: true }); cleanup = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureContext, exactTarget: target, jobs, launchMs, cleanup,
  scope: "Empty-thread Assistant package/private-vendor/filter/state/human-binding and remount only. No prompt, inference, history mutation, approval, microphone, voice or provider configuration. Full AI/account/tool qualification remains separate." })}\n`);
process.exitCode = failure ? 1 : 0;
