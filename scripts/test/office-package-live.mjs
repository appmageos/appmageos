// TASK-518: isolate the saved tab key; mount only new, empty owned documents.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Office", uid = process.argv[2], KEY = "oof-tabs-state";
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "office-package-test-"));
const windowInstanceId = `office-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsOfficeApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, originalSession, expectedSession, failure, failureContext, attempted = false, isolated = false, cleanup = false;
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
  const deadline = Date.now() + 30000;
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
const state = async () => (await command("app.state.read", { id: "office.state", input: {} })).value;
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Office must become operationally ready");
  launchMs.push(Date.now() - start); assert.equal((await state()).phase, "ready");
}
async function close() {
  // Refuse to close an edited document; never bypass a native save prompt.
  if (target) assert.equal(await evaluate(target, `${rootCode}return c.documentTabs.some(tab=>tab.dirty);`), false, "DIRTY_OWNED_DOCUMENT");
  expectedSession = await saved();
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc }); attempted = false;
  // Native shutdown can persist its final owned tab state.
  expectedSession = await saved();
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "OFFICE_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "OFFICE_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]); originalSession = await saved();
  await evaluate(desktop, `localStorage.removeItem(${JSON.stringify(KEY)});return true;`); isolated = true;
  await open();
  const mounted = await evaluate(target, `${rootCode}return {route:location.pathname,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.length,states:c.applicationContract.describe().states.length,picker:Boolean(c.canvasHost.querySelector('.oof-picker-surface')),menus:c.agentMenuState().entries.map(entry=>entry.stableId).filter(Boolean)};`);
  assert.equal(mounted.route, "/office"); assert.equal(mounted.mirror, false); assert.equal(mounted.commands, 5); assert.equal(mounted.states, 1);
  assert.equal(mounted.picker, true); assert.ok(mounted.menus.includes("office.writer.new")); jobs.push("package-picker-and-menu-mount");
  const importVendors = await evaluate(target, `return Promise.all(${JSON.stringify([
    ["mammoth.browser.min.js", "5d4c0e7c9165d70b78f789c5274a2c7846d9e1c06ec19b69afa6ef45f789a3b9"],
    ["xlsx.full.min.js", "cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41"]
  ])}.map(async ([name,expected])=>{const response=await fetch('/app-packages/office/src/client/vendor/'+name);if(!response.ok)throw new Error('VENDOR_HTTP_'+response.status);const bytes=await response.arrayBuffer();const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');if(digest!==expected)throw new Error('VENDOR_DIGEST_MISMATCH');return {name,bytes:bytes.byteLength,sha256:digest};}));`);
  assert.equal(importVendors.length, 2); jobs.push("private-import-vendor-http-integrity");
  // RPC executes as the session user, not this root-run test transport. Probe
  // a unique absent child of shared /tmp, never the root-owned 0700 scratch dir.
  assert.deepEqual(await rpc("OfficeRpc.statFile", { path: `/tmp/${windowInstanceId}-absent.docx` }), { exists: false });
  jobs.push("lazy-private-rpc-read-only");
  await command("office.writer.new");
  await wait(async () => { const value = await state(); return value.activeTab?.writerReady && value.activeTab.docxExportReady; }, "Actual private Writer vendor/editor must initialize");
  assert.equal((await command("office.writer.find-text", "owned absent phrase")).matches, 0);
  assert.equal(await evaluate(target, `${rootCode}const adapter=c.tabAdapters.get(c.activeTabId);return Boolean(adapter.reactRoot&&adapter.canvasWrapper?.isConnected&&[...document.styleSheets].some(sheet=>sheet.href?.endsWith('/office/src/client/vendor/entry-writer.css')));`), true);
  jobs.push("private-writer-renderer-and-styles");
  const count = (await state()).tabCount;
  await evaluate(target, `${rootCode}if(!c.addTabButton?.isConnected)throw new Error('CONTROL_NOT_FOUND');c.addTabButton.click();return true;`);
  await wait(async () => { const value = await state(); return value.tabCount === count + 1 && value.activeTab.type === "picker"; }, "Human Add Tab must mount the existing picker");
  // Existing mounted picker card uses the original transformation callback.
  await evaluate(target, `${rootCode}const card=c.tabContainers.get(c.currentTab.id)?.querySelector('.oof-picker-card[data-type=writer]');if(!card?.isConnected)throw new Error('CONTROL_NOT_FOUND');card.click();return true;`);
  await wait(async () => (await state()).activeTab?.writerReady, "Human Writer picker must mount the same adapter");
  jobs.push("human-add-tab-and-writer-picker");
  await assert.rejects(command("office.writer.find-text", 42), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "office.writer.new", "--value", "{}"]), { code: "STALE_TARGET" });
  assert.ok((await command("app.events.read")).events.some(row => row.stateId === "office.state")); jobs.push("events-invalid-and-stale-refusal");
  const first = target; await close(); await open(); assert.notEqual(target.controllerInstanceId, first.controllerInstanceId); jobs.push("fresh-remount");
} catch (error) {
  failure = error;
  const rows = (await surfaces().catch(() => [])).filter(row => row.windowInstanceId === windowInstanceId);
  if (rows.length === 1) failureContext = await evaluate(rows[0], `${rootCode}return {route:location.pathname,phase:c._officeLoaded,tabCount:c.documentTabs.length,activeType:c.currentTab?.docType,adapter:Boolean(c.tabAdapters.get(c.activeTabId)),components:Object.values(app.layoutEngine?.componentManager?.componentInstances||{}).map(c=>c.constructor.name)};`).catch(() => null);
} finally {
  try {
    if (attempted) await close();
    if (isolated) {
      assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "Concurrent Office window; refuse restoration");
      assert.ok(!(await surfaces()).some(row => row.appId === APP), "Concurrent Office controller; refuse restoration");
      assert.equal(await saved(), expectedSession, "Concurrent tab preference; refuse restoration");
      await evaluate(desktop, `${originalSession === null ? `localStorage.removeItem(${JSON.stringify(KEY)});` : `localStorage.setItem(${JSON.stringify(KEY)},${JSON.stringify(originalSession)});`}return true;`);
      assert.equal(await saved(), originalSession);
    }
    await rm(scratch, { recursive: true, force: true }); cleanup = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureContext, exactTarget: target, jobs, launchMs, cleanup,
  scope: "Owned empty-document Office package/picker/Writer-private-vendor/read-only backend/state/remount. No user documents, editing/saving, real format roundtrip, print, recovery/recents mutations, or exhaustive Office qualification." })}\n`);
process.exitCode = failure ? 1 : 0;
