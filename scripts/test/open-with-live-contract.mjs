// Installed live qualification for Open With. Invoked by `just test-open-with-live <instance> <uid> [submit]`, never inline JS.
//
//   * Owns fresh chooser windows (unique windowInstanceId) locked to an exact controllerInstanceId + generation, on a synthetic
//     text file in a temporary directory it removes.
//   * Semantic commands go through semanticResult; human parity runs as file-based `os-cfg ui batch` phases (real DOM clicks on
//     the chooser's own controls) after a live inspection of those controls, and the outcome is read back from state AND the DOM.
//   * Closing is observed: the human Cancel click and the open-with.cancel command must each make the window AND the controller
//     disappear.
//   * The `submit` phase is opt-in because it launches a real application and writes the user's default-application setting.
//     It refuses unless no Text Editor window exists, snapshots desktop.associations and the Text Editor's saved tabs first, closes
//     only the windows its own submit created (by exact id), restores both, and verifies the restoration.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const EDITOR_ID = "org.appmage.TextEditor";
const CHOOSER_ID = "org.appmage.OpenWith";
const APP_CENTER_ID = "org.appmage.AppCenter";
const EDITOR_STORAGE_KEY = "ote-tabs-state";
export const CONTROLS = Object.freeze({
  otherToggle: ".oow-other-toggle", alwaysUse: "#oow-always-use", open: ".oow-btn-primary", cancel: ".oow-btn:not(.oow-btn-primary)", firstApp: ".oow-app-item"
});

/** Pure: the submit phase may run only when it cannot hijack a user's editor or leave an unrecoverable default behind. */
export function submitPreflight({ editorWindows, editorControllers = [], associations, recommendsEditor }) {
  const problems = [];
  if (!Array.isArray(editorWindows)) problems.push("UNREADABLE_WINDOWS");
  else if (editorWindows.length > 0) problems.push("TEXT_EDITOR_OPEN: a shared editor window would receive (and later lose) the fixture tab");
  if (!Array.isArray(editorControllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (editorControllers.length > 0) problems.push("TEXT_EDITOR_CONTROLLER_CONNECTED: an editor surface exists even though no window is listed");
  if (!associations || typeof associations !== "object" || Array.isArray(associations)) problems.push("UNREADABLE_ASSOCIATIONS: the default-application setting cannot be restored if it cannot be read");
  if (!recommendsEditor) problems.push("EDITOR_NOT_RECOMMENDED: the fixture file type does not offer the Text Editor");
  return { safe: problems.length === 0, problems };
}

async function main() {
  const uid = process.argv[2];
  const withSubmit = process.argv[3] === "submit";
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  assert.ok(["undefined", "submit"].includes(String(process.argv[3])), "The only optional argument is 'submit'");
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-openwith-live-"));
  const testFile = path.join(directory, "sample-document.txt");
  const outcomes = [];
  const opened = [];   // every window instance this run launched, for cleanup
  const restore = { associations: null, editorStorage: null, editorWindows: [], editorBefore: null, recoveryFile: null, appCenterWindow: null };
  let failed = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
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

  /** Launch an owned chooser for the fixture and return a locked session object with command/read/batch/diagnostic helpers. */
  async function openChooser(label, filePath = testFile) {
    const instance = `open-with-test-${label}-${crypto.randomUUID()}`;
    opened.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: CHOOSER_ID, filePath, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 20000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === CHOOSER_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, `AMBIGUOUS_TARGET: owned chooser ${label}`);
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, `Owned chooser ${label} must become operationally ready`);
    outcomes.push({ id: "exact-target", chooser: label, target });
    const session = {
      label, instance, target,
      async command(id, value = {}) {
        const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
        const result = semanticResult(response, target, id);
        outcomes.push({ id, chooser: label, verified: result.verification });
        return result;
      },
      async read(id) { return (await session.command("app.state.read", { id })).data.value; },
      async diagnostic(name, code) {
        const file = path.join(directory, `${label}-${name}.js`);
        await writeFile(file, code);
        const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
        if (!result?.results) return result;
        assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
        assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
        return result.results[0].value;
      },
      async batch(name, steps) {
        const file = path.join(directory, `${label}-${name}.json`);
        await writeFile(file, JSON.stringify({ steps }));
        const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
        assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
        assert.equal(result.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
        assert.ok(result.results.every(step => step.ok === true), `batch ${name} had a failing step`);
        outcomes.push({ id: `human:${name}`, chooser: label, steps: result.results.length });
        return result.results.map(step => step.value);
      },
      gone: () => until(async () => {
        const stillThere = (await surfaces()).some(item => item.controllerInstanceId === target.controllerInstanceId);
        const windows = (await listWindows()).some(item => item.appId === CHOOSER_ID && item.windowInstanceId === instance);
        return !stillThere && !windows;
      }, { timeout: 10000, message: `chooser ${label} window and controller to disappear` })
    };
    return session;
  }

  try {
    await writeFile(testFile, "AppMage Open With live qualification\n", "utf8");
    await exec("chmod", ["755", directory]);
    await exec("chmod", ["644", testFile]);

    // ---- chooser A: semantic commands, then human parity, ending with a human Cancel click --------------------------------------
    const a = await openChooser("a");
    await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...a.target, generation: a.target.generation + 1 }), "command", "open-with.other-apps.toggle", "--value", "{}"]),
      error => /STALE_TARGET/u.test(`${error.code} ${error.message}`));
    outcomes.push({ id: "wrong-generation-rejected" });
    const initial = await a.read("open-with.state");
    assert.equal(initial.filePath, testFile, "the chooser owns the synthetic file");
    const apps = await a.read("open-with.apps");
    assert.ok(apps.recommended.length >= 1, "a text file must offer at least one recommended application");
    assert.ok(![...apps.recommended, ...apps.other].some(app => app.id === CHOOSER_ID), "the chooser never offers itself");
    await assert.rejects(a.command("open-with.app.select", { appId: CHOOSER_ID }), error => /INVALID_COMMAND_INPUT/u.test(`${error.code} ${error.message}`));
    await assert.rejects(a.command("open-with.app.select", { appId: "org.appmage.DoesNotExist" }), error => /TARGET_NOT_FOUND/u.test(`${error.code} ${error.message}`));

    const inspected = await a.batch("inspect", Object.values(CONTROLS).map(selector => ({ action: "inspect", selector })));
    for (const [index, state] of inspected.entries()) assert.ok(state && state.visible !== false, `Chooser control missing or hidden: ${Object.values(CONTROLS)[index]}`);
    const counts = await a.diagnostic("counts", `return [${JSON.stringify(CONTROLS.otherToggle)}, ${JSON.stringify(CONTROLS.alwaysUse)}, ${JSON.stringify(CONTROLS.open)}, ${JSON.stringify(CONTROLS.cancel)}].map(selector => document.querySelectorAll(selector).length);`);
    assert.deepEqual(counts, [1, 1, 1, 1], "each chooser control selector must match exactly one element");

    await a.command("open-with.other-apps.toggle", { visible: true });
    assert.equal((await a.read("open-with.state")).showOtherApps, true);
    await a.command("open-with.other-apps.toggle", { visible: false });
    await a.command("open-with.always-use.set", { enabled: true });
    assert.equal((await a.read("open-with.state")).alwaysUse, true);
    await a.command("open-with.always-use.set", { enabled: false });
    const candidate = apps.recommended[0];
    await a.command("open-with.app.select", { appId: candidate.id });
    assert.equal((await a.read("open-with.state")).selectedAppId, candidate.id);

    // human parity: real clicks, effect read from state AND from the rendered DOM
    await a.batch("other-toggle-on", [{ action: "click", selector: CONTROLS.otherToggle }]);
    await until(async () => (await a.read("open-with.state")).showOtherApps === true, { message: "other applications shown by human click" });
    assert.equal(await a.diagnostic("other-dom", `return Boolean(document.querySelector('.oow-other-apps-list'));`), true, "the other-applications list is rendered");
    await a.batch("other-toggle-off", [{ action: "click", selector: CONTROLS.otherToggle }]);
    await until(async () => (await a.read("open-with.state")).showOtherApps === false, { message: "other applications hidden by human click" });
    await a.batch("always-use-on", [{ action: "click", selector: CONTROLS.alwaysUse }]);
    await until(async () => (await a.read("open-with.state")).alwaysUse === true, { message: "always-use set by human click" });
    await a.batch("always-use-off", [{ action: "click", selector: CONTROLS.alwaysUse }]);
    await until(async () => (await a.read("open-with.state")).alwaysUse === false, { message: "always-use cleared by human click" });
    const other = [...apps.recommended, ...apps.other].find(app => app.id !== candidate.id);
    if (other) {
      await a.batch("app-click", [{ action: "click", selector: `.oow-app-item[data-app-id=${JSON.stringify(other.id)}]` }]);
      await until(async () => (await a.read("open-with.state")).selectedAppId === other.id, { message: "application selected by human click" });
      assert.equal(await a.diagnostic("selected-dom", `return document.querySelector('.oow-app-item[data-selected="true"]')?.dataset.appId ?? null;`), other.id);
    } else outcomes.push({ id: "human:app-click", skipped: "only one application is offered for the fixture type" });
    await a.batch("cancel-click", [{ action: "click", selector: CONTROLS.cancel }]);
    await a.gone();
    outcomes.push({ id: "human-cancel-closed-window-and-controller", chooser: "a" });

    // ---- chooser B: the cancel command closes the window and controller, with nothing launched --------------------------------------
    const windowsBefore = (await listWindows()).length;
    const b = await openChooser("b");
    const cancelled = await b.command("open-with.cancel");
    assert.equal(cancelled.data.cancelled, true);
    assert.equal(cancelled.verification.supported, false, "cancel has no in-window verification: closing is observed externally");
    await b.gone();
    assert.equal((await listWindows()).length, windowsBefore, "cancel launched nothing");
    outcomes.push({ id: "cancel-command-closed-window-and-controller", chooser: "b" });

    // ---- chooser D: the Escape key (a real key event on the document) runs the same cancel path -----------------------------------
    const d = await openChooser("d");
    await d.batch("escape-key", [{ action: "key", selector: CONTROLS.cancel, key: "Escape", code: "Escape" }]);
    await d.gone();
    assert.equal((await listWindows()).length, windowsBefore, "Escape launched nothing");
    outcomes.push({ id: "escape-key-closed-window-and-controller", chooser: "d" });

    // ---- chooser E: a document nothing here opens: the offered app is shown in App Center, and nothing is installed ----------------
    const officeFile = path.join(directory, "sample-letter.doc");
    await writeFile(officeFile, "AppMage Open With live qualification\n", { encoding: "utf8", mode: 0o644 });
    const e = await openChooser("e", officeFile);
    const offered = (await e.read("open-with.state")).suggestedApp;
    const appCenterBefore = (await listWindows()).filter(item => item.appId === APP_CENTER_ID);
    if (!offered || appCenterBefore.length > 0) {
      outcomes.push({ id: "open-with.app.get", skipped: offered ? "App Center is already open: its window belongs to the person" : "an app here opens the document, so none is offered" });
      await e.command("open-with.cancel");
    } else {
      const shown = await e.command("open-with.app.get");
      assert.deepEqual([shown.data.installed, shown.data.shownInAppCenter], [false, offered.id]);
      const appCenter = await until(async () => (await listWindows()).find(item => item.appId === APP_CENTER_ID), { timeout: 15000, message: "App Center to show the offered app" });
      restore.appCenterWindow = appCenter.id;
      outcomes.push({ id: "offered-app-shown-in-app-center", chooser: "e", app: offered.id });
    }
    await e.gone();

    // ---- opt-in: real submit, with exact snapshots and restoration ------------------------------------------------------------------
    if (withSubmit) {
      const c = await openChooser("c");
      const editorApp = (await c.read("open-with.apps")).recommended.find(app => app.id === EDITOR_ID);
      const editorWindows = (await listWindows()).filter(item => item.appId === EDITOR_ID);
      const editorControllers = (await surfaces()).filter(item => item.appId === EDITOR_ID);
      const associations = await rpc("OSConfigurationRpc.getSettings", { name: "desktop.associations" }).catch(() => undefined);
      const decision = submitPreflight({ editorWindows, editorControllers, associations: associations ?? null, recommendsEditor: Boolean(editorApp) });
      if (!decision.safe) {
        outcomes.push({ id: "submit", skipped: decision.problems });
        await c.batch("cancel-click", [{ action: "click", selector: CONTROLS.cancel }]);
        await c.gone();
      } else {
        restore.associations = JSON.parse(JSON.stringify(associations));
        restore.editorBefore = new Set((await listWindows()).filter(item => item.appId === EDITOR_ID).map(item => item.id));
        // Persist ALL original values (default-application settings and the editor's saved tabs) BEFORE the first mutation, so a crash or a
        // failed restoration never loses them. The chooser and the editor share one origin, so the chooser can read the editor's storage.
        restore.editorStorage = await c.diagnostic("editor-storage", `return localStorage.getItem(${JSON.stringify(EDITOR_STORAGE_KEY)});`);
        restore.recoveryFile = `/var/tmp/appmage-openwith-live-recovery-${crypto.randomUUID()}.json`;
        await writeFile(restore.recoveryFile, JSON.stringify({ settingsName: "desktop.associations", associations: restore.associations, editorStorage: { key: EDITOR_STORAGE_KEY, value: restore.editorStorage } }, null, 2), { mode: 0o600 });
        await c.command("open-with.app.select", { appId: EDITOR_ID });
        await c.command("open-with.always-use.set", { enabled: true });
        const submitted = await c.command("open-with.submit");
        assert.equal(submitted.data.launch.observed, true);
        assert.equal(submitted.data.launch.reusedExisting, false, "no editor window existed, so the launch must create a new one");
        restore.editorWindows = submitted.data.launch.windowIds;
        assert.ok(restore.editorWindows.length > 0, "the submit must report the window it created");
        await c.gone();   // the chooser closes itself after a verified submit
        outcomes.push({ id: "submit-closed-chooser", chooser: "c", editorWindows: restore.editorWindows });
        // Launch proof (above) is not document-load proof. The submit command proves only that the application started. Whether the
        // editor actually loaded THIS file is read from the editor's own read-only state, and reported separately; if the editor does not
        // expose it, that is reported as unsupported, never as proven.
        try {
          const editorSurface = await until(async () => (await surfaces()).find(item => item.appId === EDITOR_ID && item.readinessPhase === "ready"), { timeout: 15000, message: "the launched editor's controller" });
          const editorTarget = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, editorSurface[key]]));
          const response = await cli(["ui", "semantic", JSON.stringify(editorTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.state" })]);
          const editorState = semanticResult(response, editorTarget, "app.state.read").data.value;
          const loaded = Array.isArray(editorState?.tabs) && editorState.tabs.some(tab => tab.path === testFile);
          outcomes.push({ id: "document-load", proven: loaded, via: "text-editor.state (read-only)", note: loaded ? "the editor lists the fixture file in its tabs" : "the editor was launched but does not list the fixture file; launch proof only" });
        } catch (error) {
          outcomes.push({ id: "document-load", proven: false, unsupported: `the editor's own state could not be read (${error.message}); only the launch is proven` });
        }
      }
    } else outcomes.push({ id: "submit", skipped: "opt-in: pass 'submit' to launch an application and write the default-application setting (restored afterwards)" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    // ---- cleanup in order; any failure fails the run and suppresses passing evidence ---------------------------------------------------
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    // 1. close only the editor windows this run's own submit created, by exact id (reported by the submit, or found by comparing against
    //    the baseline taken before it, so a submit whose verification failed still has its new editor window removed), and observe them go
    if (restore.editorBefore) {
      await attempt("find editor windows created by a failed submit", async () => {
        for (const item of (await listWindows()).filter(window => window.appId === EDITOR_ID && !restore.editorBefore.has(window.id))) if (!restore.editorWindows.includes(item.id)) restore.editorWindows.push(item.id);
      });
    }
    for (const id of restore.editorWindows) {
      await attempt(`close editor window ${id}`, async () => {
        if ((await listWindows()).some(item => item.id === id)) await rpc("DesktopWindowRpc.performAction", { id, action: "close" });
        await until(async () => !(await listWindows()).some(item => item.id === id), { timeout: 10000, message: `editor window ${id} to close` });
      });
    }
    if (restore.editorBefore) {
      // the preflight guaranteed no editor controller existed, so none may remain once this run's own editor windows are gone
      await attempt("editor controllers to disconnect", () => until(async () => !(await surfaces()).some(item => item.appId === EDITOR_ID), { timeout: 10000, message: "the owned editor's controller to disconnect" }));
    }
    if (restore.appCenterWindow) {
      await attempt("close App Center", async () => {
        await rpc("DesktopWindowRpc.performAction", { id: restore.appCenterWindow, action: "close" });
        await until(async () => !(await listWindows()).some(item => item.id === restore.appCenterWindow), { timeout: 10000, message: "App Center to close" });
      });
    }
    // 2. restore the saved default-application settings exactly
    if (restore.associations) {
      await attempt("restore desktop.associations", async () => {
        await rpc("OSConfigurationRpc.saveSettings", { name: "desktop.associations", settings: restore.associations });
        assert.deepEqual(await rpc("OSConfigurationRpc.getSettings", { name: "desktop.associations" }), restore.associations, "associations not restored exactly");
      });
    }
    // 3. restore the editor's saved tabs through a throwaway same-origin chooser (the editor windows are already gone)
    if (restore.editorWindows.length > 0) {
      await attempt("restore text editor saved tabs", async () => {
        const witness = await openChooser("witness");
        const key = JSON.stringify(EDITOR_STORAGE_KEY);
        const original = JSON.stringify(restore.editorStorage);
        const after = await witness.diagnostic("restore-editor-storage", `
          const original = ${original};
          if (original === null) localStorage.removeItem(${key}); else localStorage.setItem(${key}, original);
          return localStorage.getItem(${key});`);
        assert.equal(after, restore.editorStorage, "editor saved tabs not restored exactly");
        await witness.batch("cancel-click", [{ action: "click", selector: CONTROLS.cancel }]);
        await witness.gone();
      });
    }
    // the recovery snapshot is discarded only when every restoration above was verified; otherwise it stays on disk and is reported
    if (restore.recoveryFile && problems.length === 0) {
      await attempt("discard recovery snapshot", async () => { await rm(restore.recoveryFile, { force: true }); restore.recoveryFile = null; });
    }
    // 4. every chooser this run opened must be gone (covers early failures)
    await attempt("close leftover choosers", async () => {
      const leftovers = (await listWindows()).filter(item => item.appId === CHOOSER_ID && opened.includes(item.windowInstanceId));
      for (const item of leftovers) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === CHOOSER_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned choosers to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === CHOOSER_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned chooser controllers to disconnect" });
    });
    await attempt("remove fixture directory", () => rm(directory, { recursive: true, force: true }));
    if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, recoveryFile: restore.recoveryFile, restoreHint: restore.recoveryFile ? "the original desktop.associations and the editor saved tabs are in recoveryFile (JSON); restore them with OSConfigurationRpc.saveSettings and the editor origin localStorage" : null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, cleanedUp: true })}\n`);
    } else {
      // Passing evidence exists only here: after every cleanup step above succeeded.
      process.stdout.write(`${JSON.stringify({ passed: true, mode: withSubmit ? "with-submit" : "no-submit", outcomes,
        qualification: withSubmit && !outcomes.some(item => item.skipped || item.blocked || (item.id === "document-load" && item.proven !== true)) ? {
          cleanup: true, exactTarget: true,
          gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
          jobs: ["select-application", "toggle-other-applications", "set-default-preference", "submit-file", "cancel-chooser", "show-offered-application"]
        } : null })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
