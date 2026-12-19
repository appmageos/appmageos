// TASK-518 package migration proof. Owns its window/files; never qualifies
// every Files workflow. No native decisions, clipboard or external mounts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Files", uid = process.argv[2];
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile);
const scratch = await mkdtemp(path.join(os.tmpdir(), "files-package-test-"));
const windowInstanceId = `files-test-${crypto.randomUUID()}`;
const keys = ["appmage.files.config", "appmage.files.lastPath"];
const jobs = [], launchMs = [];
const ownedTasks = new Set();
const drawerSessions = new Set();
let target, desktop, fixture, created = false, launchAttempted = false, originalStorage, expectedStorage, failure, failureState;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data; try { data = JSON.parse(error.stdout); } catch {}
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || error.stderr || error.message), { code: step?.code || data?.code });
  }
}
const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = () => cli(["ui", "surfaces", "--compact"]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
const sessions = () => rpc("TerminalRpc.listSessions");
async function wait(check, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) { const result = await check(); if (result) return result; assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 100)); }
}
async function evaluate(owner, code) {
  const file = path.join(scratch, `${crypto.randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code }] }));
  const response = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(response.ok, true); assert.equal(response.generation, owner.generation, "STALE_TARGET");
  return response.results[0].value;
}
const storage = () => evaluate(desktop, `return ${JSON.stringify(keys)}.map(key => localStorage.getItem(key));`);
async function command(id, input = {}) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (result.data?.taskId) ownedTasks.add(result.data.taskId);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async (id = "files.state", input = {}) => (await command("app.state.read", { id, input })).value;
async function open() {
  launchAttempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId, filePath: fixture });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Files must become operationally ready");
  launchMs.push(Date.now() - start);
  await wait(async () => { const current = await state(); return current.ready && current.load.phase === "ready" && current.path === fixture; }, "Exact fixture listing must finish");
}
async function close() {
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc });
  launchAttempted = false;
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "FILES_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "FILES_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  const home = (await rpc("FileManagerRpc.getUserDirectories")).home;
  assert.ok(home?.startsWith("/"));
  fixture = `${home}/appmage-files-package-${crypto.randomUUID()}`;
  await rpc("FileManagerRpc.createDirectory", { parentPath: home, name: path.basename(fixture) }); created = true;
  originalStorage = await storage();
  expectedStorage = [JSON.stringify({ tabs: [], terminalExpanded: false, showHidden: false }), null];
  await evaluate(desktop, `${JSON.stringify(keys)}.forEach((key,i) => { const v=${JSON.stringify(expectedStorage)}[i]; if(v===null)localStorage.removeItem(key);else localStorage.setItem(key,v); }); return true;`);
  await open();
  const inspect = await evaluate(target, `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsFileManagerApp');
    if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];
    return {children:['breadcrumbs','sidebar','browser','previewPanel','propertiesPanel','statusBar'].map(k=>({kind:k,loaded:Boolean(c[k]?.container)})),
      viewButton: Boolean(c.btnViewGrid?.isConnected), commandIds:c.applicationContract.describe().commands.map(x=>x.id), stateIds:c.applicationContract.describe().states.map(x=>x.id)};`);
  assert.ok(inspect.children.every(row => row.loaded), JSON.stringify(inspect.children));
  assert.equal(inspect.commandIds.length, 25); assert.equal(inspect.stateIds.length, 4); assert.equal(inspect.viewButton, true);
  await command("files.entry.create", { kind: "file", name: "draft.txt" });
  await rpc("FileManagerRpc.writeFile", { filePath: `${fixture}/draft.txt`, content: "owned migration needle\n" });
  await command("files.refresh");
  const digest = createHash("sha256").update(await readFile(`${fixture}/draft.txt`)).digest("hex");
  await command("files.entry.rename", { path: `${fixture}/draft.txt`, newName: "note.txt" });
  assert.equal(createHash("sha256").update(await readFile(`${fixture}/note.txt`)).digest("hex"), digest);
  await command("files.entry.create", { kind: "folder", name: "copies" });
  await command("files.entry.transfer", { paths: [`${fixture}/note.txt`], targetDirectory: `${fixture}/copies` });
  assert.equal(createHash("sha256").update(await readFile(`${fixture}/copies/note.txt`)).digest("hex"), digest);
  await command("files.view.set", { mode: "tree" });
  await evaluate(target, `const c=Object.values(app.layoutEngine.componentManager.componentInstances).find(c=>c.constructor.name==='OsFileManagerApp');if(!c?.btnViewGrid?.isConnected)throw new Error('CONTROL_NOT_FOUND');c.btnViewGrid.click();return true;`);
  await wait(async () => (await state()).view === "grid", "Mounted human view button must use the same command"); jobs.push("human:view-grid");
  await command("files.sort.set", { by: "size", order: "desc" });
  await command("files.hidden.set", { show: true });
  await command("files.panels.set", { preview: true, rightTab: "properties" });
  const tab = await command("files.tab.new", { path: `${fixture}/copies` });
  assert.equal((await state()).activeTabId, tab.tabId);
  await command("files.history.go", { direction: "up" });
  await command("files.tab.close", { tabId: tab.tabId });
  await command("files.navigate", { path: fixture });
  const search = await command("files.search.start", { query: "needle", mode: "content", recursive: true });
  await wait(async () => (await state("files.search.state")).phase !== "running", "Owned search must complete");
  const searched = await command("files.search.inspect", { searchId: search.searchId, limit: 10 });
  assert.equal(searched.phase, "completed"); assert.equal(searched.count, 2); assert.equal(searched.truncated, false);
  await command("files.search.clear");
  const priorSessions = new Set((await sessions()).map(row => String(row.id)));
  await command("files.terminal.set-open", { open: true });
  const held = await evaluate(target, `const c=Object.values(app.layoutEngine.componentManager.componentInstances).find(c=>c.constructor.name==='OsFileManagerApp');return (c?.terminalPanel?.sessions||[]).map(row=>String(row.id));`);
  assert.equal(held.length, 1, "Embedded drawer owns one shell");
  for (const id of held) { assert.ok(!priorSessions.has(id), "Never adopt an existing Terminal session"); drawerSessions.add(id); }
  for (const row of (await sessions()).filter(row => drawerSessions.has(String(row.id)))) {
    assert.equal(row.cwd, fixture); assert.equal(row.closeBehavior, "terminate-on-close"); assert.notEqual(row.exited, true);
  }
  await command("files.terminal.set-open", { open: false });
  assert.ok((await sessions()).some(row => drawerSessions.has(String(row.id)) && row.exited !== true), "Hiding keeps the owned shell");
  await assert.rejects(command("files.navigate", { path: "../not-authorized" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "files.refresh", "--value", "{}"])); jobs.push("invalid-and-stale-refusal");
  const first = target;
  await close();
  await wait(async () => !(await sessions()).some(row => drawerSessions.has(String(row.id)) && row.exited !== true), "Owned drawer shell must end with its window");
  assert.ok([...priorSessions].every(id => !drawerSessions.has(id)), "Original sessions were never drawer-owned");
  await open();
  assert.notEqual(target.controllerInstanceId, first.controllerInstanceId, "Remount must not reuse a dead controller");
  assert.equal((await state()).path, fixture); jobs.push("remount-and-owned-cleanup");
} catch (error) { failure = error; if (target) failureState = await state().catch(() => null); }
finally {
  try {
    if (desktop && originalStorage) expectedStorage = await storage();
    if (launchAttempted) await close();
    assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "Concurrent Files window; refuse preference restoration");
    assert.ok(!(await surfaces()).some(row => row.appId === APP), "Concurrent Files controller; refuse preference restoration");
    if (originalStorage) {
      assert.deepEqual(await storage(), expectedStorage, "Files preferences changed concurrently; refuse overwrite");
      await evaluate(desktop, `${JSON.stringify(keys)}.forEach((key,i)=>{const v=${JSON.stringify(originalStorage)}[i];if(v===null)localStorage.removeItem(key);else localStorage.setItem(key,v);});return true;`);
      assert.deepEqual(await storage(), originalStorage);
    }
    if (created) await rm(fixture, { recursive: true });
    for (const id of ownedTasks) {
      const task = (await rpc("TaskRunnerRpc.listTasks")).find(row => row.id === id);
      if (!task) continue;
      assert.ok(["completed", "failed", "cancelled", "done", "error"].includes(task.status), "Owned task is not terminal; refuse removing history");
      const expected = Object.fromEntries(["id", "startTime", "systemJob", "status"].map(key => [key, task[key]]));
      expected.systemJob = task.systemJob === true;
      assert.equal((await rpc("TaskRunnerRpc.removeTask", { id, expected })).success, true);
      assert.ok(!(await rpc("TaskRunnerRpc.listTasks")).some(row => row.id === id));
    }
    await rm(scratch, { recursive: true, force: true });
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureState, exactTarget: target, jobs, launchMs, cleanup: !failure,
  scope: "Package migration workflows only; no exhaustive native decisions, clipboard, cloud or permissions qualification." })}\n`);
process.exitCode = failure ? 1 : 0;
