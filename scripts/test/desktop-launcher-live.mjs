import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
const exec = promisify(execFile);
const uid = process.argv[2];
assert.match(uid || "", /^\d+$/);
const omniHuman = process.argv[3] === "omni-human";
const human = process.argv[3] === "human" || omniHuman;
let windowInstanceId = `launcher-test-${crypto.randomUUID()}`;
const appId = "org.appmage.Terminal";
const cli = async args => {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let result;
    try { result = JSON.parse(error.stdout || error.stderr); } catch {}
    const failed = result?.results?.find(item => item.ok === false);
    const code = failed?.code || result?.code || "CLI_FAILED";
    throw Object.assign(new Error(`${code}: ${failed?.error || result?.error || "CLI operation failed"}`), { code });
  }
};
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const invoke = async (id, input) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
const state = async id => (await invoke("app.state.read", { id })).data.value;
async function waitFor(probe, message) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (await probe()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error(message);
}
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Do not replace user overlay");
assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(win => win.appId === appId), false, "Do not reuse user's Terminal");
let owned;
let activated;
let observedHumanWindow;
const directory = await mkdtemp("/tmp/appmage-launcher-live-");
try {
  const requestId = `launcher-overlay-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "launcher", behavior: { dismissOnFocusLoss: false }, deadlineMs: 20000 });
  assert.equal(opened.success, true);
  owned = { requestId, generation: opened.generation };
  await waitFor(async () => { const current = await state("desktop.overlay.state"); return current.target?.requestId === requestId && !current.transitioning; }, "Launcher did not open");
  await invoke("desktop.launcher.search.set", { query: "" });
  await invoke("desktop.launcher.category.select", { category: "All" });
  const grid = await state("desktop.launcher.state");
  assert.ok(grid.apps.some(app => app.id === appId));
  await assert.rejects(invoke("desktop.launcher.app.activate", { appId, revision: grid.revision - 1, windowInstanceId }), { code: "STALE_TARGET" });
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(win => win.windowInstanceId === windowInstanceId), false);
  if (human) {
    let resultIdentity;
    let activationRevision = grid.revision;
    if (omniHuman) {
      await invoke("desktop.launcher.search.set", { query: "terminal" });
      const search = await state("desktop.launcher.state");
      assert.equal(search.loading, false); assert.equal(search.error, null);
      const matches = search.results.filter(item => item.providerId === "apps" && item.id === `apps:${appId}`);
      assert.equal(matches.length, 1); assert.ok(matches[0].actions.some(action => action.id === "default" && !action.elevated));
      resultIdentity = matches[0].id; activationRevision = search.revision;
    }
    const file = `${directory}/activate.js`;
    await writeFile(file, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(requestId)} || owners[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
      const launcher = owners[0].instances.launcher;
      if (launcher._resultRevision !== ${activationRevision}) throw new Error('STALE_TARGET');
      ${omniHuman ? `
        const result = launcher.omniResults.filter(item => item.id === ${JSON.stringify(resultIdentity)} && item.providerId === 'apps');
        const rows = [...launcher.root.querySelectorAll('.os-omnisearch-item')].filter(item => item.dataset.id === ${JSON.stringify(resultIdentity)});
        if (result.length !== 1 || rows.length !== 1 || !rows[0].isConnected) throw new Error('Ambiguous or missing search result');
        rows[0].click();
      ` : `
        const index = launcher.filteredApps.findIndex(item => item.id === ${JSON.stringify(appId)});
        const buttons = [...launcher.root.querySelectorAll('.os-launcher-grid .os-launcher-app')];
        if (index < 0 || buttons.length !== launcher.filteredApps.length || buttons[index]?.dataset.command !== 'desktop.launcher.app.activate') throw new Error('Grid binding does not match application state');
        buttons[index].click();
      `}
      return { dispatched: true };
    `);
    assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { dispatched: true });
    await waitFor(async () => {
      const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === appId);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: multiple Terminal windows appeared");
      if (matches[0]) observedHumanWindow ||= { id: matches[0].id, nativeIncarnation: matches[0].nativeIncarnation };
      if (observedHumanWindow && matches[0]) assert.deepEqual({ id: matches[0].id, nativeIncarnation: matches[0].nativeIncarnation }, observedHumanWindow, "STALE_TARGET: launched native window replaced");
      return matches.length === 1 && Boolean(matches[0].windowInstanceId);
    }, "Human Terminal identity did not settle");
    const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === appId);
    assert.equal(matches.length, 1); assert.ok(matches[0].windowInstanceId);
    windowInstanceId = matches[0].windowInstanceId;
  } else {
    activated = await invoke("desktop.launcher.app.activate", { appId, revision: grid.revision, windowInstanceId });
    assert.equal(activated.data.windowInstanceId, windowInstanceId);
    assert.equal(activated.verification.passed, true);
  }
  await waitFor(async () => (await cli(["ui", "surfaces", "--compact"])).some(item => item.appId === appId && item.windowInstanceId === windowInstanceId && item.readinessPhase === "ready"), "Launched Terminal not operational");
  const appTarget = await cli(["ui", "resolve", "--app-id", appId, "--window", windowInstanceId]);
  const appState = semanticResult(await cli(["ui", "semantic", JSON.stringify(appTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "terminal.state" })]), appTarget, "app.state.read");
  assert.equal(appState.data.value.ready, true, "Full resolved app document must be accepted for exact semantic state read");
} finally {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(win => win.appId === appId && (observedHumanWindow
    ? win.id === observedHumanWindow.id && win.nativeIncarnation === observedHumanWindow.nativeIncarnation
    : win.windowInstanceId === windowInstanceId));
  assert.ok(matches.length <= 1, "Ambiguous owned cleanup");
  if (matches[0]) {
    await rpc("DesktopWindowRpc.performAction", { id: matches[0].id, action: "close", expectedIncarnation: matches[0].nativeIncarnation });
    await waitFor(async () => !(await rpc("DesktopWindowRpc.listWindows")).some(win => win.id === matches[0].id && win.nativeIncarnation === matches[0].nativeIncarnation), "Owned Terminal did not close");
  }
  if (owned) await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-launcher-test-cleanup" });
  await rm(directory, { recursive: true, force: true });
}
const exactTarget = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, target[key]]));
process.stdout.write(JSON.stringify({ ok: true, scope: omniHuman ? "mounted OmniSearch apps-provider default activation, exact launched readiness and owned cleanup" : human ? "mounted grid human activation, stale revision rejection, exact launched readiness and owned cleanup" : "semantic grid activation, stale revision rejection, exact launched readiness and owned cleanup", target: exactTarget, windowInstanceId, verification: activated?.verification || { passed: true, scope: "tracked-window-and-operational-app-state" } }) + "\n");
