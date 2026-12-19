// Installed live qualification for Task Manager. Invoked by `just test-task-manager-live <instance> <uid>`, never inline JS.
//
// Safe by construction:
//   * Signals only synthetic `sleep` children it starts and records by exact PID/start time/UID/argv. Default mode is current-user
//     only. Explicit complete mode additionally requires human elevation and authorization for one owned UID-65534 fixture.
//   * It owns a fresh Task Manager window (unique windowInstanceId) locked to an exact controllerInstanceId + generation. It never
//     drives a window the user already has open, and it closes only its own window.
//   * Semantic commands go through semanticResult. Human parity runs as file-based `os-cfg ui batch` phases (real DOM clicks and
//     typing on the window's own controls) and is read back from state AND the rendered table/inspector.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const TM_ID = "org.appmage.TaskManager";
const JOBS = ["open-internal-view", "inspect-current-metrics", "inspect-tracked-windows", "read-tables", "filter-tables", "sort-tables", "inspect-item", "close-inspector", "application-process-drilldown", "refresh-data", "release-elevation", "terminate-exact-process", "all-user-monitoring", "native-force-confirmation"];
export const CONTROLS = Object.freeze({
  // TASK-725: the filter, the refresh (the health status) and the scope live in the window's title bar, addressed by command id.
  tabs: '.tm-nav-btn[data-tab]', filter: 'input[data-command="task-manager.filter.set"]', sortPid: 'table[data-table="processes"] th[data-sort="pid"]',
  inspectorClose: ".tm-inspector-close", servicesRefresh: 'button[data-command="task-manager.refresh"]', scopeWiden: '[data-tb-item="task-manager.scope.widen"] button'
});

/** Pure: is this observed process exactly the incarnation this run started? Pid reuse, another user's `sleep` with the same seconds or a
 *  different argv must never match. `stat` is the text of /proc/<pid>/stat, `status` of /proc/<pid>/status, `cmdline` the raw /proc/<pid>/cmdline. */
export function parseProcIdentity({ stat, status, cmdline }) {
  const rest = String(stat).slice(String(stat).lastIndexOf(")") + 2).split(" ");
  const uid = /^Uid:\s+(\d+)/mu.exec(String(status))?.[1] ?? null;
  return { startTime: rest[19] ?? null, uid, argv: String(cmdline).split("\0").filter(Boolean) };
}
export function ownProcessMatches(own, observed) {
  return Boolean(own && observed && own.startTime && observed.startTime === own.startTime && observed.uid === own.uid
    && observed.argv.length === own.argv.length && observed.argv.every((value, index) => value === own.argv[index]));
}

async function main() {
  const uid = process.argv[2];
  const mode = process.argv[3] || "";
  assert.ok(["", "scope", "native", "complete"].includes(mode), "Unknown test mode");
  const approveScope = mode === "scope" || mode === "complete";
  const nativeConfirmation = mode === "native" || mode === "complete";
  const crossUser = mode === "complete";
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-task-manager-live-"));
  const outcomes = [];
  const opened = [];
  const sleepers = [];   // { pid, seconds, identity } for each synthetic process, for cleanup
  let failed = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch {
        try { parsed = JSON.parse(cause.stderr); } catch { /* not structured JSON */ }
      }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || parsed?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 5000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };

  const username = (await exec("getent", ["passwd", uid])).stdout.trim().split(":")[0];
  assert.ok(username, "session user must resolve");
  const gid = Number((await exec("getent", ["passwd", uid])).stdout.trim().split(":")[3]);
  assert.ok(Number.isInteger(gid), "session user's primary group must resolve");
  async function identityOf(pid) {
    const read = name => readFile(`/proc/${pid}/${name}`, "utf8");
    return parseProcIdentity({ stat: await read("stat"), status: await read("status"), cmdline: await read("cmdline") });
  }
  /** Start a synthetic sleep as the session user, directly (no wrapper, no search by name): the child's pid is the sleep itself, and its
   *  identity (start time, uid, argv) is recorded so that every later signal targets exactly this incarnation and nothing else. */
  async function startSleeper(ownerUid = uid) {
    const seconds = String(7000 + Math.floor(Math.random() * 900) + sleepers.length);
    // setpriv drops to the session user and EXECs sleep in place, so the child pid is the sleep itself (no wrapper process, no search by name);
    // the runtime here is bun, which ignores the spawn uid/gid options.
    const ownerGid = ownerUid === uid ? gid : Number((await exec("getent", ["passwd", ownerUid])).stdout.trim().split(":")[3]);
    assert.ok(Number.isInteger(ownerGid), "fixture owner group must resolve");
    const child = spawn("setpriv", [`--reuid=${ownerUid}`, `--regid=${ownerGid}`, "--init-groups", "--", "sleep", seconds], { stdio: "ignore", detached: true });
    child.unref();
    const record = { seconds, pid: child.pid };
    sleepers.push(record);
    assert.ok(Number.isInteger(record.pid) && record.pid > 1, "synthetic process did not start");
    record.alive = async () => { try { return ownProcessMatches(record.identity, await identityOf(record.pid)); } catch { return false; } };
    record.identity = await until(async () => { try { const identity = await identityOf(record.pid); return identity.argv[0]?.endsWith("sleep") ? identity : null; } catch { return null; } }, { timeout: 5000, message: "the synthetic process identity" });
    // record.alive exists before any assertion, so a failed start is still cleaned up by identity
    assert.deepEqual(record.identity.argv.slice(1), [seconds], "the started process is the synthetic sleep");
    assert.equal(record.identity.uid, String(ownerUid), "the synthetic process runs as its authorized fixture owner");
    return record;
  }

  async function openWindow() {
    const instance = `task-manager-test-${crypto.randomUUID()}`;
    opened.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: TM_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 25000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === TM_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Task Manager window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Task Manager window must become operationally ready (a single-instance window the user already has open is never driven)");
    outcomes.push({ id: "exact-target", target });
    const session = {
      instance, target,
      async command(id, value = {}) {
        const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
        const result = semanticResult(response, target, id);
        outcomes.push({ id, verified: result.verification });
        return result;
      },
      async read(id, input = {}) { return (await session.command("app.state.read", { id, input })).data.value; },
      async diagnostic(name, code) {
        const file = path.join(scratch, `${name}.js`);
        await writeFile(file, code);
        const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
        if (!result?.results) return result;
        assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
        assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
        return result.results[0].value;
      },
      async batch(name, steps) {
        const file = path.join(scratch, `${name}.json`);
        await writeFile(file, JSON.stringify({ steps }));
        const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
        assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
        assert.equal(result.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
        outcomes.push({ id: `human:${name}`, steps: result.results.length });
        return result.results.map(step => step.value);
      },
      gone: () => until(async () => {
        const controller = (await surfaces()).some(item => item.controllerInstanceId === target.controllerInstanceId);
        const window = (await listWindows()).some(item => item.appId === TM_ID && item.windowInstanceId === instance);
        return !controller && !window;
      }, { timeout: 10000, message: "Task Manager window and controller to disappear" })
    };
    return session;
  }

  try {
    const semanticProcess = await startSleeper();
    const humanProcess = await startSleeper();
    const forcedProcess = await startSleeper();
    const nativeProcess = nativeConfirmation ? await startSleeper() : null;
    const foreignProcess = crossUser ? await startSleeper("65534") : null;
    const tm = await openWindow();

    const initial = await tm.read("task-manager.state");
    assert.equal(initial.ready, true);
    assert.equal(initial.scope.allUsers, false, "the test never widens the monitoring scope");
    if (approveScope) {
      if (foreignProcess) {
        const current = await tm.read("task-manager.list", { kind: "processes", limit: 100, query: "sleep" });
        assert.ok(!current.rows.some(row => row.pid === foreignProcess.pid), "current-user scope excludes the foreign fixture");
      }
      process.stdout.write(`${JSON.stringify({ phase: "approve-all-users", fixtureOnly: true })}\n`);
      await tm.command("task-manager.view.open", { view: "processes" });
      await tm.batch("scope-approval", [{ action: "click", selector: CONTROLS.scopeWiden }]);
      await until(async () => (await tm.read("task-manager.state")).scope.allUsers === true, { timeout: 180000, message: "the human administrator approval" });
      const approved = await tm.read("task-manager.state");
      assert.equal(approved.scope.elevated, true);
      await tm.command("task-manager.view.open", { view: "services" });
      await tm.command("task-manager.refresh");
      const services = await tm.read("task-manager.list", { kind: "services", limit: 100 });
      assert.ok(services.rows.some(row => row.scope === "system"), "approved monitoring can inspect system services");
      if (foreignProcess) {
        await tm.command("task-manager.view.open", { view: "processes" });
        const foreignRow = await until(async () => (await tm.read("task-manager.list", { kind: "processes", query: "sleep", limit: 100 })).rows.find(row => row.pid === foreignProcess.pid), { timeout: 15000, message: "authorized foreign fixture in all-user scope" });
        assert.equal(foreignRow.key, `${foreignProcess.pid}:${foreignProcess.identity.startTime}`, "cross-user stop locks the exact owned incarnation");
        await tm.command("task-manager.process.stop", { key: foreignRow.key, pid: foreignProcess.pid });
        await until(async () => !(await foreignProcess.alive()), { message: "cross-user fixture exit independently verified" });
        outcomes.push({ id: "cross-user-owned-stop-confirmed-by-proc-identity" });
      }
      await tm.command("task-manager.scope.release");
      const released = await tm.read("task-manager.state");
      assert.deepEqual(released.scope, { allUsers: false, elevated: false });
      outcomes.push({ id: "human-approved-scope-and-release", systemServicesObserved: true });
    }
    assert.ok(!JSON.stringify(initial).match(/--password|token/iu));
    const metrics = await rpc("SystemRpc.getSystemMetricsSnapshot");
    assert.ok(Number.isFinite(metrics.timestamp) && metrics.timestamp > 0, "shared sampler has a real timestamp");
    assert.ok(metrics.summary && Array.isArray(metrics.history), "shared summary and retained charts are available");
    const inspected = await tm.batch("inspect", Object.values(CONTROLS).map(selector => ({ action: "inspect", selector })));
    for (const [index, state] of inspected.entries()) assert.ok(state && (index >= 1 || state.visible !== false), `Task Manager control missing or hidden: ${Object.values(CONTROLS)[index]}`);   // only the nav is visible on the overview; the other controls live in pages/panels that start hidden and are re-inspected once shown
    const counts = await tm.diagnostic("counts", `return [${JSON.stringify(CONTROLS.tabs)}, ${JSON.stringify(CONTROLS.filter)}, ${JSON.stringify(CONTROLS.sortPid)}, ${JSON.stringify(CONTROLS.inspectorClose)}].map(selector => document.querySelectorAll(selector).length);`);
    assert.deepEqual(counts, [6, 1, 1, 1], "each Task Manager control selector must match what the source renders");

    // ---- semantic commands ------------------------------------------------------------------------------------------------------
    for (const view of ["overview", "performance", "applications", "processes", "services", "startup"]) {
      await tm.command("task-manager.view.open", { view });
      assert.equal((await tm.read("task-manager.state")).view, view);
    }
    await rejects(tm.command("task-manager.view.open", { view: "../processes" }), /INVALID_COMMAND_INPUT/u, "path-like view");
    await tm.command("task-manager.view.open", { view: "services" });
    await tm.command("task-manager.refresh");
    assert.ok((await tm.read("task-manager.list", { kind: "services", limit: 5 })).total > 0, "user services are listed");
    await tm.command("task-manager.view.open", { view: "startup" });
    await tm.command("task-manager.refresh");
    const queryState = (await tm.read("task-manager.state")).queries;
    assert.equal(queryState.services.status, "ready");
    assert.equal(queryState.startup.status, "ready");
    assert.ok(queryState.startup.readAt > 0 && queryState.startup.errorCode === null);
    for (const kind of ["applications", "processes", "services", "startup"]) {
      const page = await tm.read("task-manager.list", { kind, limit: 5 });
      assert.equal(page.kind, kind);
      assert.ok(Number.isInteger(page.total) && page.total >= page.rows.length);
      assert.ok(page.rows.length <= 5, "live table reads remain bounded");
      await tm.command("task-manager.filter.set", { view: kind, query: "" });
      await tm.command("task-manager.view.open", { view: kind });
      await tm.command("task-manager.filter.set", { view: kind, query: "no-match-owned-fixture-9e3024" });
      assert.equal((await tm.read("task-manager.state")).filters[kind], "no-match-owned-fixture-9e3024");
      assert.equal(await tm.diagnostic(`empty-${kind}`, `return document.querySelectorAll('.tm-page[data-page="${kind}"] tbody tr').length;`), 0, "a nonmatching filter clears the rendered table");
      await tm.command("task-manager.filter.set", { view: kind, query: "" });
    }
    for (const [view, keys] of Object.entries({ applications: ["name", "cpu", "memoryBytes", "processCount", "kind"], processes: ["name", "pid", "cpu", "mem", "state", "user"], services: ["name", "scope", "load", "active", "sub", "desc"] })) {
      for (const key of keys) for (const direction of ["asc", "desc"]) {
        await tm.command("task-manager.sort.set", { view, key, direction });
        assert.deepEqual((await tm.read("task-manager.state")).sort[view], { key, direction });
      }
    }
    const applications = await tm.read("task-manager.list", { kind: "applications", limit: 100 });
    const workload = applications.rows.find(row => row.processCount > 0 && !row.shared);
    assert.ok(workload, "a workload with authoritative process attribution is available");
    await tm.command("task-manager.inspect", { kind: "applications", key: workload.id });
    await tm.batch("show-application-processes", [{ action: "click", selector: '.tm-inspector [data-action="show-processes"]' }]);
    await until(async () => (await tm.read("task-manager.state")).processApplicationId === workload.id, { message: "human View processes to select its workload" });
    const subset = await tm.read("task-manager.list", { kind: "processes", limit: 100 });
    assert.ok(subset.total > 0, "the selected workload has actual processes");
    await tm.command("task-manager.refresh");
    assert.equal((await tm.read("task-manager.state")).processApplicationId, workload.id, "sampler refresh preserves workload selection");
    await tm.command("task-manager.view.open", { view: "processes" });
    assert.equal((await tm.read("task-manager.state")).processApplicationId, null, "normal navigation clears the workload subset");
    await tm.command("task-manager.view.open", { view: "processes" });
    const findRow = async process => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const row = (await tm.read("task-manager.list", { kind: "processes", query: "sleep", limit: 100 })).rows.find(item => item.pid === process.pid);
        if (row) return row;
        await sleep(500);
      }
      return null;
    };
    const shown = await tm.batch("inspect-processes-page", [CONTROLS.filter, CONTROLS.sortPid].map(selector => ({ action: "inspect", selector })));
    for (const state of shown) assert.ok(state && state.visible !== false, "the processes controls are visible once the page is open");
    const row = await findRow(semanticProcess);
    assert.ok(row, "synthetic sleep process appears in the shared sample");
    assert.equal(row.name, "sleep");
    assert.ok(!JSON.stringify(row).includes(semanticProcess.seconds), "command line is not exposed");
    await tm.command("task-manager.filter.set", { view: "processes", query: "sleep" });
    await tm.command("task-manager.sort.set", { view: "processes", key: "pid", direction: "asc" });
    await tm.command("task-manager.inspect", { kind: "processes", key: row.key });
    assert.equal((await tm.read("task-manager.state")).selected.key, row.key);
    await tm.command("task-manager.inspector.close");
    await rejects(tm.command("task-manager.process.stop", { key: row.key, pid: semanticProcess.pid + 1 }), /TARGET_NOT_FOUND/u, "mismatched pid");
    await rejects(tm.command("task-manager.process.stop", { key: row.key, pid: semanticProcess.pid, force: true }), /CONTROL_NOT_ACTIONABLE/u, "unconfirmed force");
    assert.equal(await semanticProcess.alive(), true, "rejected stops left the synthetic process alone");
    await tm.command("task-manager.process.stop", { key: row.key, pid: semanticProcess.pid });
    await until(async () => !(await semanticProcess.alive()), { message: "an independent /proc identity probe to agree the process is gone" });
    outcomes.push({ id: "semantic-stop-confirmed-by-proc-identity" });
    const forcedRow = await findRow(forcedProcess);
    assert.ok(forcedRow, "the owned forced-stop fixture is listed");
    await tm.command("task-manager.process.stop", { key: forcedRow.key, pid: forcedProcess.pid, force: true, confirmForce: true });
    await until(async () => !(await forcedProcess.alive()), { message: "independent identity probe to confirm the forced fixture exited" });
    outcomes.push({ id: "forced-stop-confirmed-by-proc-identity" });

    if (nativeProcess) {
      const nativeRow = await findRow(nativeProcess);
      assert.ok(nativeRow, "owned native confirmation fixture is listed");
      await tm.command("task-manager.inspect", { kind: "processes", key: nativeRow.key });
      const modal = () => tm.diagnostic("native-modal-pending", "return Boolean(document.getElementById('appmage-modal-source-blocker'));");
      process.stdout.write(`${JSON.stringify({ phase: "cancel-force-stop", fixtureOnly: true })}\n`);
      await tm.batch("force-stop-cancel", [{ action: "click", selector: '.tm-inspector [data-action="force"]' }]);
      await until(modal, { message: "actual native Force Stop dialog" });
      await until(async () => !(await modal()), { timeout: 25000, message: "human cancellation before native dialog timeout" });
      assert.equal(await nativeProcess.alive(), true, "native Cancel preserves the exact fixture");
      outcomes.push({ id: "native-force-cancel-preserved-owned-process" });
      process.stdout.write(`${JSON.stringify({ phase: "confirm-force-stop", fixtureOnly: true })}\n`);
      await tm.batch("force-stop-confirm", [{ action: "click", selector: '.tm-inspector [data-action="force"]' }]);
      await until(async () => !(await nativeProcess.alive()), { timeout: 25000, message: "human native confirmation and verified owned process exit" });
      await until(async () => !(await modal()), { message: "native modality released" });
      outcomes.push({ id: "native-force-confirm-stopped-owned-process" });
    }

    // ---- human parity: real clicks and typing on the window's own controls ----------------------------------------------------------
    await tm.batch("tab-services", [{ action: "click", selector: '.tm-nav-btn[data-tab="services"]' }]);
    await until(async () => (await tm.read("task-manager.state")).view === "services", { message: "human tab click to open the services view" });
    assert.equal(await tm.diagnostic("services-page", `return document.querySelector('.tm-page[data-page="services"]').classList.contains('active');`), true, "the services page is shown");
    await tm.batch("refresh-click", [{ action: "click", selector: CONTROLS.servicesRefresh }]);
    await tm.batch("tab-processes", [{ action: "click", selector: '.tm-nav-btn[data-tab="processes"]' }]);
    await until(async () => (await tm.read("task-manager.state")).view === "processes", { message: "human tab click to open the processes view" });
    await tm.batch("filter-type", [{ action: "type", selector: CONTROLS.filter, value: "sleep" }]);
    await until(async () => (await tm.read("task-manager.state")).filters.processes === "sleep", { message: "typed filter to reach state" });
    await tm.batch("sort-click", [{ action: "click", selector: CONTROLS.sortPid }]);
    await until(async () => (await tm.read("task-manager.state")).sort.processes.key === "pid", { message: "header click to set the pid sort" });
    const humanRow = await findRow(humanProcess);
    assert.ok(humanRow, "the second synthetic process is listed");
    await until(async () => await tm.diagnostic("row-present", `return Boolean(document.querySelector('tr[data-key=${JSON.stringify(humanRow.key)}]'));`), { message: "the rendered table to show the synthetic row" });
    await tm.batch("row-click", [{ action: "click", selector: `tr[data-key=${JSON.stringify(humanRow.key)}]` }]);
    await until(async () => (await tm.read("task-manager.state")).selected?.key === humanRow.key, { message: "row click to open the inspector" });
    assert.equal(await tm.diagnostic("inspector-open", `return document.querySelector('.tm-inspector').classList.contains('open');`), true, "the inspector is shown");
    await tm.batch("inspector-close-click", [{ action: "click", selector: CONTROLS.inspectorClose }]);
    await until(async () => (await tm.read("task-manager.state")).selected === null, { message: "close button to clear the selection" });
    await tm.batch("row-click-again", [{ action: "click", selector: `tr[data-key=${JSON.stringify(humanRow.key)}]` }]);
    await until(async () => (await tm.read("task-manager.state")).selected?.key === humanRow.key, { message: "row click to reopen the inspector" });
    assert.equal(await humanProcess.alive(), true, "nothing stopped the process before the End task click");
    await tm.batch("end-task-click", [{ action: "click", selector: '.tm-inspector [data-action="end"]' }]);
    await until(async () => !(await humanProcess.alive()), { timeout: 10000, message: "End task to stop the synthetic process" });
    outcomes.push({ id: "human-end-task-confirmed-by-proc-identity" });
    await tm.batch("filter-clear", [{ action: "clear", selector: CONTROLS.filter }]);
    await until(async () => (await tm.read("task-manager.state")).filters.processes === "", { message: "cleared filter" });
    const cursor = (await tm.command("app.events.read", {})).data.sequence;
    await tm.command("task-manager.filter.set", { view: "processes", query: "sleep" });
    await tm.command("task-manager.filter.set", { view: "processes", query: "" });
    const events = await tm.command("app.events.read", { after: cursor });
    assert.equal(events.data.gap, false, "the fresh cursor must not exceed retained event history");
    assert.ok(events.data.events.some(event => event.stateId === "task-manager.state"));

    // ---- closing: the window and controller disappear ----------------------------------------------------------------------------------
    const closing = (await listWindows()).find(item => item.appId === TM_ID && item.windowInstanceId === tm.instance);
    assert.ok(closing, "the owned Task Manager window is listed");
    await rpc("DesktopWindowRpc.performAction", { id: closing.id, action: "close" });
    await tm.gone();
    await rejects(tm.command("task-manager.refresh"), /TARGET_NOT_FOUND|STALE_TARGET/u, "closed controller target");
    outcomes.push({ id: "closed-target-rejected-with-typed-error" });
    outcomes.push({ id: "close-released-window-and-controller" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    await attempt("close leftover windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === TM_ID && opened.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === TM_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === TM_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned controllers to disconnect" });
    });
    for (const record of sleepers) {
      await attempt(`stop synthetic process ${record.pid}`, async () => {
        // only the exact incarnation this run started: pid reuse or a same-seconds sleep of anyone else never matches
        if (record.alive && await record.alive()) {
          const { stdout } = await exec("/usr/bin/python3", ["/usr/lib/appmage/appmage_process_identity.py", String(record.pid), "15", `${record.pid}:${record.identity.startTime}`]);
          const stopped = JSON.parse(stdout);
          assert.equal(stopped.success, true, "owned fixture cleanup must use a kernel-bound process identity");
        }
        if (record.alive) await until(async () => !(await record.alive()), { timeout: 5000, message: `synthetic process ${record.pid} to exit` });
      });
    }
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, cleanedUp: true })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ passed: true, app: "task-manager", outcomes, qualification: { cleanup: true, exactTarget: true, jobs: mode === "complete" ? JOBS : JOBS.filter(id => !["all-user-monitoring", "release-elevation", "native-force-confirmation"].includes(id)), gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"] } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
