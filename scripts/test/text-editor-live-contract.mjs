// Installed live qualification for Text Editor. Invoked by `just test-text-editor-live <instance> <uid>`, never inline JS.
//
//   * Refuses to run (reports blocked, never passed) if the user already has a Text Editor window or controller: the editor is a
//     shared tabbed window and this script must not drive, restore or close anything that is not its own.
//   * Owns one fresh Text Editor window (unique windowInstanceId) locked to an exact controllerInstanceId + generation, and only
//     synthetic files inside one uniquely named folder under the session home that it creates and removes.
//   * The editor persists its tabs in browser storage shared with other first-party apps. That value is read BEFORE the editor is
//     launched (through a throwaway Open With chooser, which shares the origin), written to a recovery file under /var/tmp, restored
//     and compared exactly after the run, and the recovery file is removed only after a verified restoration.
//   * Semantic commands go through semanticResult. Human parity runs as file-based `os-cfg ui batch` phases (real clicks, typing and
//     keys on the editor's own toolbar, find/replace panel and tab strip), read back from state, the buffer AND the owning file RPC.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const EDITOR_ID = "org.appmage.TextEditor";
const WITNESS_ID = "org.appmage.OpenWith";
const STORAGE_KEY = "ote-tabs-state";
export const LIVE_GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);

// Test-only count for this synthetic TipTap document. Undo can legitimately
// restore an earlier slash; choosing an item consumes one current paragraph,
// not every literal slash anywhere in the document.
export function slashParagraphCount(html) { return [...String(html).matchAll(/<p(?:\s[^>]*)?>\/<\/p>/gu)].length; }

// This exact test-only guard also runs inside the acting overlay eval. Controller
// generation alone does not identify a popup in the long-lived overlay WebView.
export function assertOwnedManagedTransient(request, source, expected = null) {
  if (!request || !["resource_picker", "dialog"].includes(request.component)) throw new Error("MANAGED_SURFACE_REQUIRED");
  if (typeof request.requestId !== "string" || !request.requestId || !Number.isSafeInteger(request.generation) || request.generation < 1) throw new Error("INVALID_TRANSIENT_IDENTITY");
  if (!source?.appId || !source?.windowInstanceId || request.source?.appId !== source.appId || request.source?.windowInstanceId !== source.windowInstanceId) throw new Error("FOREIGN_TRANSIENT");
  if (request.props?.password === true || request.props?.sensitive === true || request.props?.type === "prompt-password") throw new Error("PROTECTED_DIALOG");
  if (expected && (request.requestId !== expected.requestId || request.generation !== expected.generation || request.component !== expected.component)) throw new Error("STALE_TARGET");
  return { requestId: request.requestId, generation: request.generation, component: request.component };
}
// the command whose verified outcome is the evidence for each supported job (reads and regex are marked by assertions instead)
export const COMMAND_JOBS = Object.freeze({
  "text-editor.document.new": "new-document", "text-editor.document.open": "open-document", "document.save": "save-path-bound-tab",
  "text-editor.document.save-as": "save-as-new-file", "text-editor.tab.select": "select-tab", "text-editor.tab.close": "close-tab",
  "text-editor.tab.rename": "rename-tab", "text-editor.tab.duplicate": "duplicate-tab", "text-editor.mode.set": "set-mode", "text-editor.append-plain-text": "append-literal-text",
  "text-editor.find": "find-in-active-document", "text-editor.search.set-open": "toggle-find-panel", "text-editor.search.options": "set-search-options",
  "text-editor.search.navigate": "navigate-matches", "text-editor.search.replace": "replace-matches", "text-editor.edit.undo": "undo",
  "text-editor.edit.redo": "redo", "text-editor.format.toggle": "toggle-format", "text-editor.terminal.set-open": "toggle-terminal-drawer",
  "text-editor.terminal.send-input": "drawer-send-input", "text-editor.terminal.read-output": "drawer-read-output", "text-editor.view.word-wrap": "set-word-wrap",
  "app.tab.new": "shared-new-tab", "app.tab.select": "shared-select-tab", "app.tab.pin.set": "pin-tab", "app.tabs.close-scope": "close-several-tabs",
  "text-editor.document.set-encoding": "set-encoding", "text-editor.document.replace-text": "replace-open-text", "text-editor.view.auto-save": "set-auto-save",
  "text-editor.document.print": "print-document", "text-editor.disk-change.reload": "disk-change-reload", "text-editor.disk-change.keep": "disk-change-keep",
  "text-editor.disk-change.compare": "disk-change-compare"
});
/** Jobs whose proof is an assertion on the result, not a command's own check. */
export const PROVEN_JOBS = Object.freeze(["read-state", "read-buffer", "regex-find-replace", "save-as-replace"]);
export const JOBS = Object.freeze([...new Set([...Object.values(COMMAND_JOBS), ...PROVEN_JOBS])]);

const NAMES_ITS_FILE = new Set(["text-editor.append-plain-text", "text-editor.search.replace", "text-editor.document.set-encoding", "text-editor.document.replace-text",
  "text-editor.edit.undo", "text-editor.edit.redo", "text-editor.format.toggle"]);

const OWNED_HANDLES_SOURCE = `
  const instances = app.layoutEngine?.componentManager?.componentInstances;
  const list = instances instanceof Map ? [...instances.values()] : Object.values(instances || {});
  const components = list.filter(item => item?.constructor?.name === "OsTextEditorApp");
  if (components.length !== 1) return null;
  return [...(components[0].transients?.handles?.values?.() || [])].map(handle => ({ requestId: String(handle.requestId), generation: Number(handle.generation) }));`;

export const CONTROLS = Object.freeze({
  searchToggle: 'button[title^="Find & Replace"]', undo: 'button[title^="Undo"]', redo: 'button[title^="Redo"]', save: 'button[title^="Save (Ctrl+S)"]',
  findInput: ".ote-search-panel .ote-search-row:nth-child(1) .ote-search-input", replaceInput: ".ote-search-panel .ote-search-row:nth-child(2) .ote-search-input",
  bold: 'button[title="Bold"]', heading1: 'button[title="Heading 1"]', terminalToggle: 'button[title^="Toggle Terminal"]', wrapToggle: 'button[title^="Toggle Word Wrap"]',
  matchCase: ".ote-search-opts button:nth-child(1)", useRegex: ".ote-search-opts button:nth-child(3)", replaceAll: ".ote-search-panel .ote-search-row:nth-child(2) .ote-search-actions button:nth-child(2)"
});

/** Pure: the run may start only when the editor is not already in use by the user. */
export function startPreflight({ editorWindows, editorControllers }) {
  const problems = [];
  if (!Array.isArray(editorWindows)) problems.push("UNREADABLE_WINDOWS");
  else if (editorWindows.length > 0) problems.push("TEXT_EDITOR_OPEN: the editor is a shared tabbed window the user already has open");
  if (!Array.isArray(editorControllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (editorControllers.length > 0) problems.push("TEXT_EDITOR_CONTROLLER_CONNECTED: an editor surface exists");
  return { safe: problems.length === 0, problems };
}

/** Absence is proven by a successful canonical parent listing, never by swallowing an RPC error. */
export function entryExistsInListing(listing, filePath) {
  if (!listing || !Array.isArray(listing.files)) throw new Error("UNREADABLE_DIRECTORY");
  const matches = listing.files.filter(item => item?.name === path.basename(filePath));
  if (matches.length > 1) throw new Error("AMBIGUOUS_ENTRY");
  return matches.length === 1;
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  // "rich-audit" runs ONLY the rich typing and horizontal-rule phase (same setup and cleanup); no argument runs the whole contract
  const mode = process.argv[3] || "full";
  assert.ok(["full", "rich-audit", "rich-guard", "html-audit", "picker-audit", "word-wrap", "controls", "bindings", "human-save-as", "managed-save-as"].includes(mode), "unknown mode");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-text-editor-live-"));
  const outcomes = [];
  const proven = new Set();   // jobs shown by an assertion rather than by a verified command outcome
  const humanRun = { readyFile: null, readyContent: null, opened: false, ownedHandles: null, picker: null };   // what the human-assisted mode created, so only that is ever removed
  let cleanupManagedTransient = null;
  let ptyBaseline = null;    // the user's PTY session ids before the run: the embedded drawer's shell must not outlive its window
  const exactTargets = [];   // every window/controller/generation this run drove (reported in the final JSON)
  const cleanupLog = [];     // every cleanup step and whether it succeeded
  const owned = { instances: [], witnesses: [] };
  const restore = { storage: undefined, recoveryFile: null, launched: false };
  let blocked = null;
  let failed = null;
  let folder = null;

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
  const exists = async filePath => entryExistsInListing(await rpc("FileManagerRpc.listDirectory", { directoryPath: path.dirname(filePath), showHidden: true }), filePath);
  const fileText = async filePath => (await rpc("FileManagerRpc.readFile", { filePath })).content;
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };

  /** Launch an owned window of an app and return a session locked to its exact controller instance and generation. */
  async function openSurface(appId, label, params = {}) {
    const instance = `text-editor-test-${label}-${crypto.randomUUID()}`;
    (appId === EDITOR_ID ? owned.instances : owned.witnesses).push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: appId, startupIntent: "new", windowInstanceId: instance, ...params });
    let target;
    const readyBy = Date.now() + 25000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === appId && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, `AMBIGUOUS_TARGET: owned ${label}`);
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, `Owned ${label} window must become operationally ready`);
    exactTargets.push({ label, ...target });
    const session = {
      instance, target, label,
      async command(id, value = {}) {
        // what changes the text of a document with a file names that file, as every caller must
        if (NAMES_ITS_FILE.has(id) && !("path" in value)) {
          const read = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.state" })]), target, "app.state.read").data;
          const state = read?.value ?? read, file = state.tabs?.find(tab => tab.id === state.activeTabId)?.path;
          if (file) value = { ...value, path: file };
        }
        // what loses or replaces work names the document as it is now
        if (!("document" in value) && (value.discardChanges || value.replace === true || ["text-editor.disk-change.reload", "text-editor.disk-change.keep"].includes(id))) {
          const read = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.state" })]), target, "app.state.read").data;
          const state = read?.value ?? read, waiting = state.tabs?.filter(tab => tab.changedOnDisk) || [];
          const wanted = value.tabId ?? (id.startsWith("text-editor.disk-change.") && waiting.length === 1 ? waiting[0].id : state.activeTabId);
          const { document, diskVersion } = state.tabs?.find(tab => tab.id === wanted) || {};
          if (id === "text-editor.disk-change.keep") value = { ...value, diskVersion: diskVersion ?? 1 };
          else if (document) value = { ...value, document };
        }
        const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
        const result = semanticResult(response, target, id);
        outcomes.push({ id, verified: result.verification });
        return result;
      },
      async sharedTabCommand(id, value) {
        assert.ok(["app.tab.pin.set", "app.tabs.close-scope", "app.tab.new", "app.tab.select"].includes(id));
        // Shared-base commands are UiController descriptors, not Feature
        // outcomes. Require their own real verifier and exact live incarnation;
        // never mistake an unverified raw dispatch for semantic success.
        const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
        assert.equal(response.ok, true); assert.equal(response.results.length, 1);
        const step = response.results[0]; assert.equal(step.ok, true);
        for (const state of [step.value.before, step.value.after]) {
          assert.equal(state.controllerInstanceId, target.controllerInstanceId);
          assert.equal(state.generation, target.generation);
          assert.equal(state.windowInstanceId, target.windowInstanceId);
        }
        assert.equal(step.value.verification.supported, true);
        assert.equal(step.value.verification.passed, true);
        outcomes.push({ id, verified: step.value.verification });
        return step.value.result;
      },
      async read(id, input = {}) { return (await session.command("app.state.read", { id, input })).data.value; },
      async diagnostic(name, code) {
        const file = path.join(scratch, `${label}-${name}.js`);
        await writeFile(file, code);
        const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
        if (!result?.results) return result;
        assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
        assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
        return result.results[0].value;
      },
      async batch(name, steps) {
        const file = path.join(scratch, `${label}-${name}.json`);
        await writeFile(file, JSON.stringify({ steps }));
        const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
        assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
        assert.equal(result.generation ?? target.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
        outcomes.push({ id: `human:${name}`, steps: result.results.length });
        return result.results.map(step => step.value);
      },
      async close() {
        const window = (await listWindows()).find(item => item.appId === appId && item.windowInstanceId === instance);
        if (window) await rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
        await until(async () => !(await surfaces()).some(item => item.controllerInstanceId === target.controllerInstanceId) && !(await listWindows()).some(item => item.appId === appId && item.windowInstanceId === instance), { timeout: 10000, message: `${label} window and controller to disappear` });
      }
    };
    return session;
  }

  try {
    const home = (await exec("getent", ["passwd", uid])).stdout.trim().split(":")[5];
    assert.ok(home?.startsWith("/"), "session user's home must resolve");
    const start = startPreflight({ editorWindows: (await listWindows()).filter(item => item.appId === EDITOR_ID), editorControllers: (await surfaces()).filter(item => item.appId === EDITOR_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }

    ptyBaseline = (await rpc("TerminalRpc.listSessions")).map(item => item.id).sort();
    const folderName = `appmage-contract-test-${crypto.randomUUID()}`;
    folder = `${home}/${folderName}`;
    const textFile = `${folder}/contract.txt`, richFile = `${folder}/contract.md`, humanFile = `${folder}/human.txt`, witnessFile = `${folder}/witness.txt`;
    const original = "alpha beta alpha\n", humanOriginal = "gamma delta gamma\n";
    await rpc("FileManagerRpc.createDirectory", { parentPath: home, name: folderName });
    await rpc("FileManagerRpc.writeFile", { filePath: textFile, content: original });
    await rpc("FileManagerRpc.writeFile", { filePath: richFile, content: "# Title\n\nbody text\n" });
    await rpc("FileManagerRpc.writeFile", { filePath: humanFile, content: humanOriginal });
    await rpc("FileManagerRpc.writeFile", { filePath: witnessFile, content: "witness\n" });
    const toolbarFile = `${folder}/toolbar.md`;
    await rpc("FileManagerRpc.writeFile", { filePath: toolbarFile, content: "plain line\n" });
    const regexFile = `${folder}/regex.txt`;
    const regexOriginal = `omega beta omega\n${"a".repeat(40)}b\n`;   // the second line is the catastrophic-backtracking input: on the installed JavaScriptCore (.*a){12}$ takes seconds on 30 characters
    await rpc("FileManagerRpc.writeFile", { filePath: regexFile, content: regexOriginal });

    // ---- snapshot the editor's persisted tabs BEFORE launching it, and persist the recovery file before any mutation -------------------
    const witness = await openSurface(WITNESS_ID, "witness-before", { filePath: witnessFile });
    restore.storage = await witness.diagnostic("storage-before", `return localStorage.getItem(${JSON.stringify(STORAGE_KEY)});`);
    restore.recoveryFile = `/var/tmp/appmage-text-editor-live-recovery-${crypto.randomUUID()}.json`;
    await writeFile(restore.recoveryFile, JSON.stringify({ key: STORAGE_KEY, value: restore.storage }, null, 2), { mode: 0o600 });
    // Do not restore the user's persisted unsaved documents into a test window.
    // The exact value is already durably backed up and will be restored below.
    await witness.diagnostic("storage-isolate", `const expected = ${JSON.stringify(restore.storage ?? null)}; if (localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== expected) throw new Error('STALE_TEST_STORAGE'); localStorage.removeItem(${JSON.stringify(STORAGE_KEY)}); return { isolated: true };`);
    restore.launched = true; // restore even when editor launch fails after isolation
    await witness.close();

    // ---- the owned editor window ------------------------------------------------------------------------------------------------------
    const editor = await openSurface(EDITOR_ID, "editor");
    restore.launched = true;
    const state = () => { proven.add("read-state"); return editor.read("text-editor.state"); };
    const buffer = async () => { proven.add("read-buffer"); return (await editor.read("text-editor.buffer", { length: 4096 })).text; };
    const initial = await state();
    assert.equal(initial.ready, true);
    // Auto Save is on by default and would write each edit a second later; it has its own check below.
    restore.autoSave = initial.autoSave;
    restore.setAutoSave = enabled => editor.command("text-editor.view.auto-save", { enabled });
    await restore.setAutoSave(false);
    const preexisting = new Set(initial.tabs.map(tab => tab.id));   // an untitled or restored tab the editor created itself
    const created = new Set();
    // TASK-477: word wrap through the semantic setter and the real toolbar button, checked on the engine's own DOM
    const wrapPhase = async () => {
      const wrapFile = `${folder}/wrap.txt`;
      const longLine = `${"wordy ".repeat(120)}end\n`;
      const wrapContent = `short line\n${longLine}third line\n`;
      await rpc("FileManagerRpc.writeFile", { filePath: wrapFile, content: wrapContent });
      let tab = (await editor.command("text-editor.document.open", { path: wrapFile })).data.tabId; created.add(tab);
      const probe = () => editor.diagnostic("wrap-probe", `
        const content = document.querySelector('.cm-content');
        const lines = [...document.querySelectorAll('.cm-line')];
        return { wrapping: content?.classList.contains('cm-lineWrapping') === true, whiteSpace: content ? getComputedStyle(content).whiteSpace : null,
          marker: content?.__wrapMarker === 'kept', shortHeight: Math.round(lines[0]?.getBoundingClientRect().height || 0), longHeight: Math.round(lines[1]?.getBoundingClientRect().height || 0) };`);
      const mark = () => editor.diagnostic("wrap-mark", `const content = document.querySelector('.cm-content'); content.__wrapMarker = 'kept'; return true;`);
      const tabState = async () => (await state()).tabs.find(item => item.id === tab);
      const fileBefore = await fileText(wrapFile);
      assert.equal((await state()).wordWrap, true, "word wrap defaults to on");
      let seen = await probe();
      assert.equal(seen.wrapping, true, "the engine wraps");
      assert.ok(seen.longHeight > seen.shortHeight * 1.5, `the long line shows as several visual lines (${JSON.stringify(seen)})`);
      // an edit first, so the undo history exists before wrapping changes
      await editor.command("text-editor.append-plain-text", { text: "EDIT" });
      const edited = await buffer();
      assert.ok(edited.endsWith("EDIT"));
      await mark();
      // semantic off: the SAME editor (the marker survives), the engine really stops wrapping after the measure
      const off = await editor.command("text-editor.view.word-wrap", { enabled: false });
      const evidence = off.verification.evidence;
      assert.deepEqual([evidence.wrapping, evidence.changed, evidence.measured, evidence.viewPreserved, evidence.bufferUnchanged, evidence.selectionUnchanged, evidence.dirtyUnchanged], [false, true, true, true, true, true, true]);
      seen = await probe();
      assert.deepEqual([seen.wrapping, seen.marker], [false, true], "wrapping stopped and the editor was NOT remounted");
      assert.ok(!/wrap|break/u.test(seen.whiteSpace || ""), `computed white space is not wrapping (${seen.whiteSpace})`);
      assert.ok(seen.longHeight <= seen.shortHeight * 1.5, `the long line is one visual line (${JSON.stringify(seen)})`);
      assert.equal((await state()).wordWrap, false);
      assert.equal(await buffer(), edited, "the buffer is unchanged");
      // idempotent
      const again = await editor.command("text-editor.view.word-wrap", { enabled: false });
      assert.equal(again.verification.evidence.changed, false);
      assert.equal((await probe()).marker, true);
      // human parity: the real toolbar button runs the same command with the opposite value, still without a remount
      await editor.batch("wrap-toolbar-on", [{ action: "click", selector: CONTROLS.wrapToggle }]);
      await until(async () => (await state()).wordWrap === true, { message: "the toolbar button to turn word wrap on" });
      await until(async () => { const now = await probe(); return now.wrapping === true && now.longHeight > now.shortHeight * 1.5; }, { timeout: 8000, message: "the engine to wrap the long line after the button" });
      assert.equal((await probe()).marker, true, "the button did not remount the editor");
      await editor.batch("wrap-toolbar-off", [{ action: "click", selector: CONTROLS.wrapToggle }]);
      await until(async () => (await state()).wordWrap === false, { message: "the toolbar button to turn word wrap off" });
      await until(async () => (await probe()).wrapping === false, { timeout: 8000, message: "the engine to stop wrapping after the button" });
      const on = await editor.command("text-editor.view.word-wrap", { enabled: true });
      assert.equal(on.verification.evidence.wrapping, true);
      // history survived every wrap change: undo restores the text before the edit, redo restores the edit
      const base = edited.slice(0, -"EDIT".length);
      await editor.command("text-editor.edit.undo");
      assert.equal(await buffer(), base, "undo after the wrap changes restores the text before the edit");
      await editor.command("text-editor.edit.redo");
      assert.equal(await buffer(), edited, "redo restores the edit");
      assert.equal((await tabState()).dirty, true, "the unsaved edit is still unsaved");
      assert.equal(await fileText(wrapFile), fileBefore, "nothing was written");
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }); created.delete(tab);
      // rich mode: a typed refusal, and the setting is not changed
      const richFile = `${folder}/wrap-rich.md`;
      await rpc("FileManagerRpc.writeFile", { filePath: richFile, content: "plain\n" });
      tab = (await editor.command("text-editor.document.open", { path: richFile })).data.tabId; created.add(tab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      const flagBefore = (await state()).wordWrap;
      await rejects(editor.command("text-editor.view.word-wrap", { enabled: !flagBefore }), /CONTROL_NOT_ACTIONABLE/u, "word wrap in a rich tab");
      assert.equal((await state()).wordWrap, flagBefore, "a refusal leaves the setting alone");
      await editor.command("text-editor.tab.close", { tabId: tab }); created.delete(tab);
      outcomes.push({ id: "word-wrap.semantic-and-human", defaultOn: true, offVerified: true, noRemount: true, idempotent: true, humanButton: true, undoRedoAfterWrap: true, richRefused: "CONTROL_NOT_ACTIONABLE" });
    };
    // Evidence only (no product change): one real click or key event on each already implemented control that had only a
    // command-level proof, asserting the same command's outcome. Gated: every observation is an assertion.
    const controlsPhase = async () => {
      const textFile = `${folder}/controls.txt`, mdFile = `${folder}/controls.md`, secondFile = `${folder}/controls-second.txt`;
      const textContent = "alpha beta alpha gamma\nsecond line\n";
      await rpc("FileManagerRpc.writeFile", { filePath: textFile, content: textContent });
      await rpc("FileManagerRpc.writeFile", { filePath: mdFile, content: "alpha beta gamma\n" });
      await rpc("FileManagerRpc.writeFile", { filePath: secondFile, content: "second tab\n" });
      const key = (label, step) => editor.batch(label, [{ action: "key", ...step }]);
      const click = (label, selector) => editor.batch(label, [{ action: "click", selector }]);
      const FIND = ".ote-search-row:nth-child(1)", REPLACE = ".ote-search-row:nth-child(2)";
      const SEL = {
        wholeWord: ".ote-search-opts button:nth-child(2)", prev: `${FIND} .ote-search-actions button:nth-child(1)`, next: `${FIND} .ote-search-actions button:nth-child(2)`,
        close: ".ote-search-close", replaceOne: `${REPLACE} .ote-search-actions button:nth-child(1)`,
        richMode: ".ote-mode-btn:nth-child(1)", codeMode: ".ote-mode-btn:nth-child(2)", addTab: ".oas-add-tab-button"
      };
      const activeTab = async () => { const snapshot = await state(); return snapshot.tabs.find(item => item.id === snapshot.activeTabId); };
      const proseHtml = async () => String(await editor.diagnostic("prose-html", `return document.querySelector('.ProseMirror')?.innerHTML ?? null;`));
      const searchOpen = async () => (await state()).search.open;
      const focusedIsReplace = () => editor.diagnostic("focus", `const a = document.activeElement; return !!a && a.classList.contains('ote-search-input') && !!a.closest('.ote-search-row:nth-child(2)');`);

      // ---- code tab: hotkeys, search panel buttons, replace current ----
      let tab = (await editor.command("text-editor.document.open", { path: textFile })).data.tabId; created.add(tab);
      assert.equal((await activeTab()).mode, "code");
      await key("ctrl-f", { selector: ".cm-content", key: "f", code: "KeyF", ctrl: true });
      await until(searchOpen, { message: "Ctrl+F to open the find panel through search.set-open" });
      await click("search-close-click", SEL.close);
      await until(async () => (await searchOpen()) === false, { message: "the Close button to close the panel" });
      await key("ctrl-h", { selector: ".cm-content", key: "h", code: "KeyH", ctrl: true });
      await until(searchOpen, { message: "Ctrl+H to open the panel" });
      assert.equal(await focusedIsReplace(), true, "Ctrl+H focuses the replace field");
      await click("search-close-click-2", SEL.close);
      await until(async () => (await searchOpen()) === false, { message: "panel closed again" });
      await key("ctrl-backtick", { selector: ".cm-content", key: "`", code: "Backquote", ctrl: true });
      await until(async () => (await state()).terminalOpen === true, { timeout: 15000, message: "Ctrl+` to open the drawer" });
      await key("ctrl-backtick-2", { selector: ".cm-content", key: "`", code: "Backquote", ctrl: true });
      await until(async () => (await state()).terminalOpen === false, { timeout: 8000, message: "Ctrl+` to hide the drawer" });
      // panel buttons
      await editor.command("text-editor.find", { query: "alpha" });
      assert.equal((await state()).search.matchCount, 3 - 1, "two literal matches");
      await click("whole-word-click", SEL.wholeWord);
      await until(async () => (await state()).search.wholeWord === true, { message: "the Whole word button" });
      await click("whole-word-click-off", SEL.wholeWord);
      await until(async () => (await state()).search.wholeWord === false, { message: "Whole word off" });
      const startIndex = (await state()).search.index;
      await click("next-click", SEL.next);
      await until(async () => (await state()).search.index !== startIndex, { message: "the Next button to move to the other match" });
      await click("prev-click", SEL.prev);
      await until(async () => (await state()).search.index === startIndex, { message: "the Previous button to move back" });
      await editor.batch("replace-type", [{ action: "type", selector: CONTROLS.replaceInput, value: "OMEGA" }]);
      const beforeReplace = await buffer();
      await click("replace-current-click", SEL.replaceOne);
      await until(async () => (await buffer()) !== beforeReplace, { message: "Replace to change the current match" });
      assert.equal(((await buffer()).match(/OMEGA/gu) || []).length, 1, "exactly the current match was replaced");
      await click("undo-click", CONTROLS.undo);
      await until(async () => (await buffer()) === beforeReplace, { message: "Undo to restore the replaced match" });
      await editor.command("text-editor.search.set-open", { open: false });
      // ---- tabs: plus button creates a tab through document.new, a click on a tab selects it ----
      const tabsBefore = (await state()).tabs.length;
      await click("add-tab-click", SEL.addTab);
      await until(async () => (await state()).tabs.length === tabsBefore + 1, { message: "the plus button to add a tab" });
      const untitled = (await activeTab());
      assert.equal(untitled.path, null);
      created.add(untitled.id);
      await click("select-first-tab", `.oas-tab[data-tab-id=${JSON.stringify(tab)}]`);
      await until(async () => (await activeTab()).id === tab, { message: "a click on a tab to select it" });
      await editor.command("text-editor.tab.close", { tabId: untitled.id, discardChanges: true }); created.delete(untitled.id);
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }); created.delete(tab);
      assert.equal(await fileText(textFile), textContent, "the text file was never written");

      // ---- rich tab: every format button once, then the mode buttons ----
      tab = (await editor.command("text-editor.document.open", { path: mdFile })).data.tabId; created.add(tab);
      await click("mode-rich-click", SEL.richMode);
      await until(async () => (await activeTab()).mode === "wysiwyg", { message: "the Rich Text button" });
      const alignment = await editor.diagnostic("unavailable-alignment", `return ["Align Left", "Align Center", "Align Right"].map(name => { const nodes = [...document.querySelectorAll(".ote-toolbar button")].filter(node => node.title.startsWith(name)); return { count: nodes.length, disabled: nodes[0]?.disabled === true, explained: nodes[0]?.title.endsWith(" (not available)") === true }; });`);
      assert.deepEqual(alignment, Array.from({ length: 3 }, () => ({ count: 1, disabled: true, explained: true })), "unavailable vendor alignment is explicitly disabled, not a silently supported operation");
      outcomes.push({ id: "alignment.unavailable", controls: 3, disabled: true, explained: true });
      const selectWord = async () => { await editor.command("text-editor.find", { query: "beta" }); await editor.command("text-editor.search.navigate", { direction: "next" }); };
      const buttons = {
        italic: ['button[title="Italic"]', /<em>/u], underline: ['button[title="Underline"]', /<u>/u], strike: ['button[title="Strikethrough"]', /<s>/u],
        code: ['button[title="Inline Code"]', /<code>/u], codeBlock: ['button[title="Code Block"]', /<pre>/u], h2: ['button[title="Heading 2"]', /<h2>/u],
        h3: ['button[title="Heading 3"]', /<h3>/u], bulletList: ['button[title="Bullet List"]', /<ul>/u], orderedList: ['button[title="Ordered List"]', /<ol>/u],
        blockquote: ['button[title="Blockquote"]', /<blockquote>/u], hr: ['button[title="Horizontal Rule"]', /<hr/u]
      };
      const seen = {};
      for (const [name, [selector, pattern]] of Object.entries(buttons)) {
        await selectWord();
        await click(`format-${name}-click`, selector);
        await until(async () => pattern.test(await proseHtml()), { message: `the ${name} button to change the document` });
        seen[name] = true;
        await click(`format-${name}-undo`, CONTROLS.undo);
        await until(async () => !pattern.test(await proseHtml()), { message: `Undo to remove ${name}` });
      }
      await editor.command("text-editor.search.set-open", { open: false });
      await click("mode-code-click", SEL.codeMode);
      await until(async () => (await activeTab()).mode === "code", { message: "the Source Code button" });
      const mdBytes = await fileText(mdFile);
      assert.equal(mdBytes, "alpha beta gamma\n", "no format click wrote the file");
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }).catch(() => {}); created.delete(tab);
      // ---- TASK-482: Ctrl+N and the slash palette run the shared commands ----
      const slashFile = `${folder}/slash.md`;
      await rpc("FileManagerRpc.writeFile", { filePath: slashFile, content: "seed line\n" });
      tab = (await editor.command("text-editor.document.open", { path: slashFile })).data.tabId; created.add(tab);
      await click("slash-mode-code", SEL.codeMode);
      await until(async () => (await activeTab()).mode === "code", { message: "source mode before Ctrl+N" });
      const tabsBeforeNew = (await state()).tabs.length;
      await key("ctrl-n", { selector: ".cm-content", key: "n", code: "KeyN", ctrl: true });
      await until(async () => (await state()).tabs.length === tabsBeforeNew + 1, { message: "Ctrl+N to add exactly one tab" });
      await new Promise(resolve => setTimeout(resolve, 600));
      assert.equal((await state()).tabs.length, tabsBeforeNew + 1, "exactly one tab, never two");
      const fresh = await activeTab();
      assert.equal(fresh.path, null, "the new tab is untitled and active");
      await editor.command("text-editor.tab.close", { tabId: fresh.id, discardChanges: true }); created.delete(fresh.id);
      await editor.command("text-editor.tab.select", { tabId: tab });
      await click("slash-mode-rich", SEL.richMode);
      await until(async () => (await activeTab()).mode === "wysiwyg", { message: "rich mode for the slash palette" });
      const stamp = Math.random().toString(16).slice(2, 8);
      // atEnd moves the caret to the end of the document first; a continuation types where the caret already is (the rich
      // editor keeps a trailing empty paragraph after a heading, so "the end" is not inside the new heading)
      const prose = (text, atEnd = true) => editor.diagnostic("slash-type", `
        const root = document.querySelector('.ProseMirror'); root.focus();
        if (${atEnd}) { const selection = window.getSelection(); selection.selectAllChildren(root); selection.collapseToEnd(); }
        return document.execCommand('insertText', false, ${JSON.stringify(text)});`);
      const paletteItems = () => editor.diagnostic("palette", `return [...document.querySelectorAll('.ote-slash-item .ote-slash-label')].map(node => node.textContent);`);
      const choose = index => editor.diagnostic("palette-choose", `
        const item = document.querySelectorAll('.ote-slash-item')[${index}];
        item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
        const components = Object.values(app.layoutEngine.componentManager.componentInstances).filter(component => component.constructor.name === 'OsTextEditorApp');
        if (components.length !== 1) throw new Error('AMBIGUOUS_TARGET');
        await components[0]._humanQueue;
        return true;`);
      const openPalette = async () => {
        await key("slash-enter", { selector: ".ProseMirror", key: "Enter", code: "Enter" });
        await prose("/");
        await key("slash-key", { selector: ".ProseMirror", key: "/", code: "Slash" });
        await until(async () => (await paletteItems()).length === 8, { message: "the slash palette with its eight items" });
      };
      const items = ["Heading 1", "Heading 2", "Heading 3", "Bullet List", "Ordered List", "Code Block", "Blockquote", "Divider"];
      const expectedTag = { "Heading 2": /<h2>/u, "Bullet List": /<ul>/u, "Code Block": /<pre>/u, "Divider": /<hr/u };
      for (const label of ["Heading 2", "Bullet List", "Code Block", "Divider"]) {
        await openPalette();
        assert.deepEqual(await paletteItems(), items, "the palette lists the eight items");
        const beforeChoice = await proseHtml();
        await choose(items.indexOf(label));
        await until(async () => expectedTag[label].test(await proseHtml()), { message: `the slash item ${label} to apply through format.toggle` });
        const afterChoice = await proseHtml();
        outcomes.push({ id: "slash-choice-diagnostic", label, before: beforeChoice.slice(0, 4096), after: afterChoice.slice(0, 4096) });
        assert.equal(slashParagraphCount(afterChoice), slashParagraphCount(beforeChoice) - 1, `one current slash paragraph is consumed after ${label}; earlier literal slashes remain`);
        await click(`slash-undo-${label}`, CONTROLS.undo);
      }
      // saved Markdown regression: a heading made through the palette is typed into and persists
      await openPalette();
      await choose(1);
      await until(async () => /<h2>/u.test(await proseHtml()), { message: "Heading 2 through the palette" });
      await prose(`slash-${stamp}`, false);
      await editor.command("document.save", { filePath: slashFile });
      const slashSaved = await fileText(slashFile);
      assert.ok(slashSaved.includes(`slash-${stamp}\n${"-".repeat(`slash-${stamp}`.length)}`), `the palette heading is saved as a Setext heading (${JSON.stringify(slashSaved)})`);
      assert.ok(slashSaved.startsWith("seed line"), "the original text is intact");
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }).catch(() => {}); created.delete(tab);
      outcomes.push({ id: "controls.human-parity", hotkeys: ["ctrl+f", "ctrl+h", "ctrl+`"], searchButtons: ["whole-word", "next", "prev", "close", "replace-current"], tabs: ["plus", "select"], modes: ["rich", "source"], formatButtons: Object.keys(seen), ctrlN: true, slashItems: ["Heading 2", "Bullet List", "Code Block", "Divider"], slashHeadingSaved: true });
    };
    // B4 (software-only): hotkeys, tab navigation, tab search and the rendered application / tab context menu rows, on owned clean
    // synthetic documents. Nothing here opens a native picker or a dirty prompt; Open File and Save As rows are deliberately not clicked.
    // Pin Tab and Duplicate Tab are recorded as OBSERVATIONS (their effect, if any), never asserted as supported.
    const bindingsPhase = async () => {
      const names = ["bind-a.txt", "bind-b.txt", "bind-c.txt"];
      const files = names.map(name => `${folder}/${name}`);
      for (const [index, file] of files.entries()) await rpc("FileManagerRpc.writeFile", { filePath: file, content: `binding fixture ${index}\n` });
      const tabIds = [];
      for (const file of files) { const id = (await editor.command("text-editor.document.open", { path: file })).data.tabId; created.add(id); tabIds.push(id); }
      const snapshot = async () => { const now = await state(); return { ids: now.tabs.map(tab => tab.id), active: now.activeTabId, tabs: now.tabs }; };
      const record = { steps: [], observations: {}, menus: {} };
      const hotkey = (key, extra = {}) => editor.diagnostic(`hk-${key}-${Object.keys(extra).join("")}`, `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ${Object.entries(extra).map(([name, value]) => `${name}: ${value}`).join(", ")}, bubbles: true, cancelable: true })); return { sent: true };`);
      const orderIds = async () => (await snapshot()).ids;
      const activeId = async () => (await snapshot()).active;
      // 1. tab navigation hotkeys, in the editor's own tab order
      await editor.command("text-editor.tab.select", { tabId: tabIds[0] });
      let order = await orderIds();
      const indexOf = async () => order.indexOf(await activeId());
      const expectStep = async (label, delta, action) => {
        order = await orderIds();
        const before = order.indexOf(await activeId());
        await action();
        const want = order[(before + delta + order.length) % order.length];
        await until(async () => (await activeId()) === want, { message: label });
      };
      await expectStep("Ctrl+Tab selects the next tab", 1, () => hotkey("Tab", { ctrlKey: true }));
      await expectStep("Ctrl+Shift+Tab selects the previous tab", -1, () => hotkey("Tab", { ctrlKey: true, shiftKey: true }));
      await expectStep("Ctrl+PageDown selects the next tab", 1, () => hotkey("PageDown", { ctrlKey: true }));
      await expectStep("Ctrl+PageUp selects the previous tab", -1, () => hotkey("PageUp", { ctrlKey: true }));
      record.steps.push("ctrl-tab", "ctrl-shift-tab", "ctrl-pagedown", "ctrl-pageup");
      // 2. tab strip arrow, Home and End keys on the focused tab
      await editor.command("text-editor.tab.select", { tabId: tabIds[1] });
      const keyOnActiveTab = async key => {
        const id = await activeId();
        await editor.batch(`strip-${key}`, [{ action: "key", selector: `.oas-tab[data-tab-id=${JSON.stringify(String(id))}]`, key, code: key }]);
      };
      await expectStep("ArrowRight on the tab strip selects the next tab", 1, () => keyOnActiveTab("ArrowRight"));
      await expectStep("ArrowLeft on the tab strip selects the previous tab", -1, () => keyOnActiveTab("ArrowLeft"));
      await keyOnActiveTab("Home");
      await until(async () => (await activeId()) === (await orderIds())[0], { message: "Home selects the first tab" });
      await keyOnActiveTab("End");
      await until(async () => { const ids = await orderIds(); return (await activeId()) === ids[ids.length - 1]; }, { message: "End selects the last tab" });
      record.steps.push("strip-arrows", "strip-home-end");
      // 3. Ctrl+T opens an untitled tab, Ctrl+W closes the clean active one; the exact inventory returns
      const inventory = await orderIds();
      await editor.command("text-editor.tab.select", { tabId: tabIds[0] });
      await hotkey("t", { ctrlKey: true });
      await until(async () => (await orderIds()).length === inventory.length + 1, { message: "Ctrl+T opened one tab" });
      const fresh = (await orderIds()).find(id => !inventory.includes(id));
      created.add(fresh);
      assert.equal((await snapshot()).tabs.find(tab => tab.id === fresh)?.path, null, "the Ctrl+T tab is untitled");
      assert.equal(await activeId(), fresh, "the new tab is active");
      await hotkey("w", { ctrlKey: true });
      await until(async () => JSON.stringify(await orderIds()) === JSON.stringify(inventory), { message: "Ctrl+W closed the clean untitled tab" });
      created.delete(fresh);
      record.steps.push("ctrl-t", "ctrl-w");
      // overlay helpers for the rendered menus
      const overlayHost = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
      const overlayTarget = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, overlayHost[key]]));
      const overlayState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(overlayTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.overlay.state", input: {} })]), overlayTarget, "app.state.read").data.value;
      assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup");
      const overlayEval = async (name, body) => {
        const file = path.join(scratch, `bind-${name}.js`);
        await writeFile(file, body);
        const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
        return result?.results ? result.results[0]?.value : result;
      };
      const closeHandle = async handle => {
        const current = await overlayState().catch(() => null);
        if (current?.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" }).catch(() => {});
      };
      const openMenu = async (opener, label) => {
        await opener();
        let last = null;
        const st = await until(async () => { const current = await overlayState(); last = current; return ["context_menu", "app_shell_menu"].includes(current.activeComponent) && current.target?.requestId ? current : null; }, { timeout: 8000, message: `${label}: a menu opens on the overlay (last overlay state ${JSON.stringify({ activeComponent: last?.activeComponent, hasTarget: Boolean(last?.target), menuType: last?.menu?.type })})` }).catch(error => { throw Object.assign(error, { message: `${error.message} last=${JSON.stringify({ activeComponent: last?.activeComponent, hasTarget: Boolean(last?.target), menuType: last?.menu?.type })}` }); });
        record.menus[label] = st.menu?.type ?? null;
        return { requestId: st.target.requestId, generation: st.target.generation };
      };
      const clickRow = async (handle, text, { exact = true } = {}) => overlayEval(`row-${text}`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
        const all = [...new Set([...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')])].filter(node => node.isConnected && !node.disabled);
        const label = node => (node.textContent || '').trim();
        const nodes = all.filter(node => ${exact ? `(label(node) === ${JSON.stringify(text)} || (label(node).startsWith(${JSON.stringify(text)}) && /^(Ctrl|Alt|Shift|Meta)\\+/u.test(label(node).slice(${JSON.stringify(text)}.length))))` : `label(node).includes(${JSON.stringify(text)})`});
        if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length + ':' + all.map(label).join('|').slice(0, 200));
        nodes[0].click(); return { clicked: true, text: label(nodes[0]).slice(0, 40) };`);
      const appMenu = () => editor.diagnostic("menu-button", `const button = document.querySelector('.oas-menu-button'); if (!button || button.disabled) throw new Error('MENU_BUTTON_UNAVAILABLE'); button.click(); return { clicked: true };`);
      // The state of one rendered row without clicking it: present, and whether the overlay renders it disabled.
      const rowState = async (opener, label, text) => {
        const handle = await openMenu(opener, label);
        try {
          return await overlayEval(`state-${text}`, `const nodes = [...new Set([...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')])].filter(node => { const label = (node.textContent || '').trim(); return node.isConnected && (label === ${JSON.stringify(text)} || (label.startsWith(${JSON.stringify(text)}) && /^(Ctrl|Alt|Shift|Meta)\\+/u.test(label.slice(${JSON.stringify(text)}.length)))); });
            return { count: nodes.length, disabled: nodes.length ? nodes.every(node => Boolean(node.disabled) || node.getAttribute('aria-disabled') === 'true') : null };`);
        } finally { await closeHandle(handle); await until(async () => (await overlayState()).activeComponent === null, { message: `${label} ${text}: popup closed` }); }
      };
      const viaMenu = async (opener, label, text, effect, options) => {
        const handle = await openMenu(opener, label);
        try { await clickRow(handle, text, options); } finally { await closeHandle(handle); }
        await until(effect, { timeout: 8000, message: `${label} ${text}: the rendered row had its effect` });
        await until(async () => (await overlayState()).activeComponent === null, { message: `${label} ${text}: no popup is left open` });
      };
      // Shared tab search must not call the editor's document Find override.
      await editor.command("text-editor.tab.select", { tabId: tabIds[0] });
      await editor.command("text-editor.search.set-open", { open: false });
      await viaMenu(() => hotkey("F", { ctrlKey: true, shiftKey: true }), "tab-search-key", names[1], async () => (await activeId()) === tabIds[1]);
      assert.equal((await state()).search.open, false, "tab search never opens document Find");
      await viaMenu(() => editor.diagnostic("tab-search-button", `const button = document.querySelector('.oas-search-tab-button'); if (!button) throw new Error('TAB_SEARCH_BUTTON_MISSING'); button.click(); return { clicked: true };`), "tab-search-button", names[0], async () => (await activeId()) === tabIds[0]);
      assert.equal((await state()).search.open, false);
      record.steps.push("tab-search-hotkey", "tab-search-button");
      // Experiment (evidence only): does opening and dismissing the application menu without choosing a row disturb the editor's undo
      // history? E1 dismisses through the exact transient handle, E2 through a real Escape key press on the overlay.
      {
        const scratchTab = (await editor.command("text-editor.document.new")).data.tabId; created.add(scratchTab);
        const results = {};
        for (const how of ["handle", "escape"]) {
          const base = await buffer();
          await editor.command("text-editor.append-plain-text", { text: `-${how}` });
          await editor.diagnostic("history-marker-before", `const owner = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsTextEditorApp'); owner._qualificationHistoryView = owner.cmEditor; owner._qualificationHistoryState = owner.cmEditor.state; return { marked: true };`);
          const h = await openMenu(appMenu, `dismiss-${how}`);
          if (how === "handle") await closeHandle(h);
          else await overlayEval("escape-key", `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); return { sent: true };`);
          await until(async () => (await overlayState()).activeComponent === null, { timeout: 6000, message: `the menu dismissed by ${how}` }).catch(() => closeHandle(h));
          const engineAfter = await editor.diagnostic("history-marker-after", `const owner = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsTextEditorApp'); return { sameView: owner._qualificationHistoryView === owner.cmEditor, sameState: owner._qualificationHistoryState === owner.cmEditor?.state, theme: document.documentElement.getAttribute('data-bs-theme') };`);
          let outcome;
          try { await editor.command("text-editor.edit.undo"); outcome = (await buffer()) === base ? "undo restored the text" : "undo ran but the text is unchanged"; }
          catch (error) { outcome = `undo failed: ${error.code ?? ""} ${String(error.message).slice(0, 80)}`; }
          results[how] = outcome;
          assert.equal(outcome, "undo restored the text", `undo after ${how} dismissal ${JSON.stringify(engineAfter)}`);
          await editor.command("text-editor.edit.redo");
          assert.equal(await buffer(), `${base}-${how}`, `redo after ${how} dismissal`);
          await editor.command("text-editor.edit.undo");
        }
        record.observations.menuDismissThenUndo = results;
        await editor.command("text-editor.tab.close", { tabId: scratchTab, discardChanges: true }); created.delete(scratchTab);
        await editor.command("text-editor.tab.select", { tabId: tabIds[1] });
      }
      // 5. application menu rows that open no picker: New Tab, Close Tab, Undo, Redo, Find, Replace, Save
      const beforeCount = (await orderIds()).length;
      await viaMenu(appMenu, "app-menu", "New Tab", async () => (await orderIds()).length === beforeCount + 1);
      const menuTab = (await orderIds()).find(id => !inventory.includes(id)); created.add(menuTab);
      // DEFECT being evidenced: Close Tab, Save and Save As rows carry `disabled` as a FUNCTION, which the shared menu mapper coerces
      // with Boolean(), so the rows always render disabled. Recorded as an observation; the equivalent hotkeys are used to continue.
      record.observations.menuRowsDisabled = {};
      for (const text of ["Close Tab", "Save", "Save As"]) record.observations.menuRowsDisabled[text] = await rowState(appMenu, "app-menu", text);
      assert.equal(record.observations.menuRowsDisabled["Close Tab"].disabled, false, "clean tab menu is actionable");
      await hotkey("w", { ctrlKey: true });
      await until(async () => JSON.stringify(await orderIds()) === JSON.stringify(inventory), { message: "Ctrl+W closed the menu-created tab" });
      created.delete(menuTab);
      await editor.command("text-editor.tab.select", { tabId: tabIds[1] });
      const origText = await buffer();
      await editor.command("text-editor.append-plain-text", { text: "MENU-EDIT" });
      assert.ok((await buffer()).endsWith("MENU-EDIT"));
      await viaMenu(appMenu, "app-menu", "Undo", async () => (await buffer()) === origText);
      const redoRow = await rowState(appMenu, "app-menu", "Redo");
      record.observations.redoRow = redoRow;
      let menuRedo = "effect";
      try {
        await viaMenu(appMenu, "app-menu", "Redo", async () => (await buffer()).endsWith("MENU-EDIT"));
      } catch (error) {
        menuRedo = "no effect within 8 s";
        // is the engine's redo available at all? the toolbar button runs the same command through the shared executor
        await editor.batch("redo-toolbar-after-menu", [{ action: "click", selector: CONTROLS.redo }]);
        const toolbar = await Promise.race([until(async () => (await buffer()).endsWith("MENU-EDIT"), { timeout: 6000, message: "toolbar redo" }).then(() => "effect", () => "no effect"), new Promise(resolve => setTimeout(() => resolve("timeout"), 7000))]);
        record.observations.redoToolbarAfterMenuRedoFailed = toolbar;
        const tabNow = (await snapshot()).tabs.find(tab => tab.id === tabIds[1]);
        record.observations.redoState = { dirty: tabNow?.dirty, bufferEnd: (await buffer()).slice(-24) };
        // is redo available to the semantic command at all after the menu Undo? (evidence for the report, not asserted)
        try {
          const viaCommand = await editor.command("text-editor.edit.redo");
          record.observations.redoViaCommandAfterMenuUndo = { passed: viaCommand.verification.passed, evidence: viaCommand.verification.evidence };
        } catch (error) {
          record.observations.redoViaCommandAfterMenuUndo = { error: String(error.message).slice(0, 240), code: error.code ?? null };
        }
        record.observations.redoAfterCommand = { bufferEnd: (await buffer()).slice(-24) };
        if (!(await buffer()).endsWith("MENU-EDIT")) await editor.command("text-editor.append-plain-text", { text: "MENU-EDIT" });   // continue: the file save below needs the edit
      }
      record.observations.menuRedo = menuRedo;
      assert.equal(menuRedo, "effect", "rendered Redo must restore the actual buffer");
      // control experiment on another tab: the same edit, undo and redo through the semantic commands only (no menu)
      try {
        await editor.command("text-editor.tab.select", { tabId: tabIds[2] });
        const base2 = await buffer();
        await editor.command("text-editor.append-plain-text", { text: "CTRL-EDIT" });
        await editor.command("text-editor.edit.undo");
        const undone = (await buffer()) === base2;
        await editor.command("text-editor.edit.redo");
        record.observations.controlUndoRedo = { undone, redone: (await buffer()).endsWith("CTRL-EDIT") };
        await editor.command("text-editor.edit.undo").catch(() => {});
        await editor.command("text-editor.tab.select", { tabId: tabIds[1] });
      } catch (error) {
        record.observations.controlUndoRedo = { error: String(error.message).slice(0, 200) };
      }
      await viaMenu(appMenu, "app-menu", "Find", async () => (await state()).search.open === true);
      await editor.command("text-editor.search.set-open", { open: false });
      await viaMenu(appMenu, "app-menu", "Replace", async () => (await state()).search.open === true);
      await editor.command("text-editor.search.set-open", { open: false });
      await editor.command("document.save", { filePath: files[1] });   // restore a clean tab; the menu Save row is disabled (above)
      assert.equal((await fileText(files[1])), `${origText}MENU-EDIT`);
      record.steps.push("menu-new-tab", "menu-undo", "menu-redo", "menu-find", "menu-replace");
      // 6. Ctrl+S on a second clean-then-dirty path-bound tab
      await editor.command("text-editor.tab.select", { tabId: tabIds[0] });
      const textA = await buffer();
      await editor.command("text-editor.append-plain-text", { text: "-KEY" });
      await hotkey("s", { ctrlKey: true });
      await until(async () => (await fileText(files[0])) === `${textA}-KEY` && (await snapshot()).tabs.find(tab => tab.id === tabIds[0])?.dirty === false, { message: "Ctrl+S saved the path-bound tab" });
      record.steps.push("ctrl-s");
      // 7. tab context menu: New Tab and Close Tab rows on a tab; observations for Duplicate Tab and Pin Tab
      // a real right-click lands on the tab button itself (the chrome handler ignores [role=tab] targets), so the event goes there
      const rowOf = id => `.oas-tab[data-tab-id=${JSON.stringify(String(id))}]`;
      const contextOpen = id => () => editor.diagnostic("ctx-open", `const row = document.querySelector(${JSON.stringify(rowOf(id))}); if (!row) throw new Error('TAB_ROW_MISSING'); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); return { opened: true };`);
      const countNow = (await orderIds()).length;
      await viaMenu(contextOpen(tabIds[2]), "tab-context", "New Tab", async () => (await orderIds()).length === countNow + 1);
      const ctxTab = (await orderIds()).find(id => !inventory.includes(id)); created.add(ctxTab);
      record.menus.tabContextRows = { closeTab: await rowState(contextOpen(ctxTab), "tab-context", "Close Tab") };
      await viaMenu(contextOpen(ctxTab), "tab-context", "Close Tab", async () => JSON.stringify(await orderIds()) === JSON.stringify(inventory));
      created.delete(ctxTab);
      // observation only: Duplicate Tab (B1) must show whether anything happens
      const dupBefore = await orderIds();
      const sourceBefore = (await snapshot()).tabs.find(tab => tab.id === tabIds[2]);
      await editor.command("text-editor.tab.select", { tabId: tabIds[2] });
      const sourceText = await buffer();
      await viaMenu(contextOpen(tabIds[2]), "tab-context", "Duplicate Tab", async () => (await orderIds()).length === dupBefore.length + 1);
      const dupAfter = await orderIds();
      record.observations.duplicateTab = { tabsBefore: dupBefore.length, tabsAfter: dupAfter.length, effect: dupAfter.length === dupBefore.length ? "none" : "added", added: dupAfter.filter(id => !dupBefore.includes(id)).length };
      assert.equal(record.observations.duplicateTab.added, 1);
      const copyId = await activeId();
      const copy = (await snapshot()).tabs.find(tab => tab.id === copyId);
      assert.equal(copy.path, null); assert.equal(copy.dirty, sourceText.length > 0); assert.equal(await buffer(), sourceText);
      assert.deepEqual((await snapshot()).tabs.find(tab => tab.id === tabIds[2]), sourceBefore, "source identity and unsaved state unchanged");
      for (const id of dupAfter.filter(id => !dupBefore.includes(id))) { created.add(id); await editor.command("text-editor.tab.close", { tabId: id, discardChanges: true }); created.delete(id); }
      // Close Other Tabs and Close Tabs to Right on clean tabs only; the harness recovers the editor's tab storage at the end
      // Prior history experiments may leave a path-bound owned fixture dirty.
      // Save ONLY those synthetic paths, never restored/user tabs.
      for (const tab of (await snapshot()).tabs.filter(tab => tab.dirty && files.includes(tab.path))) {
        await editor.command("text-editor.tab.select", { tabId: tab.id });
        await editor.command("document.save", { filePath: tab.path });
      }
      const cleanAll = (await snapshot()).tabs.every(tab => tab.dirty === false);
      assert.equal(cleanAll, true, `every tab is clean before bulk close: ${JSON.stringify((await snapshot()).tabs.filter(tab => tab.dirty).map(tab => ({ id: tab.id, title: tab.title, owned: files.includes(tab.path) })))}`);
      await editor.sharedTabCommand("app.tab.pin.set", { tabId: tabIds[2], pinned: true });
      const pinState = () => editor.diagnostic("pin-state", `const owner = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsTextEditorApp'); return owner.tabs.find(tab => tab.id === ${JSON.stringify(tabIds[2])})?.pinned === true && owner.documentTabs.find(tab => tab.id === ${JSON.stringify(tabIds[2])})?.pinned === true;`);
      assert.equal(await pinState(), true, "pin exists in chrome and canonical document metadata");
      await editor.command("text-editor.tab.select", { tabId: tabIds[2] });
      await editor.command("text-editor.append-plain-text", { text: " PIN-REFRESH" });
      await editor.command("document.save", { filePath: files[2] });
      assert.equal(await pinState(), true, "derived metadata refresh retains pin");
      await viaMenu(contextOpen(tabIds[0]), "tab-context", "Close Tabs to Right", async () => { const ids = await orderIds(); return ids.indexOf(tabIds[0]) === ids.length - 1; });
      assert.ok((await orderIds()).includes(tabIds[2]), "bulk close preserves pinned document");
      for (const id of tabIds.slice(1)) created.delete(id);
      for (const id of [...created]) if (!(await orderIds()).includes(id)) created.delete(id);
      record.steps.push("ctx-new-tab", "ctx-close-tab", "ctx-close-right");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
      outcomes.push({ id: "bindings.b4", ...record });
    };
    if (mode === "bindings") await bindingsPhase();
    if (mode === "controls") await controlsPhase();
    if (mode === "word-wrap") await wrapPhase();
    if (mode === "managed-save-as") {
      // Ordinary first-party managed UI only. No native fallback, secret entry,
      // resolver invocation or trusted-gesture approval is automated here.
      const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
      const target = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, host[key]]));
      exactTargets.push({ label: "managed-overlay", ...target });
      const source = { appId: EDITOR_ID, windowInstanceId: editor.instance };
      const rootSource = `const all = app.layoutEngine?.componentManager?.componentInstances;
        const roots = (all instanceof Map ? [...all.values()] : Object.values(all || {})).filter(c => c?.constructor?.name === 'OsSystemOverlay');
        if (roots.length !== 1) throw new Error('AMBIGUOUS_OVERLAY_ROOT'); const root = roots[0];`;
      const overlayEval = async (label, body, handle = null) => {
        const file = path.join(scratch, `managed-${label}.js`);
        const guard = handle ? `(${assertOwnedManagedTransient.toString()})(root.activeTransient, ${JSON.stringify(source)}, ${JSON.stringify(handle)});` : "";
        await writeFile(file, `${rootSource}
          if (root.uiController?.instanceId !== ${JSON.stringify(target.controllerInstanceId)} || root.uiController?.generation !== ${target.generation}) throw new Error('STALE_TARGET');
          ${guard}
          const value = (() => { ${body} })();
          return { generation: root.uiController.generation, value };`);
        const response = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
        assert.equal(response.generation, target.generation, "STALE_TARGET: managed overlay controller changed");
        // `ui eval` deliberately prints the step value, not the raw batch envelope.
        return response.value;
      };
      assert.equal(await overlayEval("idle", "return root.activeTransient == null && root.activeOverlay == null;"), true, "Refuse an existing user popup");
      // Cleanup is cancellation, never acceptance; adopt only this window's
      // ordinary managed request, including a Replace pending after test failure.
      cleanupManagedTransient = async () => {
        const held = await editor.diagnostic("managed-cleanup-handles", OWNED_HANDLES_SOURCE);
        assert.ok(Array.isArray(held), "owned transient handles must be readable");
        for (const handle of held) await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: handle.requestId, generation: handle.generation, reason: "audit-cancel" });
        const handle = await overlayEval("cleanup-inspect", `if (!root.activeTransient) return null;
          return (${assertOwnedManagedTransient.toString()})(root.activeTransient, ${JSON.stringify(source)});`);
        if (handle) await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: handle.requestId, generation: handle.generation, reason: "audit-cancel" });
        await until(async () => await overlayEval("cleanup-idle", "return root.activeTransient == null;"), { message: "owned managed request to close" });
      };
      const capture = async component => {
        const request = await until(async () => overlayEval(`capture-${component}`, `const request = root.activeTransient;
          if (!request || request.component !== ${JSON.stringify(component)}) return null;
          return { requestId: request.requestId, generation: request.generation, component: request.component, source: request.source,
            props: { type: request.props?.type, sensitive: request.props?.sensitive, password: request.props?.password } };`), { timeout: 8000, message: `owned managed ${component}; native fallback requires a human` });
        outcomes.push({ id: "managed.capture", request });
        const handle = assertOwnedManagedTransient(request, source);
        outcomes.push({ id: "managed.transient", ...handle });
        return handle;
      };
      const click = (label, selector, handle) => overlayEval(label, `const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.isConnected && n.getClientRects().length);
        if (nodes.length !== 1 || nodes[0].disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
        nodes[0].click(); return { dispatched: true };`, handle);
      const waitIdle = () => until(async () => await overlayEval("settled", "return root.activeTransient == null && root.activeOverlay == null;"), { message: "managed overlay to settle" });
      const token = crypto.randomUUID().slice(0, 8);
      const destination = `${folder}/replace-target.txt`;
      const original = `ORIGINAL-${token}\n`;
      await rpc("FileManagerRpc.writeFile", { filePath: destination, content: original });
      const tabId = (await editor.command("text-editor.document.new")).data.tabId; created.add(tabId);
      await editor.command("text-editor.append-plain-text", { text: `EDITED-${token}` });
      const edited = await buffer();
      const tab = async () => (await state()).tabs.find(item => item.id === tabId);
      const openPicker = async () => {
        await editor.batch("managed-save-as-open", [{ action: "click", selector: 'button[title^="Save As"]' }]);
        const handle = await capture("resource_picker");
        const owned = await editor.diagnostic("managed-picker-handles", OWNED_HANDLES_SOURCE);
        assert.ok(owned?.some(item => item.requestId === handle.requestId && item.generation === handle.generation), "picker handle belongs to this editor, not just its app ID");
        await until(async () => overlayEval("picker-mounted", `return root.activeTransient.props.kind === 'file' && root.activeTransient.props.mode === 'save-file' &&
          document.querySelectorAll('.ofm-dialog-root .ofm-dialog-input').length === 1;`, handle), { message: "owned Save file picker to mount" });
        return handle;
      };
      // Actual rendered Cancel: no write and no document rebinding.
      const cancelledPicker = await openPicker();
      await click("picker-cancel", ".ofm-dialog-root .ofm-dialog-btn-secondary", cancelledPicker);
      await waitIdle();
      assert.equal(await fileText(destination), original);
      assert.equal((await tab()).path ?? null, null);
      assert.equal(await buffer(), edited);
      const chooseExisting = async () => {
        const handle = await openPicker();
        // Navigate by the uniquely-owned folder row, not arbitrary server state.
        await overlayEval("enter-owned-folder", `const rows = [...document.querySelectorAll('.ofm-dialog-root .ofm-browser-item')].filter(row => row.querySelector('.ofm-item-name')?.textContent === ${JSON.stringify(path.basename(folder))});
          if (rows.length !== 1 || !rows[0].querySelector('[data-folder=true]')) throw new Error('OWNED_FOLDER_NOT_FOUND');
          rows[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return { dispatched: true };`, handle);
        await until(async () => overlayEval("folder-ready", `return [...document.querySelectorAll('.ofm-dialog-root .ofm-dialog-crumb')].at(-1)?.textContent === ${JSON.stringify(path.basename(folder))};`, handle), { message: "owned folder breadcrumb" });
        await overlayEval("choose-target", `const input = document.querySelector('.ofm-dialog-root .ofm-dialog-input');
          if (!input || input.readOnly || input.disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
          input.value = 'replace-target.txt'; input.dispatchEvent(new Event('input', { bubbles: true })); return { typed: true };`, handle);
        await click("picker-save", ".ofm-dialog-root .ofm-dialog-btn-primary", handle);
        const dialog = await capture("dialog");
        await until(async () => overlayEval("replace-mounted", `const p = root.activeTransient.props;
          return p.type === 'choice' && p.isDestructive === true && Array.isArray(p.actions) && p.actions.length === 2 &&
            p.actions.some(a => a.id === 'cancel' && a.value === 'cancel') && p.actions.some(a => a.id === 'replace' && a.value === 'replace') &&
            document.querySelectorAll('.oud [data-action="replace"]').length === 1;`, dialog), { message: "owned ordinary Replace confirmation" });
        return dialog;
      };
      const cancelledReplace = await chooseExisting();
      await click("replace-cancel", '.oud [data-action="cancel"]', cancelledReplace);
      await waitIdle();
      assert.equal(await fileText(destination), original, "cancel keeps original bytes");
      assert.equal((await tab()).path ?? null, null, "cancel does not bind the document");
      assert.equal(await buffer(), edited, "cancel keeps the unsaved edit");
      const confirmedReplace = await chooseExisting();
      await click("replace-confirm", '.oud [data-action="replace"]', confirmedReplace);
      await waitIdle();
      await until(async () => { const current = await tab(); return current?.path === destination && current.dirty === false; }, { message: "same tab bound cleanly after Replace" });
      assert.equal((await state()).activeTabId, tabId);
      assert.equal(await fileText(destination), edited, "independent file readback equals the edited buffer");
      assert.equal(await buffer(), edited);
      await editor.command("text-editor.tab.close", { tabId }); created.delete(tabId);
      outcomes.push({ id: "managed-save-as-replace", pickerCancel: true, overwriteCancel: true, replacedBytesVerified: true, sameTabBoundClean: true, protectedDialogsAutomated: false });
    } else if (mode === "human-save-as") {
      // HUMAN-ASSISTED (never run unattended): the supported REPLACING Save As through the real picker and the real Replace
      // confirmation. This script never presses either: a person does, and the script only observes, bounded by a timeout. The fixture
      // is synthetic and owned; the user's own files and the editor's saved tabs are untouched (the harness restores them).
      const token = crypto.randomUUID().slice(0, 8);
      const destination = `${folder}/replace-target.txt`;
      const originalBytes = `ORIGINAL-${token}\n`;
      await rpc("FileManagerRpc.writeFile", { filePath: destination, content: originalBytes });
      const untitled = (await editor.command("text-editor.document.new")).data.tabId; created.add(untitled);
      await editor.command("text-editor.append-plain-text", { text: `EDITED-${token}` });
      const editedText = await buffer();
      assert.ok(editedText.includes(`EDITED-${token}`));
      const tabOf = async () => (await state()).tabs.find(item => item.id === untitled);
      assert.equal((await tabOf()).path, null, "an untitled tab: Save As is the only way to give it a path");
      // the exact transient handles of THIS window (ids and generations only), read from the owned component
      humanRun.ownedHandles = () => editor.diagnostic("owned-handles", OWNED_HANDLES_SOURCE);
      assert.deepEqual(await humanRun.ownedHandles(), [], "the owned window (exactly one Text Editor component) starts with no open transient surface");
      humanRun.opened = true;
      await editor.batch("human-save-as-open", [{ action: "click", selector: 'button[title^="Save As"]' }]);
      await until(async () => ((await humanRun.ownedHandles()) || []).length === 1, { timeout: 8000, message: "exactly one owned picker handle (ownership must be established before a person is asked)" });
      humanRun.picker = (await humanRun.ownedHandles())[0];
      // the fixed marker is created exclusively and only removed while it still holds this run's token
      const readyFile = "/var/tmp/appmage-text-editor-human-save-as-ready";
      const readyContent = `${destination} ${token}\n`;
      await writeFile(readyFile, readyContent, { mode: 0o644, flag: "wx" }).catch(error => {
        throw Object.assign(new Error(`the ready marker already exists (${error.code}); another human-assisted run or leftover owns it, nothing was touched`), { code: "READY_MARKER_FOREIGN" });
      });
      humanRun.readyFile = readyFile; humanRun.readyContent = readyContent;
      process.stdout.write(`HUMAN_ACTION_REQUIRED: in the Text Editor "Save file" picker choose ${destination} and confirm, then press "Replace" in the Replace file dialog. Waiting up to 300 s.\n`);
      let observed = null;
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        const bytes = await fileText(destination);
        const current = await tabOf();
        if (bytes !== originalBytes && current?.path === destination) { observed = { bytes, tab: current }; break; }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      assert.ok(observed, "the person did not complete the replacing Save As within 300 s");
      assert.equal(observed.bytes, editedText, "the destination now holds exactly the editor's text");
      assert.equal(observed.tab.dirty, false, "the tab is bound to the destination and clean");
      assert.equal(observed.tab.path, destination);
      outcomes.push({ id: "human-save-as.replace", picker: "human", replaceConfirmation: "human", destinationReplaced: true, tabBound: true, clean: true });
      void preexisting;
    } else if (mode === "word-wrap" || mode === "controls" || mode === "bindings") {
      void preexisting;
    } else if (mode === "picker-audit") {
      // Record-only: are the Open and Save As pickers reachable first-party web surfaces? Nothing is chosen, replaced or written; each
      // picker is cancelled through the modal lane's own dismissal (the same as Escape), never confirmed.
      const summary = list => (Array.isArray(list) ? list : (list?.surfaces || [])).map(item => ({ appId: item.appId, surface: item.surface ?? item.name, instance: String(item.controllerInstanceId || "").slice(0, 8) }));
      const record = {};
      const probe = async (label, selector) => {
        const before = summary(await surfaces());
        await editor.batch(`${label}-open`, [{ action: "click", selector }]);
        let after = [];
        await until(async () => { after = summary(await surfaces()); return after.length !== before.length || JSON.stringify(after) !== JSON.stringify(before); }, { timeout: 6000, message: `${label}: a new surface or a surface change` }).catch(() => {});
        const added = after.filter(item => !before.some(known => known.instance === item.instance && known.surface === item.surface));
        record[label] = { surfacesBefore: before.length, surfacesAfter: after.length, added };
        // read its structure through the controller when one was added: labels only, no file names are chosen
        const candidate = (Array.isArray(await surfaces()) ? await surfaces() : (await surfaces()).surfaces || []).find(item => added.some(entry => entry.instance === String(item.controllerInstanceId || "").slice(0, 8)));
        if (candidate) {
          const file = path.join(scratch, `${label}-picker.js`);
          await writeFile(file, `return { title: document.title, buttons: [...document.querySelectorAll('button')].map(b => (b.textContent || b.title || '').trim()).filter(Boolean).slice(0, 24), inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.placeholder || i.name || '')).slice(0, 8), rows: document.querySelectorAll('[role=row],[role=option],li').length };`);
          record[label].structure = await cli(["ui", "eval", file, "--surface", candidate.controllerInstanceId]).catch(error => ({ error: String(error.message).slice(0, 200) }));
        }
        // exact ownership rehearsal for the human-assisted mode (TASK-482 review): the owned component's own transient handles, ids and
        // generations only, then a cancel of exactly that handle; never a lane or component dismissal
        await new Promise(resolve => setTimeout(resolve, 1500));
        const handlesOf = () => editor.diagnostic("owned-handles", OWNED_HANDLES_SOURCE);
        const handles = (await handlesOf()) || [];
        record[label].ownedHandles = handles.length;
        record[label].handleShape = handles.map(handle => ({ requestId: typeof handle.requestId === "string" && handle.requestId.length > 0, generation: Number.isInteger(handle.generation) }));
        record[label].closed = [];
        for (const handle of handles) record[label].closed.push(await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: handle.requestId, generation: handle.generation, reason: "audit-cancel" }).catch(error => ({ error: String(error.message).slice(0, 120) })));
        await until(async () => ((await handlesOf()) || []).length === 0, { timeout: 5000, message: `${label}: the owned handle to be released` }).catch(() => { record[label].handleStillHeld = true; });
        await until(async () => summary(await surfaces()).length <= before.length, { timeout: 6000, message: `${label}: the picker to close` }).catch(() => { record[label].stillOpen = true; });
      };
      await probe("open-picker", 'button[title^="Open File"]');
      await probe("save-as-picker", 'button[title^="Save As"]');
      outcomes.push({ id: "audit.pickers", ...record });
      void preexisting;
    } else if (mode === "html-audit") {
      // Record-only audit of what the rich editor does to an .html file (not a gate): synthetic fixture, owned folder.
      const htmlFile = `${folder}/page.html`;
      const original = ["<!doctype html>", "<html>", "<head>", "<title>Page title</title>", "<style>.x { color: red; }</style>", "<script>window.flag = 1;</script>", "</head>", "<body>",
        "<div class=\"x\" id=\"main\" style=\"margin:0\">", "<h1>Heading</h1>", "<p>para with <a href=\"https://example.test/\" title=\"T\">a link</a></p>",
        "<img src=\"https://example.test/p.png\" alt=\"pic\">", "<table><tr><td>cell</td></tr></table>", "</div>", "</body>", "</html>", ""].join("\n");
      await rpc("FileManagerRpc.writeFile", { filePath: htmlFile, content: original });
      const tab = (await editor.command("text-editor.document.open", { path: htmlFile })).data.tabId; created.add(tab);
      const snapshot = await state();
      const openedMode = snapshot.tabs.find(item => item.id === snapshot.activeTabId).mode;
      const mountedHtml = String(await editor.diagnostic("prose-html", `return document.querySelector('.ProseMirror')?.innerHTML ?? null;`));
      await editor.command("text-editor.append-plain-text", { text: " edited" });
      await editor.command("document.save", { filePath: htmlFile });
      const saved = await fileText(htmlFile);
      const has = (text, needle) => text.includes(needle);
      outcomes.push({ id: "audit.html-rich", openedMode, original, mountedHtml: mountedHtml.slice(0, 1200), saved,
        lost: Object.fromEntries(["<title>", "<style>", "<script>", "class=\"x\"", "id=\"main\"", "style=\"margin:0\"", "<img", "<table", "<!doctype", "<head>"].map(needle => [needle, has(original, needle) && !has(saved, needle)])) });
      void preexisting;
    } else if (mode === "rich-guard") {
      // TASK-475: Markdown the rich editor cannot represent is never mounted there. Gated: every observation is an assertion.
      const SECRET = `cell-${Math.random().toString(16).slice(2, 8)}`;
      const guardedFile = `${folder}/guarded.md`, plainFile = `${folder}/linked.md`;
      const guarded = ["# Guarded", "", "see [the docs](https://example.test/docs \"Docs title\") here", "", "![alt text](https://example.test/pic.png \"Pic title\")", "",
        "| a | b |", "| --- | --- |", `| 1 | ${SECRET} |`, "", "- [ ] task", "", "tail paragraph", ""].join("\n");
      const linked = "# Linked\n\nsee [the docs](https://example.test/docs \"Docs title\") and <https://auto.example.test/x> end\n";
      await rpc("FileManagerRpc.writeFile", { filePath: guardedFile, content: guarded });
      await rpc("FileManagerRpc.writeFile", { filePath: plainFile, content: linked });
      const visibleEditors = () => editor.diagnostic("editors", `return { rich: [...document.querySelectorAll('.ProseMirror')].filter(e => e.offsetParent !== null).length, code: [...document.querySelectorAll('.cm-content')].filter(e => e.offsetParent !== null).length, notice: (() => { const n = document.querySelector('.ote-rich-notice'); return n && !n.hidden && n.offsetParent !== null ? n.textContent : null; })() };`);
      const activeMode = async () => { const snapshot = await state(); return snapshot.tabs.find(tab => tab.id === snapshot.activeTabId).mode; };
      // ---- a document with an image, a table and a task list ----
      let tab = (await editor.command("text-editor.document.open", { path: guardedFile })).data.tabId; created.add(tab);
      assert.equal(await activeMode(), "code", "the tab opened as source code, not rich");
      const shown = await visibleEditors();
      assert.deepEqual([shown.rich, shown.code], [0, 1], "only the source editor is visible");
      assert.ok(/table/u.test(shown.notice || "") && /image/u.test(shown.notice || "") && /source-code mode/u.test(shown.notice || ""), `a visible notice names the kinds (${JSON.stringify(shown.notice)})`);
      assert.ok(!(shown.notice || "").includes(SECRET), "the notice carries no document text");
      assert.equal((await buffer()).startsWith("# Guarded"), true, "the source buffer holds the original text");
      await rejects(editor.command("text-editor.mode.set", { mode: "wysiwyg" }), /RICH_WOULD_LOSE_CONTENT/u, "an explicit switch to rich mode");
      assert.equal(await activeMode(), "code");
      assert.equal(await fileText(guardedFile), guarded, "nothing was written by the refusals");
      // a code-mode edit and save keeps every byte, the image and the table included
      await editor.command("text-editor.append-plain-text", { text: "edited-in-code" });
      await editor.command("document.save", { filePath: guardedFile });
      assert.equal(await fileText(guardedFile), `${guarded}edited-in-code`, "the source save is the original bytes plus the edit");
      await editor.command("text-editor.tab.close", { tabId: tab }); created.delete(tab);
      tab = (await editor.command("text-editor.document.open", { path: guardedFile })).data.tabId; created.add(tab);
      assert.equal(await activeMode(), "code", "a reopen is guarded the same way");
      assert.equal(await fileText(guardedFile), `${guarded}edited-in-code`);
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }).catch(() => {}); created.delete(tab);
      outcomes.push({ id: "rich-guard.blocked-document", openedAs: "code", refusal: "RICH_WOULD_LOSE_CONTENT", bytesPreserved: true, reopenedAs: "code" });
      // ---- an ordinary rich document with a link: unchanged behavior and the link survives a save ----
      tab = (await editor.command("text-editor.document.open", { path: plainFile })).data.tabId; created.add(tab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      assert.equal(await activeMode(), "wysiwyg");
      const rich = await visibleEditors();
      assert.deepEqual([rich.rich, rich.code, rich.notice], [1, 0, null], "the rich editor is shown with no notice");
      const html = String(await editor.diagnostic("prose-html", `return document.querySelector('.ProseMirror')?.innerHTML ?? null;`));
      assert.match(html, /<a\b[^>]*href="https:\/\/example\.test\/docs"[^>]*title="Docs title"[^>]*>the docs<\/a>|<a\b[^>]*title="Docs title"[^>]*href="https:\/\/example\.test\/docs"[^>]*>the docs<\/a>/u, "the link keeps its href, title and text");
      await editor.command("text-editor.append-plain-text", { text: " edited" });
      await editor.command("document.save", { filePath: plainFile });
      const savedLinked = await fileText(plainFile);
      assert.match(savedLinked, /\[the docs\]\(https:\/\/example\.test\/docs "Docs title"\)/u, "the link and its title are written back");
      assert.match(savedLinked, /\[https:\/\/auto\.example\.test\/x\]\(https:\/\/auto\.example\.test\/x\)/u, "the autolink is written as an equivalent link");
      assert.ok(savedLinked.endsWith("edited"));
      outcomes.push({ id: "rich-guard.link-document", mode: "wysiwyg", linkPreserved: true });
      // ---- content that becomes unrepresentable while the tab is ALREADY in code mode: refused, and the notice is shown ----
      await editor.command("text-editor.mode.set", { mode: "code" });
      assert.equal((await visibleEditors()).notice, null, "no notice while the source is representable");
      await editor.command("text-editor.append-plain-text", { text: `\n\n![x](https://example.test/p.png)\n\n| a |\n| - |\n| ${SECRET} |\n` });
      await rejects(editor.command("text-editor.mode.set", { mode: "wysiwyg" }), /RICH_WOULD_LOSE_CONTENT/u, "a switch after typing an image and a table");
      assert.equal(await activeMode(), "code");
      const lateNotice = (await visibleEditors()).notice || "";
      assert.ok(/table/u.test(lateNotice) && /image/u.test(lateNotice) && !lateNotice.includes(SECRET), `the inline notice is visible after the refusal (${JSON.stringify(lateNotice)})`);
      await editor.command("text-editor.tab.close", { tabId: tab, discardChanges: true }); created.delete(tab);
      outcomes.push({ id: "rich-guard.late-unrepresentable-content", refusal: "RICH_WOULD_LOSE_CONTENT", noticeShown: true });
      // ---- TASK-476: HTML is source-code only, a complete page and a simple anchor fragment alike ----
      const pageFile = `${folder}/page.html`, fragmentFile = `${folder}/fragment.html`;
      const page = `<!doctype html>\n<html><head><title>T</title><style>.x{color:red}</style></head><body><div class="x" id="m"><p>hi <a href="https://example.test/" title="T">a link</a></p><img src="https://example.test/p.png"><table><tr><td>${SECRET}</td></tr></table></div></body></html>\n`;
      const fragment = "<p>see <a href=\"https://example.test/\" title=\"T\">a link</a></p>\n";
      await rpc("FileManagerRpc.writeFile", { filePath: pageFile, content: page });
      await rpc("FileManagerRpc.writeFile", { filePath: fragmentFile, content: fragment });
      for (const [label, file, source] of [["page", pageFile, page], ["fragment", fragmentFile, fragment]]) {
        let htmlTab = (await editor.command("text-editor.document.open", { path: file })).data.tabId; created.add(htmlTab);
        assert.equal(await activeMode(), "code", `${label}: opened as source code`);
        const view = await visibleEditors();
        assert.deepEqual([view.rich, view.code], [0, 1], `${label}: only the source editor is visible`);
        assert.ok(/HTML files/u.test(view.notice || "") && !(view.notice || "").includes(SECRET), `${label}: visible notice (${JSON.stringify(view.notice)})`);
        await rejects(editor.command("text-editor.mode.set", { mode: "wysiwyg" }), /RICH_WOULD_LOSE_CONTENT/u, `${label}: explicit switch`);
        assert.equal(await fileText(file), source, `${label}: refusals write nothing`);
        await editor.command("text-editor.append-plain-text", { text: "<!-- edited -->" });
        await editor.command("document.save", { filePath: file });
        assert.equal(await fileText(file), `${source}<!-- edited -->`, `${label}: source save is the original bytes plus the edit`);
        await editor.command("text-editor.tab.close", { tabId: htmlTab }); created.delete(htmlTab);
        htmlTab = (await editor.command("text-editor.document.open", { path: file })).data.tabId; created.add(htmlTab);
        assert.equal(await activeMode(), "code", `${label}: reopened as source code`);
        assert.equal(await fileText(file), `${source}<!-- edited -->`);
        await editor.command("text-editor.tab.close", { tabId: htmlTab }); created.delete(htmlTab);
      }
      outcomes.push({ id: "rich-guard.html-source-only", page: "code, bytes preserved, refusal typed", fragment: "code, bytes preserved, refusal typed" });
      void preexisting;
    } else if (mode === "rich-audit") {
      // Gated: every observation below is an assertion, not a record. Fixture "plain line"; one rich tab; no production source involved.
      const auditFile = `${folder}/rich-audit.md`;
      await rpc("FileManagerRpc.writeFile", { filePath: auditFile, content: "plain line\n" });
      const baseline = "plain line";   // a rich save drops the final newline (recorded elsewhere)
      const persist = async () => { await editor.command("document.save", { filePath: auditFile }); return fileText(auditFile); };
      const proseHtml = async () => String(await editor.diagnostic("prose-html", `const root = document.querySelector(".ProseMirror"); return root ? root.innerHTML : null;`));
      // the document's top-level blocks as [tag, text] pairs, from the editor's own DOM
      const blocks = async () => JSON.parse(String(await editor.diagnostic("prose-blocks", `const root = document.querySelector(".ProseMirror"); return JSON.stringify([...root.children].map(el => [el.tagName.toLowerCase(), el.textContent.replace(/\\u00a0/g, " ")]));`)));
      const nonEmpty = list => list.filter(([tag, text]) => tag === "hr" || text.trim().length);
      let tab = (await editor.command("text-editor.document.open", { path: auditFile })).data.tabId; created.add(tab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      // ---- horizontal rule ----
      const hr = await editor.command("text-editor.format.toggle", { format: "hr" });
      assert.equal(hr.verification.evidence.jsonChanged, true, "inserting a rule changes the document");
      const withHr = await persist();
      assert.equal(withHr, "plain line\n\n* * *", "the rule persists as a thematic break after the original text");
      await editor.command("text-editor.edit.undo");
      assert.equal(await persist(), baseline, "undo restores the original file bytes");
      await editor.command("text-editor.edit.redo");
      assert.equal(await persist(), withHr, "redo restores the rule");
      await editor.command("text-editor.tab.close", { tabId: tab }); created.delete(tab);
      tab = (await editor.command("text-editor.document.open", { path: auditFile })).data.tabId; created.add(tab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      assert.deepEqual(nonEmpty(await blocks()), [["p", "plain line"], ["hr", ""]], "the reopened rich document is the paragraph and exactly one rule");
      // ---- real typing: the caret is after the rule here, so typed text starts a NEW paragraph after it ----
      const typeInto = (text, atEnd = true) => editor.diagnostic("prose-type", `
        const areas = [...document.querySelectorAll('.ProseMirror')].filter(area => area.offsetParent !== null);
        if (areas.length !== 1) return { ok: false, visible: areas.length };
        areas[0].focus();
        if (${atEnd}) { const selection = window.getSelection(); selection.selectAllChildren(areas[0]); selection.collapseToEnd(); }
        const accepted = document.execCommand('insertText', false, ${JSON.stringify(text)});
        return { ok: true, accepted };`);
      const enter = label => editor.batch(label, [{ action: "key", selector: ".ProseMirror", key: "Enter", code: "Enter" }]);
      const stamp = Math.random().toString(16).slice(2, 8);
      const typed = await typeInto(`tail-${stamp}`);
      assert.deepEqual(typed, { ok: true, accepted: true }, "exactly one visible rich editor accepted the characters");
      await until(async () => (await blocks()).some(([, text]) => text.includes(`tail-${stamp}`)), { message: "typed characters to reach the rich document" });
      assert.equal(await persist(), `plain line\n\n* * *\n\ntail-${stamp}`, "typed token is in the saved bytes, the original text is intact");
      await enter("prose-enter-1");
      await typeInto(`second-${stamp}`, false);
      await enter("prose-enter-2");
      await typeInto("##", false); await typeInto(" ", false); await typeInto(`head-${stamp}`, false);
      await enter("prose-enter-3");
      await typeInto("-", false); await typeInto(" ", false); await typeInto(`item-${stamp}`, false);
      assert.deepEqual(nonEmpty(await blocks()), [
        ["p", "plain line"], ["hr", ""], ["p", `tail-${stamp}`], ["p", `second-${stamp}`], ["h2", `head-${stamp}`], ["ul", `item-${stamp}`]
      ], "distinct paragraphs, then an h2 and a bullet list created by the typed input rules");
      const underline = "-".repeat(`head-${stamp}`.length);
      const expected = `plain line\n\n* * *\n\ntail-${stamp}\n\nsecond-${stamp}\n\nhead-${stamp}\n${underline}\n\n*   item-${stamp}`;
      const first = await persist();
      assert.equal(first, expected, "the saved file holds exactly the typed structure (Setext h2, star list)");
      // independent verification: close, reopen, read the editor's own structure, save again: the file is a fixed point
      await editor.command("text-editor.tab.close", { tabId: tab }); created.delete(tab);
      tab = (await editor.command("text-editor.document.open", { path: auditFile })).data.tabId; created.add(tab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      assert.deepEqual(nonEmpty(await blocks()), [
        ["p", "plain line"], ["hr", ""], ["p", `tail-${stamp}`], ["p", `second-${stamp}`], ["h2", `head-${stamp}`], ["ul", `item-${stamp}`]
      ], "the reopened structure equals the structure that was saved");
      assert.equal(await persist(), first, "a second save of the reopened document is byte identical");
      // a one-shot insertText of the whole trigger is not typing: it stays literal text (saved escaped), never a heading
      // a second Enter on the empty list item leaves the list into a plain paragraph
      await enter("prose-enter-4"); await enter("prose-enter-5");
      await typeInto(`## literal-${stamp}`);
      const literal = nonEmpty(await blocks()).at(-1);
      assert.deepEqual(literal, ["p", `## literal-${stamp}`], "a whole-string insertion does not fire an input rule");
      assert.ok((await persist()).includes(`\\## literal-${stamp}`), "and is saved escaped");
      outcomes.push({ id: "audit.rich-typing-and-horizontal-rule", gated: true, hrBytes: withHr, finalBytes: first, structure: "p,hr,p,p,h2,ul" });
      void preexisting;
    } else {

    // ---- semantic commands -----------------------------------------------------------------------------------------------------------
    const sharedBefore = (await state()).tabs.map(tab => tab.id);
    await editor.sharedTabCommand("app.tab.new", {});
    const sharedAfter = await state();
    const sharedCreated = sharedAfter.tabs.filter(tab => !sharedBefore.includes(tab.id));
    assert.equal(sharedCreated.length, 1, "shared creation adds exactly one document tab");
    const sharedId = sharedCreated[0].id; created.add(sharedId);
    assert.equal(sharedAfter.activeTabId, sharedId);
    await editor.sharedTabCommand("app.tab.select", sharedBefore[0]);
    assert.equal((await state()).activeTabId, sharedBefore[0], "shared selection reaches canonical document state");
    // Only our own tabs: the anchor is the last tab, so what is right of it is what this adds.
    await editor.sharedTabCommand("app.tab.select", sharedId);
    await editor.sharedTabCommand("app.tab.new", {});
    const order = (await state()).tabs.map(tab => tab.id), rightId = order.find(id => id !== sharedId && !sharedBefore.includes(id)); created.add(rightId);
    assert.deepEqual(order.slice(-2), [sharedId, rightId], "both own tabs are at the end");
    // A pinned tab goes in front of the others, so the list is read again: closing by an older one is refused.
    await editor.sharedTabCommand("app.tab.pin.set", { tabId: rightId, pinned: true });
    const pinnedOrder = (await state()).tabs.map(tab => tab.id);
    assert.ok(pinnedOrder.indexOf(rightId) < pinnedOrder.indexOf(sharedId), "a pinned tab stands in front");
    await assert.rejects(editor.sharedTabCommand("app.tabs.close-scope", { tabId: sharedId, scope: "right", expectedTabIds: order }), /inventory changed/u);
    assert.deepEqual((await editor.sharedTabCommand("app.tabs.close-scope", { tabId: sharedId, scope: "right", expectedTabIds: pinnedOrder })).closedIds, [], "a pinned tab stays");
    await editor.sharedTabCommand("app.tab.pin.set", { tabId: rightId, pinned: false });
    await editor.command("text-editor.tab.close", { tabId: rightId }); created.delete(rightId);
    await editor.sharedTabCommand("app.tab.select", sharedId);
    await editor.sharedTabCommand("app.tab.new", {});
    const again = (await state()).tabs.map(tab => tab.id), lastId = again.at(-1); created.add(lastId);
    assert.deepEqual((await editor.sharedTabCommand("app.tabs.close-scope", { tabId: sharedId, scope: "right", expectedTabIds: again })).closedIds, [lastId]);
    assert.deepEqual((await state()).tabs.map(tab => tab.id), [...sharedBefore, sharedId]); created.delete(lastId);
    await editor.command("text-editor.tab.close", { tabId: sharedId }); created.delete(sharedId);

    const textTab = (await editor.command("text-editor.document.open", { path: textFile })).data.tabId; created.add(textTab);
    assert.equal(await buffer(), original);
    await editor.command("text-editor.tab.duplicate", { tabId: textTab });
    const duplicateId = (await state()).activeTabId; created.add(duplicateId);
    assert.notEqual(duplicateId, textTab);
    const duplicate = (await state()).tabs.find(tab => tab.id === duplicateId);
    assert.equal(duplicate.path ?? null, null, "duplicate is not bound to the source file");
    assert.equal(await buffer(), original, "duplicate contains the actual source buffer");
    await editor.command("text-editor.append-plain-text", { text: "duplicate-only" });
    await editor.command("text-editor.tab.select", { tabId: textTab });
    assert.equal(await buffer(), original, "editing a duplicate leaves the source buffer untouched");
    assert.equal(await fileText(textFile), original, "duplicating never writes the source file");
    await editor.command("text-editor.tab.close", { tabId: duplicateId, discardChanges: true }); created.delete(duplicateId);
    await editor.command("text-editor.tab.select", { tabId: textTab });
    await editor.command("text-editor.append-plain-text", { text: "tail" });
    assert.equal(await buffer(), `${original}tail`);
    assert.equal((await state()).tabs.find(tab => tab.id === textTab).dirty, true);
    assert.equal(await fileText(textFile), original, "unsaved edit must not reach disk");
    assert.equal((await editor.command("text-editor.find", { query: "alpha" })).data.count, 2);
    await editor.command("text-editor.search.options", { matchCase: true });
    await editor.command("text-editor.search.navigate", { direction: "next" });
    await editor.command("text-editor.search.replace", { replacement: "omega", scope: "all" });
    assert.equal(await buffer(), "omega beta omega\ntail");
    await editor.command("text-editor.edit.undo");
    assert.equal(await buffer(), `${original}tail`);
    await editor.command("text-editor.edit.redo");
    assert.equal(await buffer(), "omega beta omega\ntail");
    await editor.command("text-editor.search.options", { matchCase: false });
    await editor.command("text-editor.search.set-open", { open: false });
    await rejects(editor.command("text-editor.tab.close", { tabId: textTab }), /CONTROL_NOT_ACTIONABLE/u, "closing a dirty tab without discard");
    await editor.command("text-editor.tab.rename", { tabId: textTab, title: "contract-scratch" });
    assert.equal((await state()).tabs.find(tab => tab.id === textTab).title, "contract-scratch");
    await editor.command("document.save", { filePath: textFile });
    assert.equal(await fileText(textFile), "omega beta omega\ntail", "owning file RPC must agree");
    assert.equal((await state()).tabs.find(tab => tab.id === textTab).dirty, false);
    await rejects(editor.command("document.save", { filePath: richFile }), /STALE_TARGET|CONTROL_NOT_ACTIONABLE|TARGET_NOT_FOUND|INVALID_COMMAND_INPUT/u, "saving to a path that is not the active tab's");

    const richTab = (await editor.command("text-editor.document.open", { path: richFile })).data.tabId; created.add(richTab);
    await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
    // A block format changes the document even with a collapsed cursor. An inline format on a collapsed cursor only flips the stored mark
    // (the document JSON is unchanged), which the command verifies through the editor's active state (TASK-329).
    await editor.command("text-editor.format.toggle", { format: "h1" });
    await editor.command("text-editor.format.toggle", { format: "h1" });
    const boldOn = await editor.command("text-editor.format.toggle", { format: "bold" });
    assert.ok(boldOn.verification.evidence.jsonChanged || boldOn.verification.evidence.storedMarkFlipped, "bold must show its effect through the document or the stored mark");
    const boldOff = await editor.command("text-editor.format.toggle", { format: "bold" });
    assert.ok(boldOff.verification.evidence.jsonChanged || boldOff.verification.evidence.storedMarkFlipped, "toggling bold back must show its effect too");
    outcomes.push({ id: "format.inline-evidence", on: { jsonChanged: boldOn.verification.evidence.jsonChanged, storedMarkFlipped: boldOn.verification.evidence.storedMarkFlipped }, off: { jsonChanged: boldOff.verification.evidence.jsonChanged, storedMarkFlipped: boldOff.verification.evidence.storedMarkFlipped } });
    await editor.command("text-editor.mode.set", { mode: "code" });
    await rejects(editor.command("text-editor.mode.set", { mode: "hex" }), /INVALID_COMMAND_INPUT/u, "unknown mode");
    await editor.command("text-editor.tab.select", { relative: "previous" });
    await editor.command("text-editor.tab.select", { tabId: richTab });
    await rejects(editor.command("text-editor.document.open", { path: `${folder}/missing.txt` }), /TARGET_NOT_FOUND/u, "missing file");
    await rejects(editor.command("text-editor.document.open", { path: "relative.txt" }), /INVALID_COMMAND_INPUT/u, "relative path");
    await rejects(editor.command("text-editor.tab.select", { tabId: "no-such-tab" }), /TARGET_NOT_FOUND|INVALID_COMMAND_INPUT|CONTROL_NOT_ACTIONABLE/u, "unknown tab");

    // ---- human parity: real clicks, typing and keys on the editor's own controls, read back from state, buffer AND the owning file ---------
    const humanTab = (await editor.command("text-editor.document.open", { path: humanFile })).data.tabId; created.add(humanTab);
    const inspected = await editor.batch("inspect", Object.values(CONTROLS).map(selector => ({ action: "inspect", selector })));
    for (const [index, controlState] of inspected.entries()) assert.ok(controlState, `Text Editor control missing: ${Object.values(CONTROLS)[index]}`);
    const counts = await editor.diagnostic("counts", `return ${JSON.stringify(Object.values(CONTROLS))}.map(selector => document.querySelectorAll(selector).length);`);
    assert.deepEqual(counts, Object.values(CONTROLS).map(() => 1), "each Text Editor control selector must match exactly one element");

    await editor.batch("search-open-click", [{ action: "click", selector: CONTROLS.searchToggle }]);
    await until(async () => (await state()).search.open === true, { message: "the search panel to open from the toolbar button" });
    await editor.batch("find-type", [{ action: "type", selector: CONTROLS.findInput, value: "gamma" }]);
    await until(async () => (await state()).search.matchCount === 2, { message: "typed query to find both matches" });
    await editor.batch("match-case-click", [{ action: "click", selector: CONTROLS.matchCase }]);
    await until(async () => (await state()).search.matchCase === true, { message: "match case to turn on from its button" });
    await editor.batch("replace-type", [{ action: "type", selector: CONTROLS.replaceInput, value: "sigma" }]);
    await editor.batch("replace-all-click", [{ action: "click", selector: CONTROLS.replaceAll }]);
    await until(async () => (await buffer()) === "sigma delta sigma\n", { message: "Replace All to change the buffer" });
    assert.equal(await fileText(humanFile), humanOriginal, "an unsaved human edit must not reach disk");
    await editor.batch("undo-click", [{ action: "click", selector: CONTROLS.undo }]);
    await until(async () => (await buffer()) === humanOriginal, { message: "the Undo button to restore the buffer" });
    await editor.batch("redo-click", [{ action: "click", selector: CONTROLS.redo }]);
    await until(async () => (await buffer()) === "sigma delta sigma\n", { message: "the Redo button to reapply the replacement" });
    await editor.batch("escape-key", [{ action: "key", selector: CONTROLS.findInput, key: "Escape", code: "Escape" }]);
    await until(async () => (await state()).search.open === false, { message: "Escape in the find box to close the panel" });
    await editor.batch("save-click", [{ action: "click", selector: CONTROLS.save }]);
    await until(async () => (await fileText(humanFile)) === "sigma delta sigma\n", { message: "the Save button to write the file" });
    await until(async () => (await state()).tabs.find(tab => tab.id === humanTab)?.dirty === false, { message: "the saved tab to become clean" });
    const closeSelector = `.oas-tab[data-tab-id=${JSON.stringify(humanTab)}] ~ .oas-tab-close, .oas-tab-row:has(.oas-tab[data-tab-id=${JSON.stringify(humanTab)}]) .oas-tab-close`;
    await editor.batch("tab-close-click", [{ action: "click", selector: closeSelector }]);
    await until(async () => !(await state()).tabs.some(tab => tab.id === humanTab), { message: "the tab's close button to close the clean tab" });
    created.delete(humanTab);
    // ---- regular expressions (TASK-460): one bounded worker path for agent and human; first installed proof of the browser Blob worker --------
    {
      const regexTab = (await editor.command("text-editor.document.open", { path: regexFile })).data.tabId; created.add(regexTab);
      assert.equal(await buffer(), regexOriginal);
      const searchState = async () => (await state()).search;
      const found = await editor.command("text-editor.find", { query: "o\\w+a", regex: true });
      assert.equal(found.data.count, 2, "the pattern matches both words");
      assert.equal(found.data.regex, true);
      const afterFind = await searchState();
      assert.deepEqual([afterFind.useRegex, afterFind.phase, afterFind.matchCount], [true, "ready", 2]);
      outcomes.push({ id: "regex.agent-find", count: found.data.count, phase: afterFind.phase });
      // an invalid pattern is a typed failure that leaves the search exactly as it was
      const before = JSON.stringify(await searchState());
      await rejects(editor.command("text-editor.find", { query: "(", regex: true }), /INVALID_PATTERN/u, "invalid pattern");
      assert.equal(JSON.stringify(await searchState()), before, "a refused pattern restored the search state");
      // a catastrophic pattern is stopped by the worker's time bound and the window stays responsive
      const started = Date.now();
      // A fast computer reaches the engine's own limit first: then the answer is "nothing found", which is as bounded.
      const slow = await editor.command("text-editor.find", { query: "(.*a){12}$", regex: true }).then(answer => ({ count: answer.data.count }), error => ({ error }));
      if (slow.error) assert.match(`${slow.error.code} ${slow.error.message}`, /REGEX_TIMEOUT/u, "catastrophic pattern"); else assert.equal(slow.count, 0);
      assert.ok(Date.now() - started < 9000, "stopped by the time bound, not waited out");
      const ping = Date.now();
      await state();
      assert.ok(Date.now() - ping < 3000, "the window answered right after the slow pattern");
      if (slow.error) assert.equal(JSON.stringify(await searchState()), before);
      outcomes.push({ id: "regex.timeout-bounded", ms: Date.now() - started, timedOut: Boolean(slow.error) });
      if (!slow.error) await editor.command("text-editor.find", { query: "o\\w+a", regex: true });
      // replacement is literal and matching uses the stored worker offsets
      const replaced = await editor.command("text-editor.search.replace", { replacement: "[$&|$1]", scope: "all" });
      assert.equal(replaced.data.replaced, 2);
      assert.equal(await buffer(), `[$&|$1] beta [$&|$1]\n${"a".repeat(40)}b\n`, "no capture-group substitution");
      await editor.command("text-editor.edit.undo");
      assert.equal(await buffer(), regexOriginal);
      // the same bounded path from the human controls: type a pattern, toggle regex, then a catastrophic one
      await editor.command("text-editor.find", { query: "omega" });
      assert.equal((await searchState()).useRegex, false);
      await editor.batch("regex-type", [{ action: "type", selector: CONTROLS.findInput, value: "o\\w+a" }]);
      await editor.batch("regex-toggle-on", [{ action: "click", selector: CONTROLS.useRegex }]);
      await until(async () => { const search = await searchState(); return search.useRegex === true && search.phase === "ready" && search.matchCount === 2; }, { timeout: 10000, message: "the human regex toggle to produce two matches through the worker" });
      await editor.batch("regex-type-slow", [{ action: "type", selector: CONTROLS.findInput, value: "(.*a){12}$" }]);
      const slowStarted = Date.now();
      await until(async () => { const search = await searchState(); return search.phase === "error" || (search.phase === "ready" && search.matchCount === 0); }, { timeout: 12000, message: "the slow pattern to end" });
      const ended = await searchState(); // which of the two limits comes first can differ from one run to the next
      if (ended.phase === "error") assert.equal(ended.errorCode, "REGEX_TIMEOUT");
      assert.ok((await buffer()) === regexOriginal, "the window and the buffer stayed intact");
      outcomes.push({ id: "regex.human-timeout", ms: Date.now() - slowStarted });
      await editor.batch("regex-toggle-off", [{ action: "click", selector: CONTROLS.useRegex }]);
      await until(async () => { const search = await searchState(); return search.useRegex === false && search.phase !== "error"; }, { timeout: 5000, message: "turning regex off to return to literal search" });
      await editor.command("text-editor.search.set-open", { open: false });
      await editor.command("text-editor.tab.close", { tabId: regexTab });
      created.delete(regexTab);
    }

    // ---- rich-text toolbar breadth (TASK-326 follow-up): every block and inline format, persisted through the real markdown save --------
    {
      // the markdown serialiser drops the final newline of the file ("plain line\n" is saved as "plain line"): recorded below, and
      // every comparison uses the serialised baseline so it measures the format, not that normalisation
      const fileBaseline = "plain line\n";
      const baseline = "plain line";
      const toolbarTab = (await editor.command("text-editor.document.open", { path: toolbarFile })).data.tabId; created.add(toolbarTab);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      const saved = new Map();
      // save writes the markdown the editor serialises and the owning file RPC reads it back: the persisted effect of each format
      const persist = async () => { await editor.command("document.save", { filePath: toolbarFile }); return fileText(toolbarFile); };
      for (const format of ["h1", "h2", "h3", "bulletList", "orderedList", "blockquote", "codeBlock"]) {
        const on = await editor.command("text-editor.format.toggle", { format });
        assert.ok(on.verification.evidence.jsonChanged, `${format} must change the document`);
        const withFormat = await persist();
        saved.set(format, withFormat);
        assert.ok(withFormat.includes("plain line") && withFormat !== baseline, `${format} must change the persisted markdown (${JSON.stringify(withFormat)})`);
        const off = await editor.command("text-editor.format.toggle", { format });
        assert.ok(off.verification.evidence.jsonChanged, `${format} must change the document back`);
        assert.equal(await persist(), baseline, `${format} toggled off restores the original file`);
      }
      assert.equal(new Set(saved.values()).size, saved.size, "every block format produced its own markdown");
      outcomes.push({ id: "toolbar.rich-save-normalises-final-newline", before: fileBaseline, after: baseline });
      outcomes.push({ id: "toolbar.block-formats", persisted: Object.fromEntries(saved) });
      // inline formats act on a real selection: find the word, navigate onto it (selects it in the rich editor), toggle, save, read
      const inline = {};
      for (const format of ["bold", "italic", "code", "strike", "underline"]) {
        await editor.command("text-editor.find", { query: "plain" });
        await editor.command("text-editor.search.navigate", { direction: "next" });
        const on = await editor.command("text-editor.format.toggle", { format });
        assert.ok(on.verification.evidence.jsonChanged, `${format} on a real selection must change the document`);
        inline[format] = await persist();
        await editor.command("text-editor.edit.undo");
        assert.equal(await persist(), baseline, `undo of ${format} restores the original file`);
      }
      await editor.command("text-editor.search.set-open", { open: false });
      assert.match(inline.bold, /\*\*plain\*\*/u, "bold persists as strong emphasis");
      assert.match(inline.italic, /[_*]plain[_*]/u, "italic persists as emphasis");
      assert.match(inline.code, /`plain`/u, "inline code persists as a code span");
      // TASK-464: strike-through and underline persist as GFM tilde pairs and inline <u>, never as plain text
      assert.match(inline.strike, /~~plain~~/u, `strike-through persists as a GFM tilde pair (${JSON.stringify(inline.strike)})`);
      assert.match(inline.underline, /<u>plain<\/u>/u, `underline persists as inline u html (${JSON.stringify(inline.underline)})`);
      outcomes.push({ id: "toolbar.inline-formats", persisted: inline });
      // save, close, reopen, rich mode, read the editor's own document, save again: the file must be a fixed point
      await editor.command("text-editor.find", { query: "plain" });
      await editor.command("text-editor.search.navigate", { direction: "next" });
      await editor.command("text-editor.format.toggle", { format: "strike" });
      await editor.command("text-editor.find", { query: "line" });
      await editor.command("text-editor.search.navigate", { direction: "next" });
      await editor.command("text-editor.format.toggle", { format: "underline" });
      await editor.command("text-editor.search.set-open", { open: false });
      const firstSave = await persist();
      assert.match(firstSave, /~~plain~~/u);
      assert.match(firstSave, /<u>line<\/u>/u);
      await editor.command("text-editor.tab.close", { tabId: toolbarTab });
      created.delete(toolbarTab);
      const reopened = (await editor.command("text-editor.document.open", { path: toolbarFile })).data.tabId; created.add(reopened);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      const richHtml = await editor.diagnostic("rich-html", `const root = document.querySelector(".ProseMirror"); return root ? root.innerHTML : null;`);
      assert.ok(typeof richHtml === "string" && /<(s|del|strike)\b[^>]*>plain<\/(s|del|strike)>/u.test(richHtml), `the reopened rich document carries strike-through (${JSON.stringify(richHtml)?.slice(0, 200)})`);
      assert.ok(/<u\b[^>]*>line<\/u>/u.test(richHtml), "the reopened rich document carries underline");
      assert.equal(await persist(), firstSave, "saving the reopened document again is a fixed point");
      outcomes.push({ id: "toolbar.strike-underline-roundtrip", file: firstSave });
      await editor.command("text-editor.tab.close", { tabId: reopened });
      created.delete(reopened);
      const resumed = (await editor.command("text-editor.document.open", { path: toolbarFile })).data.tabId; created.add(resumed);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      // continue the phase on a clean baseline: remove the two marks again through undo-free toggling on the same selections
      await editor.command("text-editor.find", { query: "plain" });
      await editor.command("text-editor.search.navigate", { direction: "next" });
      await editor.command("text-editor.format.toggle", { format: "strike" });
      await editor.command("text-editor.find", { query: "line" });
      await editor.command("text-editor.search.navigate", { direction: "next" });
      await editor.command("text-editor.format.toggle", { format: "underline" });
      await editor.command("text-editor.search.set-open", { open: false });
      assert.equal(await persist(), baseline, "removing the marks restores the plain file");
      await editor.command("text-editor.tab.close", { tabId: resumed });
      created.delete(resumed);
      const toolbarAgain = (await editor.command("text-editor.document.open", { path: toolbarFile })).data.tabId; created.add(toolbarAgain);
      await editor.command("text-editor.mode.set", { mode: "wysiwyg" });
      // human parity: the real Bold toolbar button on a real selection reaches the same persisted markdown
      await editor.command("text-editor.find", { query: "plain" });
      await editor.command("text-editor.search.navigate", { direction: "next" });
      await editor.batch("toolbar-bold-click", [{ action: "click", selector: CONTROLS.bold }]);
      await editor.command("document.save", { filePath: toolbarFile });
      assert.match(await fileText(toolbarFile), /\*\*plain\*\*/u, "the toolbar Bold button persisted strong emphasis");
      await editor.batch("toolbar-bold-undo", [{ action: "click", selector: CONTROLS.undo }]);
      await editor.command("document.save", { filePath: toolbarFile });
      assert.equal(await fileText(toolbarFile), baseline, "undo from the toolbar restores the file");
      await editor.command("text-editor.search.set-open", { open: false });
      await editor.command("text-editor.mode.set", { mode: "code" });
      await editor.command("text-editor.tab.close", { tabId: toolbarAgain });
      created.delete(toolbarAgain);
    }

    // ---- embedded terminal drawer (TASK-469): visibility and lifetime, through the same command the toolbar button runs ---------------
    {
      const ptyIds = async () => (await rpc("TerminalRpc.listSessions")).map(item => item.id).sort();
      assert.deepEqual(await ptyIds(), ptyBaseline, "the PTY list is still the baseline before the drawer opens");
      assert.deepEqual((await state()).terminal, { open: false, ready: false, sessionCount: 0 });
      const opened = await editor.command("text-editor.terminal.set-open", { open: true });
      assert.equal(opened.verification.passed, true, "opening is verified against the owning PTY service");
      const afterOpen = await ptyIds();
      const own = afterOpen.filter(id => !ptyBaseline.includes(id));
      assert.equal(own.length, 1, "the drawer created exactly one session of its own");
      const listed = (await rpc("TerminalRpc.listSessions")).find(item => item.id === own[0]);
      assert.equal(listed.closeBehavior, "terminate-on-close", "the drawer's shell is tied to the window, not to logout");
      assert.deepEqual(await state().then(value => value.terminal), { open: true, ready: true, sessionCount: 1 });
      // input and opt-in output (TASK-472): an arithmetic echo whose ANSWER does not appear in the typed text, read from the owned session
      const sessionId = own[0];
      // the shell's raw tail carries escape sequences and carriage returns; the check works on the visible text only
      const plainText = output => String(output).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
      await rejects(editor.command("text-editor.terminal.send-input", { sessionId, text: "echo $((21*2000+1))", enter: true }), /INVALID_COMMAND_INPUT/u, "input with confirm omitted is a schema refusal");
      await rejects(editor.command("text-editor.terminal.send-input", { sessionId, text: "echo $((21*2000+1))", enter: true, confirm: false }), /CONTROL_NOT_ACTIONABLE/u, "input with confirm:false is not actionable");
      await rejects(editor.command("text-editor.terminal.read-output", { sessionId: ptyBaseline[0] ?? "00000000-0000-4000-8000-000000000000" }), /TARGET_NOT_FOUND/u, "a session outside this window's drawer is not addressable");
      const sent = await editor.command("text-editor.terminal.send-input", { sessionId, text: "echo $((21*2000+1))", enter: true, confirm: true });
      assert.equal(sent.verification.passed, true, "the owned shell accepted the bytes and is still live");
      assert.equal(sent.verification.evidence.completion, "not-observed");
      let answered = false;
      await until(async () => {
        const read = await editor.command("text-editor.terminal.read-output", { sessionId, maxBytes: 2048 });
        assert.equal(read.verification.passed, true);
        assert.equal(JSON.stringify(read.verification).includes("42001"), false, "evidence carries no output");
        answered = plainText(read.data.output).split(/\r?\n/u).some(line => line.trim() === "42001");
        return answered;
      }, { timeout: 15000, message: "the drawer shell's answer 42001 to appear in the bounded output" });
      assert.equal(JSON.stringify(await state()).includes("42001"), false, "state never carries terminal output");
      outcomes.push({ id: "drawer.input-and-output", confirmOmitted: "INVALID_COMMAND_INPUT", confirmFalse: "CONTROL_NOT_ACTIONABLE", foreignSession: "TARGET_NOT_FOUND", answerObserved: answered });
      // human parity: real xterm typing (insertText on the drawer's focused helper textarea, then Enter) reaches the SAME owned shell, and
      // the opt-in output read sees it. The semantic sentinel above is not human input coverage; this is.
      const typedToken = `typed-${Math.random().toString(16).slice(2, 10)}`;
      const typedInto = await editor.diagnostic("drawer-type-xterm", `
        const areas = [...document.querySelectorAll('.xterm-helper-textarea')].filter(area => area.closest('.xterm')?.offsetParent !== null);
        if (areas.length !== 1) return { ok: false, visibleTextareas: areas.length };
        areas[0].focus();
        const accepted = document.execCommand('insertText', false, ${JSON.stringify(`echo $((50+5))-${typedToken}`)});
        return { ok: true, accepted, active: document.activeElement === areas[0] };`);
      assert.equal(typedInto?.ok, true, `exactly one visible drawer xterm textarea is required: ${JSON.stringify(typedInto)}`);
      const tail = async () => plainText((await editor.command("text-editor.terminal.read-output", { sessionId, maxBytes: 4096 })).data.output);
      await until(async () => (await tail()).includes(`echo $((50+5))-${typedToken}`), { timeout: 8000, message: "the typed characters to be echoed by the drawer shell" });
      await editor.batch("drawer-xterm-enter", [{ action: "key", selector: ".xterm-helper-textarea", key: "Enter", code: "Enter" }]);
      await until(async () => (await tail()).split(/\r?\n/u).some(line => line.trim() === `55-${typedToken}` || line.trim().endsWith(` 55-${typedToken}`)), { timeout: 10000, message: "the drawer shell to answer the typed command" });
      outcomes.push({ id: "drawer.human-xterm-typing-reached-the-shell", via: "execCommand insertText on the focused xterm textarea + os-cfg ui key Enter, observed through text-editor.terminal.read-output" });
      // repeating the command, hiding and showing never create a second shell
      await editor.command("text-editor.terminal.set-open", { open: true });
      await editor.command("text-editor.terminal.set-open", { open: false });
      assert.equal((await state()).terminal.open, false);
      assert.deepEqual(await ptyIds(), afterOpen, "hiding keeps the one shell");
      await editor.command("text-editor.terminal.set-open", { open: true });
      assert.deepEqual(await ptyIds(), afterOpen);
      // human parity: the real toolbar button runs the same executor
      await editor.batch("drawer-toolbar-hide", [{ action: "click", selector: CONTROLS.terminalToggle }]);
      await until(async () => (await state()).terminal.open === false, { timeout: 8000, message: "the toolbar button to hide the drawer" });
      await editor.batch("drawer-toolbar-show", [{ action: "click", selector: CONTROLS.terminalToggle }]);
      await until(async () => { const terminal = (await state()).terminal; return terminal.open === true && terminal.ready === true; }, { timeout: 15000, message: "the toolbar button to show the drawer" });
      assert.deepEqual(await ptyIds(), afterOpen, "the human path created no second shell");
      outcomes.push({ id: "drawer.visibility-and-lifetime", ownSessions: own.length, closeBehavior: listed.closeBehavior });
      await editor.command("text-editor.terminal.set-open", { open: false });
    }

    // ---- human typing: the browser's own input path (an insertText edit on CodeMirror's focused contenteditable), read back from the buffer ----
    const typedFile = `${folder}/typing.txt`;
    await rpc("FileManagerRpc.writeFile", { filePath: typedFile, content: "base\n" });
    const typingTab = (await editor.command("text-editor.document.open", { path: typedFile })).data.tabId; created.add(typingTab);
    const typedText = `typed-${crypto.randomUUID().slice(0, 8)}`;
    const typedInto = await editor.diagnostic("type-codemirror", `
      const areas = [...document.querySelectorAll('.cm-content')].filter(area => area.offsetParent !== null);
      if (areas.length !== 1) return { ok: false, visibleEditors: areas.length };
      areas[0].focus();
      const accepted = document.execCommand('insertText', false, ${JSON.stringify(typedText)});
      return { ok: true, accepted, active: document.activeElement === areas[0] };`);
    assert.equal(typedInto.ok, true, `exactly one visible CodeMirror editor is required: ${JSON.stringify(typedInto)}`);
    await until(async () => (await buffer()).includes(typedText), { message: "typed text to reach the CodeMirror buffer" });
    assert.equal((await state()).tabs.find(tab => tab.id === typingTab).dirty, true, "typing makes the tab unsaved");
    assert.equal(await fileText(typedFile), "base\n", "typing alone must not reach disk");
    await editor.batch("typing-save-click", [{ action: "click", selector: CONTROLS.save }]);
    await until(async () => (await fileText(typedFile)).includes(typedText), { message: "the Save button to write the typed text" });
    outcomes.push({ id: "human-codemirror-typing-reached-buffer-and-file", via: "execCommand insertText on the focused .cm-content" });
    await editor.command("text-editor.tab.close", { tabId: typingTab });

    await wrapPhase();
    await controlsPhase();

    // ---- semantic Save As: create-only (never replaces), read back from the owning file RPC, then the tab is bound to the new file ----
    const eventCursor = (await editor.command("app.events.read", {})).data.sequence;
    const savedAsFile = `${folder}/saved-as.txt`;
    const untitledTab = (await editor.command("text-editor.document.new")).data.tabId; created.add(untitledTab);
    await editor.command("text-editor.append-plain-text", { text: "saved as content\n" });
    const existingBefore = await fileText(textFile);
    await rejects(editor.command("text-editor.document.save-as", { filePath: textFile }), /TARGET_EXISTS/u, "Save As onto an existing file");
    assert.equal(await fileText(textFile), existingBefore, "a refused Save As leaves the existing file exactly as it was");
    assert.equal((await state()).tabs.find(tab => tab.id === untitledTab).path ?? null, null, "a refused Save As keeps the tab untitled");
    await rejects(editor.command("text-editor.document.save-as", { filePath: `${folder}/not-text.png` }), /NOT_A_TEXT_NAME/u, "Save As to an unsupported type");
    // TASK-471: stage-specific typed failures, no path or temporary name in the message, nothing created or bound
    {
      const namesBefore = (await rpc("FileManagerRpc.listDirectory", { directoryPath: folder, showHidden: true })).files.map(item => item.name).sort();
      const parentIsFile = await editor.command("text-editor.document.save-as", { filePath: `${textFile}/child.txt` }).then(() => null, error => error);
      assert.ok(parentIsFile, "Save As below a file must fail");
      assert.match(`${parentIsFile.code} ${parentIsFile.message}`, /PARENT_NOT_DIRECTORY/u, `a file as a path component is PARENT_NOT_DIRECTORY, not TARGET_EXISTS (${parentIsFile.message})`);
      assert.ok(!/TARGET_EXISTS|\.appmage-create-/u.test(parentIsFile.message), "no misleading existence claim and no temporary name");
      const tooLong = await editor.command("text-editor.document.save-as", { filePath: `${folder}/${"n".repeat(300)}.txt` }).then(() => null, error => error);
      assert.ok(tooLong, "an over-long name must fail");
      assert.match(`${tooLong.code} ${tooLong.message}`, /NAME_TOO_LONG/u);
      assert.ok(!/\.appmage-create-/u.test(tooLong.message), "the internal temporary name is not exposed");
      assert.equal(await fileText(textFile), existingBefore, "the existing file is untouched");
      const namesAfter = (await rpc("FileManagerRpc.listDirectory", { directoryPath: folder, showHidden: true })).files.map(item => item.name).sort();
      assert.deepEqual(namesAfter, namesBefore, "a failed Save As left no file, folder or temporary entry behind");
      assert.equal((await state()).tabs.find(tab => tab.id === untitledTab).path ?? null, null, "and the tab is still untitled");
      outcomes.push({ id: "saveas.typed-failures", parentIsFile: parentIsFile.code, tooLong: tooLong.code });
    }
    await editor.command("text-editor.document.save-as", { filePath: savedAsFile });
    assert.equal(await fileText(savedAsFile), "saved as content\n", "owning file RPC must agree with the saved bytes");
    const boundTab = (await state()).tabs.find(tab => tab.id === untitledTab);
    assert.equal(boundTab.path, savedAsFile);
    assert.equal(boundTab.dirty, false);
    await editor.command("text-editor.tab.close", { tabId: untitledTab });
    created.delete(untitledTab);
    created.delete(typingTab);

    // ---- replacing a file by Save As, the encoding, a live edit, Auto Save and a clash with a change on disk: checked in the files ----
    {
      const active = async () => { const now = await state(); return now.tabs.find(tab => tab.id === now.activeTabId); };
      const taken = `${folder}/taken.txt`;
      await rpc("FileManagerRpc.writeFile", { filePath: taken, content: "older\n" });
      const replacing = (await editor.command("text-editor.document.new")).data.tabId; created.add(replacing);
      await editor.command("text-editor.append-plain-text", { text: "newer\n" });
      await rejects(editor.command("text-editor.document.save-as", { filePath: taken }), /TARGET_EXISTS/u, "a taken name without replace");
      assert.equal(await fileText(taken), "older\n");
      await editor.command("text-editor.document.save-as", { filePath: taken, replace: true });
      assert.equal(await fileText(taken), "newer\n");
      assert.equal((await active()).path, taken);
      proven.add("save-as-replace");

      await editor.command("text-editor.document.set-encoding", { encoding: "utf-16le" });
      const bytes = async () => Buffer.from((await rpc("FileManagerRpc.readFile", { filePath: taken, encoding: "base64" })).content, "base64");
      assert.deepEqual([...(await bytes()).subarray(0, 4)], [0xff, 0xfe, 0x6e, 0x00], "the file holds UTF-16 with its mark");
      await editor.command("text-editor.document.set-encoding", { encoding: "utf-8" });
      assert.equal((await bytes()).toString("utf8"), "newer\n");

      await rejects(editor.command("text-editor.document.replace-text", { find: "not there", replace: "x" }), /FIND_NOT_FOUND/u, "a live edit of missing text");
      await editor.command("text-editor.document.replace-text", { find: "newer", replace: "newest" });
      assert.equal(await buffer(), "newest\n");
      await sleep(2000);
      assert.equal(await fileText(taken), "newer\n", "with Auto Save off nothing is written by itself");
      await editor.command("text-editor.view.auto-save", { enabled: true });
      await until(async () => (await fileText(taken)) === "newest\n", { timeout: 8000, message: "Auto Save to write the edit" });
      await editor.command("text-editor.view.auto-save", { enabled: false });

      const clash = async (mine, theirs) => {
        await editor.command("text-editor.document.replace-text", { find: (await buffer()).trimEnd(), replace: mine });
        await rpc("FileManagerRpc.writeFile", { filePath: taken, content: `${theirs}\n` });
        await until(async () => (await active()).changedOnDisk === true, { timeout: 8000, message: "the clash with the file on disk to be noticed" });
        await rejects(editor.command("text-editor.document.replace-text", { find: mine, replace: "x" }), /DOCUMENT_CONFLICT/u, "an edit while the choice is open");
      };
      await clash("mine one", "theirs one");
      const compared = (await editor.command("text-editor.disk-change.compare")).data; created.add(compared.comparisonTabId);
      assert.equal(await buffer(), "theirs one\n");
      await editor.command("text-editor.tab.close", { tabId: compared.comparisonTabId, discardChanges: true }); created.delete(compared.comparisonTabId);
      await editor.command("text-editor.tab.select", { tabId: replacing });
      await editor.command("text-editor.disk-change.reload");
      assert.equal(await buffer(), "theirs one\n");
      await clash("mine two", "theirs two");
      await editor.command("text-editor.disk-change.keep", { path: taken });
      assert.equal(await fileText(taken), "theirs two\n", "keeping writes nothing yet");
      await editor.command("document.save", { filePath: taken });
      assert.equal(await fileText(taken), "mine two\n");
      await rejects(editor.command("text-editor.disk-change.reload"), /CONTROL_NOT_ACTIONABLE/u, "a choice when nothing waits");

      // The print window is the system's own: it must appear, and closing it prints nothing.
      const known = new Set((await listWindows()).map(item => item.id));
      await editor.command("text-editor.document.print");
      const printWindow = await until(async () => (await listWindows()).find(item => !known.has(item.id)), { timeout: 15000, message: "the print window" });
      await rpc("DesktopWindowRpc.performAction", { id: printWindow.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.id === printWindow.id), { timeout: 10000, message: "the print window to close" });
      await editor.command("text-editor.tab.close", { tabId: replacing, discardChanges: true }); created.delete(replacing);
    }
    const events = await editor.command("app.events.read", { after: eventCursor });
    assert.equal(events.data.gap, false, "No event may be silently lost after the owned cursor");
    assert.ok(events.data.events.some(event => event.stateId === "text-editor.state"));

    // ---- stale target: after the window is closed, the old controller identity must no longer answer -------------------------------------
    for (const id of created) await editor.command("text-editor.tab.close", { tabId: id, discardChanges: true });
    created.clear();
    const stale = editor.target;
    await editor.close();
    await rejects(cli(["ui", "semantic", JSON.stringify(stale), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.state", input: {} })]), /./u, "a closed window's controller must not answer");
    outcomes.push({ id: "closed-window-controller-gone-and-stale-target-rejected" });
    void preexisting;
    }
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => {
      try { await step(); cleanupLog.push({ step: label, ok: true }); } catch (error) { problems.push(`${label}: ${error.message}`); cleanupLog.push({ step: label, ok: false }); }
    };
    if (cleanupManagedTransient) await attempt("cancel only this editor's ordinary managed transient and verify idle", cleanupManagedTransient);
    if (mode === "human-save-as") {
      // Only the exact transient handles (request id and generation) that THIS run's own editor window holds are closed; nothing is
      // dismissed by lane or by component. If they cannot be read the modal is left open and reported as cleanup pending.
      await attempt("cancel the exact picker or Replace dialog handles held by this run's own editor window", async () => {
        if (!humanRun.opened) return;
        let handles;
        try { handles = await humanRun.ownedHandles(); } catch (error) { handles = null; }
        if (handles === null) { outcomes.push({ id: "human-save-as.cleanup-pending", note: "the owned editor could not be read; a picker or dialog may remain open" }); return; }
        for (const handle of handles) await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: handle.requestId, generation: handle.generation, reason: "audit-cancel" });
        outcomes.push({ id: "human-save-as.cleanup", closedExactHandles: handles.length, pickerHandleCaptured: Boolean(humanRun.picker) });
      });
      await attempt("remove only this run's ready marker", async () => {
        if (!humanRun.readyFile) return;
        const current = await readFile(humanRun.readyFile, "utf8").catch(() => null);
        if (current === humanRun.readyContent) await rm(humanRun.readyFile, { force: true });
      });
    }
    if (restore.autoSave === true) await attempt("turn Auto Save on again", async () => {
      if (!(await surfaces()).some(item => item.appId === EDITOR_ID)) { // the script closed its window already: the setting outlives it
        const again = await openSurface(EDITOR_ID, "editor-setting");
        await again.command("text-editor.view.auto-save", { enabled: true });
        return again.close();
      }
      return restore.setAutoSave(true);
    });
    await attempt("close owned editor windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === EDITOR_ID && owned.instances.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === EDITOR_ID && owned.instances.includes(item.windowInstanceId)), { timeout: 10000, message: "owned editor windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === EDITOR_ID), { timeout: 10000, message: "the owned editor's controller to disconnect" });
    });
    if (ptyBaseline) {
      await attempt("the embedded drawer's shell ends with the window (PTY list equals the baseline)", async () => {
        const ids = async () => (await rpc("TerminalRpc.listSessions")).map(item => item.id).sort();
        const settled = await until(async () => JSON.stringify(await ids()) === JSON.stringify(ptyBaseline), { timeout: 12000, message: "the PTY list to return to the baseline" }).then(() => true, () => false);
        if (!settled) {
          // a leaked session is closed by its exact id so it cannot survive the run, and the leak is still reported as a failure
          for (const id of (await ids()).filter(item => !ptyBaseline.includes(item))) await rpc("TerminalRpc.closeSession", { sessionId: id, endProgram: true }).catch(() => {});
          throw new Error("an embedded terminal session outlived its editor window");
        }
      });
    }
    if (restore.launched) {
      await attempt("restore the editor's saved tabs", async () => {
        const witness = await openSurface(WITNESS_ID, "witness-after", { filePath: `${folder}/witness.txt` });
        const key = JSON.stringify(STORAGE_KEY);
        const after = await witness.diagnostic("storage-restore", `const original = ${JSON.stringify(restore.storage ?? null)}; if (original === null) localStorage.removeItem(${key}); else localStorage.setItem(${key}, original); return localStorage.getItem(${key});`);
        assert.equal(after, restore.storage ?? null, "editor saved tabs not restored exactly");
        await witness.close();
      });
    }
    await attempt("close leftover witnesses", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === WITNESS_ID && owned.witnesses.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await surfaces()).some(item => item.appId === WITNESS_ID && owned.witnesses.includes(item.windowInstanceId)), { timeout: 10000, message: "owned witnesses to disconnect" });
    });
    if (folder) {
      await attempt("remove fixture folder", async () => {
        await rpc("FileManagerRpc.deletePaths", { paths: [folder], recursive: true });
        await until(async () => !(await exists(folder)), { timeout: 10000, message: "the fixture folder to be gone" });
      });
    }
    if (restore.recoveryFile && problems.length === 0) await attempt("discard recovery snapshot", async () => { await rm(restore.recoveryFile, { force: true }); restore.recoveryFile = null; });
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, mode, exactTarget: exactTargets, outcomes, recoveryFile: restore.recoveryFile, restoreHint: restore.recoveryFile ? "the editor's original saved tabs are in recoveryFile (JSON); put the value back into browser storage under the key" : null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, mode, exactTarget: exactTargets, cleanup: { steps: cleanupLog, fixtureFolderRemoved: true }, outcomes, cleanedUp: true })}\n`);
    } else {
      // the exact windows and controllers (with generation) this run drove, and every cleanup step it performed, so a result can be
      // checked against the target without trusting the script's internal assertions
      // Qualification evidence only for the FULL contract, and only the jobs this run actually showed: a job counts when its command's
      // outcome was verified or an assertion on its read ran; the targeted audit modes never claim jobs.
      const covered = new Set(proven);
      for (const outcome of outcomes) {
        const job = COMMAND_JOBS[outcome.id];
        if (job && outcome.verified?.passed === true) covered.add(job);
      }
      if (outcomes.some(outcome => outcome.id === "regex.agent-find")) covered.add("regex-find-replace");
      const qualification = mode === "full" ? { qualification: { cleanup: true, exactTarget: true, gates: [...LIVE_GATES], jobs: [...covered].sort() } } : {};
      process.stdout.write(`${JSON.stringify({ passed: true, app: "text-editor", mode, exactTarget: exactTargets, cleanup: { steps: cleanupLog, fixtureFolderRemoved: true }, outcomes, ...qualification })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
