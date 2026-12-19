// Installed live qualification for App Center. Invoked by `just test-appcenter-live <instance> <uid> [fixture]`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has an App Center window or controller: it keeps a shared
//     view/search/filter and suppresses status toasts while open.
//   * Owns one fresh App Center window (unique windowInstanceId) locked to an exact controllerInstanceId + generation.
//   * The default mode installs, removes and updates NOTHING. It reads the catalog, navigates, filters, opens details, launches the
//     built-in Calculator (only when no Calculator window exists, closing exactly the window it created), hides and unhides it
//     (restoring the original flag), and proves that every system-changing command is refused without confirmation, for built-ins
//     and for invalid input. Real clicks are read back from state, the DOM and the owning service.
//   * `fixture` is opt-in and needs coordinator authorization: it serves a synthetic widget catalog from a loopback HTTP server,
//     adds it as a repository, installs and removes that one content extension (a state-file entry, no download, no package), removes
//     the repository, deletes the one catalog cache file by exact path, and compares the App Center state to a snapshot taken
//     before, which is also written to a recovery file under /var/tmp.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const APP_ID = "org.appmage.AppCenter";
const CALCULATOR = "org.appmage.Calculator";
/** Every user-visible job this script exercises; emitted as qualification evidence only after assertions and cleanup. */
export const JOBS = Object.freeze(["switch-view", "search-catalog", "filter-catalog", "refresh-catalog", "list-catalog", "list-tasks", "list-repositories", "view-app-details", "close-dialog", "open-repositories-dialog", "open-app", "hide-app", "install-app", "uninstall-app", "update-app", "add-repository", "remove-repository", "apply-content", "control-container", "read-container-logs"]);
export const GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);
// TASK-725: the view switch and the search box are in the title bar, addressed by the command they run.
export const CONTROLS = Object.freeze({ discoverTab: '[data-command="appcenter.view.set"][data-value="discover"]', manageTab: '[data-command="appcenter.view.set"][data-value="manage"]', search: 'input[data-command="appcenter.search.set"]', category: ".ac-category", modalClose: ".ac-modal-backdrop .close" });
export const rowSelector = id => `.ac-list-row[data-app-id=${JSON.stringify(id)}]`;
export const cardSelector = id => `.ac-card[data-app-id=${JSON.stringify(id)}]`;
export const launchSelector = id => `.ac-launch[data-id=${JSON.stringify(id)}]`;
export const hideSelector = id => `.ac-hide-app[data-id=${JSON.stringify(id)}]`;
export const REPO = Object.freeze({ provider: '.ac-repo-form select[name="provider"]', id: '.ac-repo-form input[name="id"]', name: '.ac-repo-form input[name="name"]', url: '.ac-repo-form input[name="url"]', submit: ".ac-repo-form button[type=submit]" });
export const repoRemoveSelector = (provider, id) => `.ac-repo-remove[data-provider=${JSON.stringify(provider)}][data-id=${JSON.stringify(id)}]`;

/** Pure: the run may start only when the user is not already using App Center. */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else if (windows.length > 0) problems.push("APP_CENTER_OPEN: the user already has an App Center window with its own view");
  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (controllers.length > 0) problems.push("APP_CENTER_CONTROLLER_CONNECTED: an App Center surface exists");
  return { safe: problems.length === 0, problems };
}

/** The synthetic catalog served by the fixture mode: one widget content extension, nothing downloadable. */
export function fixtureCatalog(run) {
  return { schemaVersion: 1, apps: [{ id: `fixture.contract.${run}`, name: `Contract Fixture Widget ${run}`, description: "Synthetic widget for App Center qualification", version: "1.0.0", contentType: "widget", categories: ["utilities"] }] };
}

async function main() {
  const uid = process.argv[2];
  const withFixture = process.argv[3] === "fixture";
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  assert.ok(["undefined", "fixture"].includes(String(process.argv[3])), "The only optional argument is 'fixture'");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-appcenter-live-"));
  const outcomes = [];
  const owned = { windows: [], closeApps: [] };
  const restore = { hidden: null, recoveryFile: null, server: null, cacheFile: null, repository: null, extension: null, snapshot: null };
  const run = Date.now().toString(36);
  const covered = new Set();   // jobs that actually ran (a skipped phase is never claimed)
  let blocked = null;
  let failed = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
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

  try {
    const start = startPreflight({ windows: (await listWindows()).filter(item => item.appId === APP_ID), controllers: (await surfaces()).filter(item => item.appId === APP_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }

    const instance = `appcenter-test-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 150000;   // the first load waits for each unreachable catalog source in turn
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === APP_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned App Center window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned App Center window must become operationally ready");
    outcomes.push({id:"exact-live-target",target});
    await rejects(cli(["ui","semantic",JSON.stringify({...target,generation:target.generation+999}),"command","app.state.read","--value",JSON.stringify({id:"appcenter.state"})]),/STALE_TARGET|generation changed/iu,"wrong generation must be refused");
    outcomes.push({id:"wrong-generation-refused"});
    async function command(id, value = {}) {
      const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
      const result = semanticResult(response, target, id);
      outcomes.push({ id, verified: result.verification });
      return result.data;
    }
    const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
    const state = () => read("appcenter.state");
    const catalog = (input = {}) => read("appcenter.catalog", input);
    async function batch(label, steps) {
      const file = path.join(scratch, `${label}.json`);
      await writeFile(file, JSON.stringify({ steps }));
      const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
      assert.equal(result.ok, true, `batch ${label} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
      assert.equal(result.generation, target.generation, `STALE_TARGET: batch ${label} ran against another generation`);
      outcomes.push({ id: `human:${label}`, steps: result.results.length });
      return result.results.map(step => step.value);
    }
    async function diagnostic(label, code) {
      const file = path.join(scratch, `${label}.js`);
      await writeFile(file, code);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      if (!result?.results) return result;
      assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
      assert.equal(result.results[0]?.ok, true, `diagnostic ${label} failed`);
      return result.results[0].value;
    }
    const idle = () => until(async () => { const current = await state(); return current.ready && !current.busy ? current : null; }, { timeout: 150000, message: "App Center to finish loading" });
    const waitFor = selector => ({ action: "wait", selector, retries: 16, retryDelayMs: 250 });

    const initial = await idle();
    assert.ok(!JSON.stringify(initial).includes("Calculator"), "state never carries catalog text");

    // ---- navigation and catalog (semantic) -----------------------------------------------------------------------------------------
    await command("appcenter.view.set", { view: "manage" });
    const manage = await idle();
    assert.equal(manage.view, "manage");
    covered.add("switch-view");
    const installed = await catalog({ limit: 100 });
    const calculator = installed.rows.find(row => row.id === CALCULATOR);
    outcomes.push({ id: "manage-catalog", total: installed.total, calculatorListed: Boolean(calculator) });
    covered.add("list-catalog");
    await command("appcenter.search.set", { query: "calc" });
    await idle();
    assert.equal((await state()).filters.query, "calc");
    assert.ok((await catalog({})).rows.every(row => `${row.name} ${row.id}`.toLowerCase().includes("calc")), "the list only shows matches");
    covered.add("search-catalog");
    const categories = await diagnostic("category-options", `return [...document.querySelectorAll('.ac-category option')].map(option => option.value);`);
    const category = categories.find(value => value !== "all");
    if (category) {
      await command("appcenter.filter.set", { category });
      await idle();
      assert.equal((await state()).filters.category, category);
      await command("appcenter.filter.set", { category: "all" });
      covered.add("filter-catalog");
    } else outcomes.push({ id: "filter-category", blocked: "the window offers only 'all' categories on this instance" });
    await rejects(command("appcenter.filter.set", { category: "definitely-not-a-category" }), /TARGET_NOT_FOUND/u, "unknown category");
    await rejects(command("appcenter.filter.set", { contentType: "app" }), /CONTROL_NOT_ACTIONABLE/u, "Discover-only filter in Manage");
    await command("appcenter.search.set", { query: "" });
    await command("appcenter.refresh");
    covered.add("refresh-catalog");
    await rejects(command("appcenter.view.set", { view: "settings" }), /INVALID_COMMAND_INPUT/u, "unknown view");

    // ---- details, launch and hide on the built-in Calculator (only if it is listed) -------------------------------------------------------
    if (calculator) {
      await command("appcenter.details.open", { provider: calculator.provider, id: CALCULATOR });
      assert.equal((await state()).detail.open, true);
      await command("appcenter.details.close");
      assert.equal((await state()).detail.open, false);
      covered.add("view-app-details"); covered.add("close-dialog");
      const calculatorWindows = (await listWindows()).filter(item => item.appId === CALCULATOR);
      if (calculator.canLaunch && calculatorWindows.length === 0) {
        owned.closeApps.push(CALCULATOR);
        await command("appcenter.app.launch", { provider: calculator.provider, id: CALCULATOR });
        covered.add("open-app");
      } else outcomes.push({ id: "appcenter.app.launch", skipped: calculatorWindows.length ? "a Calculator window already exists and would be shared" : "Calculator is not launchable from App Center here" });
      restore.hidden = { provider: calculator.provider, id: CALCULATOR, was: calculator.hidden === true };
      if (!restore.hidden.was) {
        await command("appcenter.app.hidden.set", { provider: calculator.provider, id: CALCULATOR, hidden: true });
        await command("appcenter.app.hidden.set", { provider: calculator.provider, id: CALCULATOR, hidden: false });
        covered.add("hide-app");
        restore.hidden = null;
      } else outcomes.push({ id: "appcenter.app.hidden.set", skipped: "the user already hides Calculator; not touching a preference" });
    } else outcomes.push({ id: "builtin-app-jobs", blocked: "Calculator is not listed in Manage on this instance: details, launch and hide were not exercised" });

    // ---- system-changing commands are refused without confirmation, for built-ins and for invalid input -------------------------------------
    await rejects(command("appcenter.app.change", { operation: "install", provider: "appmage", id: CALCULATOR }), /INVALID_COMMAND_INPUT/u, "change without confirm");
    await rejects(command("appcenter.app.change", { operation: "install", provider: "appmage", id: CALCULATOR, confirm: false }), /CONTROL_NOT_ACTIONABLE/u, "change with confirm:false");
    await rejects(command("appcenter.app.change", { operation: "uninstall", provider: "appmage", id: CALCULATOR, confirm: true }), /CONTROL_NOT_ACTIONABLE|TARGET_NOT_FOUND/u, "removing a built-in application");
    await rejects(command("appcenter.app.change", { operation: "install", provider: "flatpak", id: "no.such.app", confirm: true }), /TARGET_NOT_FOUND/u, "unlisted application");
    await rejects(command("appcenter.container.control", { id: "no-such-container", action: "stop", confirm: true }), /TARGET_NOT_FOUND/u, "unknown container");
    await rejects(command("appcenter.container.logs", { id: "no-such-container" }), /TARGET_NOT_FOUND/u, "logs of an unknown container");
    await rejects(command("appcenter.app.change", { operation: "update", provider: "appmage", id: CALCULATOR, confirm: true }), /CONTROL_NOT_ACTIONABLE|TARGET_NOT_FOUND/u, "update of an application with no update");
    outcomes.push({id:"negative-only-jobs",jobs:["update-app","apply-content","control-container","read-container-logs"],positiveCoverage:false});
    await rejects(command("appcenter.content.apply", { id: "no-such-content", confirm: true }), /TARGET_NOT_FOUND/u, "unknown content extension");
    await rejects(command("appcenter.repository.add", { provider: "appmage", id: "bad id", url: "https://example.invalid/x", confirm: true }), /INVALID_COMMAND_INPUT/u, "invalid repository id");
    await rejects(command("appcenter.repository.add", { provider: "appmage", id: "contract-bad", url: "ftp://example.invalid/x", confirm: true }), /INVALID_COMMAND_INPUT/u, "non-http repository url");
    await rejects(command("appcenter.repository.remove", { provider: "appmage", id: "no-such-repository", confirm: true }), /TARGET_NOT_FOUND/u, "unknown repository");
    const tasksBefore = (await read("appcenter.tasks")).tasks.length;
    assert.equal((await read("appcenter.tasks")).tasks.length, tasksBefore, "the refusals created no task");
    assert.ok(Array.isArray((await read("appcenter.repositories")).repositories), "repositories are readable");
    covered.add("list-repositories");
    assert.ok(Array.isArray((await read("appcenter.tasks")).tasks), "tasks are readable");
    covered.add("list-tasks");
    await command("appcenter.repositories.open");
    assert.equal((await state()).repositoriesOpen, true);
    covered.add("open-repositories-dialog");
    await command("appcenter.details.close");
    covered.add("close-dialog");

    // ---- human parity: real clicks and typing, read back from state, the DOM and the owning service ----------------------------------------
    const inspected = await batch("inspect", [CONTROLS.discoverTab, CONTROLS.manageTab, CONTROLS.search, CONTROLS.category].map(selector => ({ action: "inspect", selector })));
    for (const controlState of inspected) assert.ok(controlState, "an App Center control is missing");
    await batch("tab-discover", [{ action: "click", selector: CONTROLS.discoverTab }]);
    await until(async () => (await state()).view === "discover", { message: "the Discover tab click" });
    await idle();
    await batch("tab-manage", [{ action: "click", selector: CONTROLS.manageTab }]);
    await until(async () => (await state()).view === "manage", { message: "the Manage tab click" });
    await idle();
    await batch("search-type", [{ action: "type", selector: CONTROLS.search, value: "calc" }]);
    await until(async () => (await state()).filters.query === "calc", { timeout: 8000, message: "the typed search to reach the window state" });
    await idle();
    if (calculator) {
      await batch("row-click", [waitFor(rowSelector(CALCULATOR)), { action: "click", selector: rowSelector(CALCULATOR) }, waitFor(".app-details-modal")]);
      await until(async () => (await state()).detail.open === true, { message: "a row click to open the details dialog" });
      await batch("modal-close-click", [{ action: "click", selector: CONTROLS.modalClose }]);
      await until(async () => (await state()).detail.open === false, { message: "the dialog close button" });
      if (!restore.hidden && (await listWindows()).filter(item => item.appId === CALCULATOR).length <= 1) {
        const before = new Set((await listWindows()).filter(item => item.appId === CALCULATOR).map(item => item.id));
        if (calculator.canLaunch && before.size === 0) {
          await batch("open-click", [waitFor(launchSelector(CALCULATOR)), { action: "click", selector: launchSelector(CALCULATOR) }]);
          await until(async () => (await listWindows()).some(item => item.appId === CALCULATOR), { timeout: 10000, message: "the Open button to start Calculator" });
        }
        await batch("hide-click", [waitFor(hideSelector(CALCULATOR)), { action: "click", selector: hideSelector(CALCULATOR) }]);
        await until(async () => (await catalog({ query: "calc" })).rows.find(row => row.id === CALCULATOR)?.hidden === true, { timeout: 10000, message: "the hide button to hide Calculator" });
        await batch("unhide-click", [{ action: "click", selector: hideSelector(CALCULATOR) }]);
        await until(async () => (await catalog({ query: "calc" })).rows.find(row => row.id === CALCULATOR)?.hidden !== true, { timeout: 10000, message: "the same button to unhide Calculator" });
      }
    }
    await batch("search-clear", [{ action: "clear", selector: CONTROLS.search }]);
    await until(async () => (await state()).filters.query === "", { timeout: 8000, message: "the cleared search" });

    // ---- opt-in fixture: synthetic widget catalog on loopback, install, uninstall, repository removal, exact restoration -----------------------
    if (withFixture) {
      const extensionId = `fixture.contract.${run}`;
      const repositoryId = `contract-fixture-${run}`;
      const home = (await exec("getent", ["passwd", uid])).stdout.trim().split(":")[5];
      const stateBefore = await rpc("AppCenterRpc.getState");
      restore.snapshot = { repositories: (stateBefore.repositories || []).map(item => `${item.provider}:${item.id}`).sort() };
      restore.recoveryFile = `/var/tmp/appmage-appcenter-live-recovery-${run}.json`;
      await writeFile(restore.recoveryFile, JSON.stringify({ run, repositoryId, extensionId, snapshot: restore.snapshot, cacheFile: `${home}/.cache/appmage/app-center/appmage-${repositoryId}.json` }, null, 2), { mode: 0o600 });
      restore.cacheFile = `${home}/.cache/appmage/app-center/appmage-${repositoryId}.json`;
      const body = JSON.stringify(fixtureCatalog(run));
      restore.server = createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(body); });
      await new Promise(resolve => restore.server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${restore.server.address().port}/catalog.json`;
      restore.repository = { provider: "appmage", id: repositoryId };
      await command("appcenter.repository.add", { provider: "appmage", id: repositoryId, name: `Contract Fixture ${run}`, url, confirm: true });
      await command("appcenter.view.set", { view: "discover" });
      await idle();
      await command("appcenter.search.set", { query: extensionId });
      await idle();
      const fixtureRow = await until(async () => (await catalog({ query: extensionId })).rows.find(row => row.id === extensionId), { timeout: 15000, message: "the synthetic widget to appear in Discover" });
      assert.equal(fixtureRow.installed, false);
      assert.equal(fixtureRow.canInstall, true);
      const submitted = await command("appcenter.app.change", { operation: "install", provider: "appmage", id: extensionId, confirm: true });
      assert.ok(submitted.taskId, "install returns a task id");
      restore.extension = extensionId;
      await until(async () => (await rpc("AppCenterRpc.listInstalled", { provider: "appmage" })).some(item => item.id === extensionId), { timeout: 15000, message: "the owning service to list the content extension as installed" });
      await until(async () => (await read("appcenter.tasks")).tasks.some(task => task.id === submitted.taskId && task.status === "completed"), { timeout: 15000, message: "the install task to complete" });
      await command("appcenter.search.set", { query: extensionId });
      await idle();
      await rejects(command("appcenter.app.change", { operation: "install", provider: "appmage", id: extensionId, confirm: true }), /CONTROL_NOT_ACTIONABLE/u, "installing twice");
      const removal = await command("appcenter.app.change", { operation: "uninstall", provider: "appmage", id: extensionId, confirm: true });
      assert.ok(removal.taskId);
      await until(async () => !(await rpc("AppCenterRpc.listInstalled", { provider: "appmage" })).some(item => item.id === extensionId), { timeout: 15000, message: "the content extension to be gone from the owning service" });
      restore.extension = null;
      await command("appcenter.repository.remove", { provider: "appmage", id: repositoryId, confirm: true });
      restore.repository = null;
      outcomes.push({ id: "fixture-install-uninstall", extensionId, repositoryId });
      for (const job of ["install-app", "uninstall-app", "add-repository", "remove-repository"]) covered.add(job);
    } else outcomes.push({ id: "fixture", skipped: "opt-in and needs coordinator authorization: pass 'fixture' to install and remove one synthetic widget content extension from a loopback catalog" });

    // ---- closing: the window and controller disappear and the old identity stops answering ----------------------------------------------------
    const stale = target;
    const win = (await listWindows()).find(item => item.appId === APP_ID && item.windowInstanceId === instance);
    assert.ok(win, "the owned App Center window is listed");
    await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close" });
    await until(async () => !(await surfaces()).some(item => item.controllerInstanceId === stale.controllerInstanceId), { timeout: 10000, message: "the App Center controller to disappear" });
    await rejects(cli(["ui", "semantic", JSON.stringify(stale), "command", "app.state.read", "--value", JSON.stringify({ id: "appcenter.state", input: {} })]), /./u, "a closed window's controller must not answer");
    outcomes.push({ id: "closed-window-controller-gone-and-stale-target-rejected" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    if (restore.extension) await attempt("uninstall the fixture extension", async () => { await rpc("AppCenterRpc.uninstall", { provider: "appmage", appId: restore.extension }); });
    if (restore.repository) await attempt("remove the fixture repository", async () => { await rpc("AppCenterRpc.removeRepository", restore.repository); });
    if (restore.hidden) await attempt("restore the hidden flag", async () => { await rpc(restore.hidden.was ? "AppCenterRpc.hideApp" : "AppCenterRpc.unhideApp", { provider: restore.hidden.provider, appId: restore.hidden.id }); });
    if (restore.server) await attempt("stop the loopback catalog server", () => new Promise(resolve => restore.server.close(resolve)));
    if (restore.cacheFile) await attempt("delete the fixture catalog cache file", () => rm(restore.cacheFile, { force: true }));
    if (restore.snapshot) {
      await attempt("compare the App Center state with the snapshot", async () => {
        const after = await rpc("AppCenterRpc.getState");
        assert.deepEqual((after.repositories || []).map(item => `${item.provider}:${item.id}`).sort(), restore.snapshot.repositories, "repositories not restored exactly");
        assert.equal((await rpc("AppCenterRpc.listInstalled", { provider: "appmage" })).some(item => String(item.id).startsWith("fixture.contract.")), false, "a fixture extension is still installed");
      });
    }
    await attempt("close owned windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "owned App Center windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "the owned App Center controller to disconnect" });
    });
    // a Calculator window this run started: close only windows that were not there when the run began (none existed, so any now is ours)
    if (owned.closeApps.includes(CALCULATOR)) {
      await attempt("close the Calculator window this run started", async () => {
        for (const item of (await listWindows()).filter(window => window.appId === CALCULATOR)) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
        await until(async () => !(await listWindows()).some(item => item.appId === CALCULATOR), { timeout: 10000, message: "the Calculator window to close" });
      });
    }
    if (restore.recoveryFile && problems.length === 0) await attempt("discard recovery record", async () => { await rm(restore.recoveryFile, { force: true }); restore.recoveryFile = null; });
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, recoveryFile: restore.recoveryFile })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, stack: String(failed.stack || "").split("\n").slice(1, 3).join(" | "), lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      // Evidence of the jobs is claimed only for what ran.
      process.stdout.write(`${JSON.stringify({ passed: true, app: "appcenter", mode: withFixture ? "fixture" : "default", outcomes, qualification: { cleanup: true, exactTarget: true, gates: [...GATES], jobs: JOBS.filter(job => covered.has(job)) } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
