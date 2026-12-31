// Installed live qualification for Terminal. Invoked by `just test-terminal-live <instance> <uid>`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has a Terminal window or controller.
//   * Owns one fresh Terminal window (unique windowInstanceId) locked to an exact controllerInstanceId + generation. The set of
//     PTY sessions the user owns is recorded BEFORE the launch; at the end every session that is not in that set is closed by exact
//     id and the final list must equal the recorded one, so no shell process of this run survives.
//   * The Terminal settings are read from the owning RPC before any change, written to a recovery file, restored and compared
//     exactly; the recovery file is removed only after a verified restoration.
//   * The only shell input is one benign arithmetic echo typed into a session this run created, through the owned TerminalRpc
//     (admission is not command success: the result is read back from the PTY's own output and from the xterm buffer via find).
//   * Semantic commands go through semanticResult. Human parity runs as file-based `os-cfg ui batch` phases (real clicks on the
//     tab strip's add button, tabs and close buttons) read back from state AND the PTY session list.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";
import { asPerson, handsOf } from "./real-hands.mjs";

const exec = promisify(execFile);
const TERMINAL_ID = "org.appmage.Terminal";
/** The saved sizes come back as one map and are written one profile at a time; the other settings are written as they were read. */
export async function restoreSettings(rpc, before) {
  const { textZoom = {}, ...others } = before;
  await rpc("TerminalRpc.saveSettings", others);
  const now = (await rpc("TerminalRpc.getSettings")).textZoom || {};
  for (const profile of new Set([...Object.keys(now), ...Object.keys(textZoom)])) {
    if ((now[profile] || 0) !== (textZoom[profile] || 0)) await rpc("TerminalRpc.saveSettings", { textZoom: { profile, steps: textZoom[profile] || 0 } });
  }
}

export const JOBS = Object.freeze(["new-tab", "close-tab", "select-tab", "rename-tab", "reset-tab-title", "find-open", "find-text", "clear-scrollback", "change-settings", "zoom", "new-window", "read-state", "search-tabs", "reorder-tabs", "type-shell-input", "copy-selection", "paste-clipboard", "shared-new-tab", "shared-select-tab"]);
export const GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);
export const CONTROLS = Object.freeze({ addTab: ".oas-add-tab-button" });
export const tabSelector = id => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
export const tabCloseSelector = id => `${tabSelector(id)} ~ .oas-tab-close, .oas-tab-row:has(${tabSelector(id)}) .oas-tab-close`;

/** Pure: the run may start only when the user is not already using the Terminal. */
export function startPreflight({ terminalWindows, terminalControllers }) {
  const problems = [];
  if (!Array.isArray(terminalWindows)) problems.push("UNREADABLE_WINDOWS");
  else if (terminalWindows.length > 0) problems.push("TERMINAL_OPEN: the user already has a Terminal window");
  if (!Array.isArray(terminalControllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (terminalControllers.length > 0) problems.push("TERMINAL_CONTROLLER_CONNECTED: a Terminal surface exists");
  return { safe: problems.length === 0, problems };
}

/** Snapshot a restorable live layout before any fixture can overwrite its saved selection. */
export async function captureRestoreBaseline(rpc) {
  const sessions = await rpc("TerminalRpc.listSessions");
  const state = await rpc("TerminalRpc.getRestoreState");
  assert.ok(Array.isArray(sessions) && Array.isArray(state?.sessions), "readable Terminal restore baseline required");
  assert.equal(new Set(sessions.map(item => item.id)).size, sessions.length, "unique baseline session IDs");
  const restorable = sessions.filter(item => item.closeBehavior !== "terminate-on-close");
  assert.deepEqual(state.sessions.map(item => item.restoreKey).sort(), restorable.map(item => item.restoreKey).sort(), "BLOCKED: dormant or changed restore descriptors cannot be overwritten by a qualification fixture");
  assert.ok(state.activeSessionId === null || sessions.some(item => item.id === state.activeSessionId), "BLOCKED: saved active shell is not live");
  return { ids: sessions.map(item => item.id), state };
}

export async function restoreBaseline(rpc, baseline) {
  const ids = (await rpc("TerminalRpc.listSessions")).map(item => item.id);
  assert.deepEqual([...ids].sort(), [...baseline.ids].sort(), "restore refuses changed session membership");
  await rpc("TerminalRpc.saveRestoreOrder", { sessionIds: baseline.ids, activeSessionId: baseline.state.activeSessionId });
  assert.deepEqual(await rpc("TerminalRpc.getRestoreState"), baseline.state, "saved baseline descriptors and selection must be restored exactly");
  assert.deepEqual((await rpc("TerminalRpc.listSessions")).map(item => item.id), baseline.ids, "live baseline order must be restored exactly");
}

/**
 * Pure: the `tabs` scenario bulk-closes tabs (Close Other Tabs, Close Tabs to Right). A normal Terminal window adopts the user's
 * existing PTY sessions, so it may only start when the user owns no PTY at all; otherwise it is blocked before anything is changed.
 */
export function tabsBaselineGuard({ baseline }) {
  if (!Array.isArray(baseline)) return { safe: false, problems: ["UNREADABLE_PTY_BASELINE"] };
  if (baseline.length > 0) return { safe: false, problems: [`USER_PTY_PRESENT: ${baseline.length} existing PTY session(s) could be adopted and closed by a bulk tab close`] };
  return { safe: true, problems: [] };
}

/**
 * Human-assisted positive proof of the paste approval request (`bun terminal-live-contract.mjs <uid> human-paste`). A synthetic click
 * carries no browser user activation, so a real person must press Allow. The user's clipboard is saved to a 0600 file first, replaced by
 * a harmless synthetic line WITHOUT a newline (it is typed at the prompt, never executed), and restored byte-for-byte with the
 * restoration verified by hash. A second real Allow copies the selected synthetic text over a distinct clipboard marker.
 * Only a shell this run created receives input; existing shell membership and saved layout are restored at the end.
 */
async function humanPaste(uid) {
  const run = Date.now().toString(36);
  const clipFile = `/var/tmp/appmage-terminal-clipboard-${run}.bin`;
  const readyFile = "/var/tmp/appmage-terminal-human-ready";
  const synthetic = `echo paste-proof-${run}`;
  const sha = value => createHash("sha256").update(value).digest("hex");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const user = (await exec("id", ["-nu", uid])).stdout.trim();
  const wl = async (tool, args = [], { input, binary = false } = {}) => {
    // wl-copy stays behind to serve the clipboard and would keep our output open: it gets none.
    const quiet = tool === "wl-copy" ? ["sh", "-c", 'exec "$@" >/dev/null 2>&1', "sh"] : [];
    const child = exec("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "WAYLAND_DISPLAY=wayland-1", ...quiet, tool, ...args], { encoding: binary ? "buffer" : "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    if (input !== undefined) child.child.stdin.end(input);
    return (await child).stdout;
  };
  async function cli(args) { const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 }); return JSON.parse(stdout); }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const problems = [];
  const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
  const owned = { windows: [], clip: null, baseline: null, restore: null };
  let outcome = { passed: false };
  try {
    if ((await rpc("DesktopWindowRpc.listWindows")).some(item => item.appId === TERMINAL_ID)) { outcome = { passed: false, blocked: "TERMINAL_OPEN: the user already has a Terminal window" }; throw Object.assign(new Error("blocked"), { blocked: true }); }
    owned.restore = await captureRestoreBaseline(rpc);
    owned.baseline = [...owned.restore.ids].sort();
    const types = (await wl("wl-paste", ["--list-types"]).catch(() => "")).split(/\r?\n/u).filter(Boolean);
    owned.clip = { type: types[0] || null, hash: null };
    if (owned.clip.type) {
      const bytes = await wl("wl-paste", ["--no-newline", "--type", owned.clip.type], { binary: true });
      owned.clip.hash = sha(bytes);
      await writeFile(clipFile, bytes, { mode: 0o600 });
    }
    const instance = `terminal-human-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: TERMINAL_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    for (const deadline = Date.now() + 40000; Date.now() < deadline && !target;) {
      const match = (await cli(["ui", "surfaces"])).find(item => item.appId === TERMINAL_ID && item.windowInstanceId === instance && item.readinessPhase === "ready");
      if (match) target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, match[key]])); else await sleep(150);
    }
    if (!target) throw new Error("owned Terminal window did not become ready");
    const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
    const stateOf = async id => (await command("app.state.read", { id, input: {} })).data.value;
    const sessionId = (await command("terminal.new-tab", {})).data.sessionId;
    assert.ok(sessionId && !owned.baseline.includes(sessionId), "clipboard fixture owns a newly created shell, never an adopted user session");
    await command("terminal.tab.select", { sessionId });
    await wl("wl-copy", [], { input: synthetic });
    await sleep(300);
    const native = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === TERMINAL_ID && item.windowInstanceId === instance);
    assert.equal(native.length, 1, "one exact native Terminal fixture");
    assert.ok(native[0].nativeIncarnation, "native incarnation is required before presenting the human fixture");
    for (const action of ["unminimize", "activate"]) await rpc("DesktopWindowRpc.performAction", { id: native[0].id, expectedIncarnation: native[0].nativeIncarnation, action });
    await command("terminal.clipboard.paste.request", {});
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) { if ((await stateOf("terminal.request")).request?.promptOpen) break; await sleep(250); }
    await writeFile(readyFile, `${instance}\n`, { mode: 0o644 });
    const allow = () => handsOf(uid).click(target, ".ota-allow");
    await asPerson(`click "Allow" for Terminal paste (110 s), instance ${instance}. No Enter is sent.`, allow);
    let final = null;
    for (const deadline = Date.now() + 110000; Date.now() < deadline;) {
      const current = (await stateOf("terminal.request")).request;
      if (current && ["completed", "failed", "cancelled", "timed-out"].includes(current.status)) { final = current; break; }
      await sleep(1000);
    }
    assert.ok(final, "the person did not answer within 110 s");
    const plain = output => output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
    let arrived = false;
    for (const deadline = Date.now() + 8000; Date.now() < deadline && final.status === "completed" && !arrived;) {
      arrived = plain((await rpc("TerminalRpc.readOutputSnapshot", { sessionId, maxBytes: 8192 })).output).includes(synthetic);
      if (!arrived) await sleep(300);
    }
    assert.equal(final.status, "completed", "real Allow must complete paste");
    assert.equal(arrived, true, "the synthetic line must reach the owned shell");
    await command("terminal.find.set-open", { open: true });
    const found = await command("terminal.find", { query: synthetic });
    assert.equal(found.data.found, true, "the synthetic pasted text can be selected");
    await command("terminal.find.set-open", { open: false });
    await wl("wl-copy", [], { input: `not-the-selection-${run}` });
    await sleep(150);
    assert.notEqual(sha(await wl("wl-paste", ["--no-newline"], { binary: true })), sha(synthetic), "copy must replace a distinct clipboard value, not merely observe the earlier paste fixture");
    await command("terminal.selection.copy.request", {});
    await asPerson('click "Allow" for copying the synthetic selection (40 s).', allow);
    let copied = null;
    for (const deadline = Date.now() + 40000; Date.now() < deadline;) {
      const current = (await stateOf("terminal.request")).request;
      if (current && ["completed", "failed", "cancelled", "timed-out"].includes(current.status)) { copied = current; break; }
      await sleep(300);
    }
    const copiedHash = copied?.status === "completed" ? sha(await wl("wl-paste", ["--no-newline"], { binary: true })) : null;
    outcome = { passed: copied?.status === "completed" && copiedHash === sha(synthetic), requestStatus: final.status, pastedLineReachedTheShell: arrived,
      copyRequestStatus: copied?.status || "no-response", clipboardMatchesSyntheticSelection: copiedHash === sha(synthetic) };
  } catch (failure) {
    if (!failure.blocked) outcome = { passed: false, failure: String(failure.message).slice(0, 300) };
  } finally {
    if (owned.clip) await attempt("restore the user's clipboard", async () => {
      if (owned.clip.type) {
        await wl("wl-copy", ["--type", owned.clip.type], { input: await readFile(clipFile) });
        await sleep(300);
        assert.equal(sha(await wl("wl-paste", ["--no-newline", "--type", owned.clip.type], { binary: true })), owned.clip.hash, "clipboard not restored byte-for-byte");
      } else await wl("wl-copy", ["--clear"]);
      await rm(clipFile, { force: true });
    });
    await attempt("close owned windows", async () => {
      for (const item of (await rpc("DesktopWindowRpc.listWindows")).filter(window => window.appId === TERMINAL_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
    });
    await attempt("close the shell sessions this run created", async () => {
      if (!owned.baseline) return;
      for (const id of (await rpc("TerminalRpc.listSessions")).map(item => item.id)) if (!owned.baseline.includes(id)) await rpc("TerminalRpc.closeSession", { sessionId: id, endProgram: true });
      assert.deepEqual((await rpc("TerminalRpc.listSessions")).map(item => item.id).sort(), owned.baseline, "PTY sessions not restored");
    });
    if (owned.restore) await attempt("restore saved tab layout and selection", () => restoreBaseline(rpc, owned.restore));
    await rm(readyFile, { force: true });
    outcome.cleanedUp = problems.length === 0;
    if (problems.length) { outcome.cleanupProblems = problems; outcome.passed = false; outcome.clipboardRecoveryFile = clipFile; }
    process.exitCode = outcome.passed ? 0 : 1;
    const proven = outcome.passed === true && outcome.cleanedUp === true;
    process.stdout.write(`${JSON.stringify({ passed: outcome.passed, app: "terminal", mode: "human-paste", ...outcome, ...(proven ? { qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "cleanup"], jobs: ["paste-clipboard", "copy-selection"] } } : {}) })}\n`);
  }
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-terminal-live-"));
  const outcomes = [];
  const exactTargets = [];
  const extraWindows = [];   // Terminal windows this run caused through terminal.window.new, closed by exact id
  const covered = new Set();   // jobs that actually ran (a skipped phase is never claimed)
  const owned = [];
  const ownedIncarnations = new Map();   // windowInstanceId -> the incarnation captured when the owned window became ready; the close targets only that
  const sleepers = new Set();   // unique `sleep <n>` fixtures started by the close phase, reaped by exact verified pid at the end
  const restore = { settings: null, recoveryFile: null, baseline: null, layout: null };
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
  const ptyIds = async () => (await rpc("TerminalRpc.listSessions")).map(session => session.id).sort();
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };

  const plainText = output => output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");

  try {
    const start = startPreflight({ terminalWindows: (await listWindows()).filter(item => item.appId === TERMINAL_ID), terminalControllers: (await surfaces()).filter(item => item.appId === TERMINAL_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }

    // ---- record everything that must be restored, and persist it before the first mutation ---------------------------------------------
    restore.layout = await captureRestoreBaseline(rpc);
    restore.baseline = [...restore.layout.ids].sort();
    if (process.argv[3] === "tabs") {
      const guard = tabsBaselineGuard({ baseline: restore.baseline });
      outcomes.push({ id: "tabs.baseline", baselineSessions: Array.isArray(restore.baseline) ? restore.baseline.length : null });
      if (!guard.safe) { blocked = guard.problems; restore.baseline = null; throw Object.assign(new Error(`blocked: ${guard.problems.join("; ")}`), { code: "BLOCKED" }); }
    }
    restore.settings = await rpc("TerminalRpc.getSettings");
    assert.ok(restore.settings && typeof restore.settings === "object", "the Terminal settings must be readable to be restorable");
    restore.recoveryFile = `/var/tmp/appmage-terminal-live-recovery-${crypto.randomUUID()}.json`;
    await writeFile(restore.recoveryFile, JSON.stringify({ settings: restore.settings, baselineSessions: restore.baseline, layout: restore.layout }, null, 2), { mode: 0o600 });

    // ---- the owned window ------------------------------------------------------------------------------------------------------------
    const instance = `terminal-test-${crypto.randomUUID()}`;
    owned.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: TERMINAL_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 25000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === TERMINAL_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Terminal window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Terminal window must become operationally ready");
    exactTargets.push({ label: "terminal", ...target });   // the locked window, controller and generation this run drove
    const ownedWindow = (await listWindows()).find(item => item.appId === TERMINAL_ID && item.windowInstanceId === instance);
    ownedIncarnations.set(instance, ownedWindow?.nativeIncarnation ?? null);
    if (ownedWindow) exactTargets[exactTargets.length - 1].nativeIncarnation = ownedWindow.nativeIncarnation ?? null;
    async function command(id, value = {}) {
      const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
      const result = semanticResult(response, target, id);
      outcomes.push({ id, verified: result.verification });
      return result;
    }
    async function sharedTabCommand(id, value = {}) {
      const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
      assert.equal(response.ok, true);
      assert.equal(response.results?.length, 1);
      assert.equal(response.results[0].ok, true);
      const result = response.results?.[0]?.value;
      assert.equal(result?.after?.generation, target.generation, "STALE_TARGET: inherited tab command generation");
      assert.equal(result?.after?.controllerInstanceId, target.controllerInstanceId, "STALE_TARGET: inherited tab controller");
      assert.equal(result?.verification?.supported, true);
      assert.equal(result.verification.passed, true, `${id} must change actual shell-tab state`);
      return result.result;
    }
    const state = async () => (await command("app.state.read", { id: "terminal.state" })).data.value;
    async function batch(name, steps) {
      const file = path.join(scratch, `${name}.json`);
      await writeFile(file, JSON.stringify({ steps }));
      const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
      assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
      assert.equal(result.generation ?? target.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
      outcomes.push({ id: `human:${name}`, steps: result.results.length });
      return result.results.map(step => step.value);
    }
    async function diagnostic(name, code) {
      const file = path.join(scratch, `${name}.js`);
      await writeFile(file, code);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      if (!result?.results) return result;
      assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
      assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
      return result.results[0].value;
    }

    const initial = await state();
    assert.equal(initial.ready, true);
    assert.ok(!JSON.stringify(initial).match(/token|backlog/iu), "state must not expose stream tokens or output");
    const created = [];   // sessions this run asked for through commands or clicks

    // ---- `tabs` mode: the shared tab-strip bindings on owned sessions only (Search Tabs hotkey and button, Pin / Unpin Tab, Close Tabs
    // to Right, Close Other Tabs) through the rendered shell menus. Nothing else of the 14 jobs runs here.
    const tabsPhase = async () => {
      const run = Date.now().toString(36);
      const record = { steps: [], observations: {}, menus: {} };
      const titles = {};
      const sessionIds = async () => (await state()).sessions.map(item => item.id);
      for (const label of ["a", "b", "c"]) {
        const id = (await command("terminal.new-tab", {})).data.sessionId; created.push(id);
        titles[label] = `tabs-${label}-${run}`;
        await command("terminal.tab.rename", { sessionId: id, title: titles[label] });
        titles[`${label}Id`] = id;
      }
      const [A, B, C] = [titles.aId, titles.bId, titles.cId];
      const baseline = await sessionIds();
      assert.ok([A, B, C].every(id => baseline.includes(id)), "the owned tabs exist");
      const overlayHost = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
      const overlayTarget = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, overlayHost[key]]));
      const overlayState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(overlayTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.overlay.state", input: {} })]), overlayTarget, "app.state.read").data.value;
      assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup");
      const overlayEval = async (name, body) => {
        const file = path.join(scratch, `ov-${name}.js`);
        await writeFile(file, body);
        const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
        return result?.results ? result.results[0]?.value : result;
      };
      const closeHandle = async handle => {
        const current = await overlayState().catch(() => null);
        if (current?.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" }).catch(() => {});
      };
      const openMenu = async (opener, label, timeout = 8000) => {
        await opener();
        const st = await until(async () => { const current = await overlayState(); return ["context_menu", "app_shell_menu"].includes(current.activeComponent) && current.target?.requestId ? current : null; }, { timeout, message: `${label}: a menu opens on the overlay` });
        record.menus[label] = st.menu?.type ?? null;
        return { requestId: st.target.requestId, generation: st.target.generation };
      };
      const rowMatcher = (text, exact) => exact
        ? `(label(node) === ${JSON.stringify(text)} || (label(node).startsWith(${JSON.stringify(text)}) && /^(Ctrl|Alt|Shift|Meta)\\+/u.test(label(node).slice(${JSON.stringify(text)}.length))))`
        : `label(node).includes(${JSON.stringify(text)})`;
      const clickRow = (handle, text, { exact = true } = {}) => overlayEval(`row-${text.replace(/\W/gu, "")}`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
        const label = node => (node.textContent || '').trim();
        const nodes = [...new Set([...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')])].filter(node => node.isConnected && !node.disabled && ${rowMatcher(text, exact)});
        if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
        nodes[0].click(); return { clicked: true, text: label(nodes[0]).slice(0, 48) };`);
      const hotkey = (key, extra) => diagnostic(`hk-${key}`, `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ${Object.entries(extra).map(([name, value]) => `${name}: ${value}`).join(", ")}, bubbles: true, cancelable: true })); return { sent: true };`);
      const tabEl = id => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
      const contextOpen = id => () => diagnostic(`ctx-${id.slice(0, 6)}`, `const tab = document.querySelector(${JSON.stringify(tabEl(id))}); if (!tab) throw new Error('TAB_MISSING'); tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); return { opened: true };`);
      const viaMenu = async (opener, label, text, effect, options) => {
        const handle = await openMenu(opener, label);
        try { await clickRow(handle, text, options); } finally { await closeHandle(handle); }
        await until(effect, { timeout: 10000, message: `${label} ${text}: the rendered row had its effect` });
        await until(async () => (await overlayState()).activeComponent === null, { message: `${label} ${text}: no popup is left open` });
      };
      // 1. Search Tabs: the hotkey and the strip button each reach the shared selector and choose an exact owned session by its title
      for (const [how, opener, want] of [
        ["hotkey", () => hotkey("A", { ctrlKey: true, shiftKey: true }), A],
        ["button", () => diagnostic("tab-search-button", `const button = document.querySelector('.oas-search-tab-button'); if (!button) throw new Error('TAB_SEARCH_BUTTON_MISSING'); button.click(); return { clicked: true };`), C]
      ]) {
        await command("terminal.tab.select", { sessionId: B });
        const handle = await openMenu(opener, `tab-search-${how}`);
        record.observations[`tabSearch.${how}.rows`] = await overlayEval(`rows-${how}`, `return [...document.querySelectorAll('[data-command-id], .os-context-menu button')].map(node => (node.textContent || '').trim().slice(0, 40)).filter(Boolean).slice(0, 12);`);
        try { await clickRow(handle, titles[want === A ? "a" : "c"], { exact: false }); } finally { await closeHandle(handle); }
        await until(async () => (await state()).activeSessionId === want, { timeout: 8000, message: `Search Tabs (${how}) selected the exact owned session` });
        await until(async () => (await overlayState()).activeComponent === null, { message: "no popup is left open" });
        record.steps.push(`search-tabs-${how}`);
      }
      // 2. Pin Tab through the tab context menu; the pinned tab loses its close button and the menu then offers Unpin Tab
      const closeButtonCount = id => diagnostic(`close-btn-${id.slice(0, 6)}`, `const row = document.querySelector(${JSON.stringify(tabEl(id))})?.closest('.oas-tab-row'); return row ? row.querySelectorAll('.oas-tab-close').length : -1;`);
      assert.equal(await closeButtonCount(C), 1, "an unpinned tab shows its close button");
      await viaMenu(contextOpen(C), "tab-context-pin", "Pin Tab", async () => (await closeButtonCount(C)) === 0);
      record.steps.push("pin-tab");
      // 3. Close Tabs to Right of A: B closes (its PTY ends), the pinned C stays
      await viaMenu(contextOpen(A), "tab-context-right", "Close Tabs to Right", async () => { const ids = await sessionIds(); return !ids.includes(B) && ids.includes(C) && ids.includes(A); });
      await until(async () => !(await ptyIds()).includes(B), { timeout: 10000, message: "the closed tab's PTY ended" });
      record.steps.push("close-tabs-to-right-keeps-pinned");
      // 4. Close Other Tabs from A: every unpinned other tab closes, the pinned C stays; A is the only unpinned owned tab left
      await viaMenu(contextOpen(A), "tab-context-others", "Close Other Tabs", async () => { const ids = await sessionIds(); return ids.includes(A) && ids.includes(C) && ids.length === 2; });
      record.steps.push("close-other-tabs-keeps-pinned");
      record.observations.afterBulk = { sessions: (await sessionIds()).length, pinnedKept: (await sessionIds()).includes(C), ptyHasC: (await ptyIds()).includes(C) };
      // 5. Unpin Tab restores the close button
      await viaMenu(contextOpen(C), "tab-context-unpin", "Unpin Tab", async () => (await closeButtonCount(C)) === 1);
      record.steps.push("unpin-tab");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
      outcomes.push({ id: "tabs.bindings", ...record });
    };
    if (process.argv[3] === "tabs") await tabsPhase(); else {

    // ---- semantic commands -----------------------------------------------------------------------------------------------------------
    for (let index = 0; index < 2; index++) { const result = (await command("terminal.new-tab", {})).data; assert.ok(result.sessionId); created.push(result.sessionId); }
    covered.add("new-tab");
    covered.add("read-state");
    let now = await state();
    assert.ok(created.every(id => now.sessions.some(item => item.id === id)));
    const live = await ptyIds();
    assert.ok(created.every(id => live.includes(id)), "the PTYs exist in the owning service");
    const beforeShared = now.sessions.map(item => item.id);
    await sharedTabCommand("app.tab.new");
    const sharedCreated = (await state()).sessions.filter(item => !beforeShared.includes(item.id));
    assert.equal(sharedCreated.length, 1, "inherited add-tab creates exactly one shell");
    created.push(sharedCreated[0].id);
    assert.ok((await ptyIds()).includes(sharedCreated[0].id), "inherited shell exists in owning PTY service");
    covered.add("shared-new-tab");
    await sharedTabCommand("app.tab.select", created[0]);
    await until(async () => (await state()).activeSessionId === created[0], { message: "inherited tab selection to reach the panel" });
    covered.add("shared-select-tab");
    await command("terminal.tab.close", { sessionId: sharedCreated[0].id });
    await until(async () => !(await ptyIds()).includes(sharedCreated[0].id), { message: "owned inherited tab cleanup" });
    created.splice(created.indexOf(sharedCreated[0].id), 1);
    await command("terminal.tab.select", { sessionId: created[0] });
    assert.equal((await state()).activeSessionId, created[0]);
    await command("terminal.tab.select", { relative: "next" });
    assert.equal((await state()).activeSessionId, created[1]);
    covered.add("select-tab");
    await command("terminal.tab.rename", { sessionId: created[0], title: "contract-test" });
    now = await state();
    assert.equal(now.sessions.find(item => item.id === created[0]).title, "contract-test");
    assert.equal(now.sessions.find(item => item.id === created[0]).titleLocked, true);
    covered.add("rename-tab");
    await command("terminal.tab.reset-title", { sessionId: created[0] });
    assert.equal((await state()).sessions.find(item => item.id === created[0]).titleLocked, false);
    covered.add("reset-tab-title");
    // semantic close of one extra tab this run creates, verified in state and in the owning PTY service
    const extra = (await command("terminal.new-tab", {})).data.sessionId;
    created.push(extra);
    await command("terminal.tab.close", { sessionId: extra });
    assert.ok(!(await state()).sessions.some(item => item.id === extra), "the tab is gone from the window");
    await until(async () => !(await ptyIds()).includes(extra), { message: "the closed tab's PTY to be gone from the owning service" });
    created.splice(created.indexOf(extra), 1);
    covered.add("close-tab");
    // ---- foreground close (TASK-457): what a closed tab proves is reported in three separate scopes ----------------------------------
    // The jobs are `sleep <unique number>` typed into tabs this run created. Processes are found by exact argv and verified by
    // /proc (command line and owner) before anything is signalled; a surviving job is reaped by that exact pid at the end.
    const sleeperPids = async needle => {
      let listed = "";
      try { listed = (await exec("pgrep", ["-f", `^sleep ${needle}$`])).stdout; } catch { return []; }
      const found = [];
      for (const pid of listed.split("\n").filter(Boolean).map(Number)) {
        try {
          const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
          const status = await readFile(`/proc/${pid}/status`, "utf8");
          const owner = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
          if (cmdline.length === 2 && cmdline[0] === "sleep" && cmdline[1] === String(needle) && owner === Number(uid)) found.push(pid);
        } catch { /* gone between pgrep and /proc */ }
      }
      return found;
    };
    const newNeedle = () => { const needle = String(20000 + Math.floor(Math.random() * 40000)); sleepers.add(needle); return needle; };
    const closePhase = async (label, typed, needle) => {
      const tab = (await command("terminal.new-tab", {})).data.sessionId;
      created.push(tab);
      await sleep(500);
      const admitted = await rpc("TerminalRpc.writeInput", { sessionId: tab, data: typed });
      assert.equal(admitted.accepted, true);
      const before = await until(async () => { const pids = await sleeperPids(needle); return pids.length === 1 ? pids : null; }, { timeout: 10000, message: `${label}: the foreground job to start` });
      // Closing ends the program, so it is refused until the caller says that the person wants that.
      await assert.rejects(command("terminal.tab.close", { sessionId: tab }), /PROGRAM_RUNNING|still running/u, `${label}: closing without a word about the program is refused`);
      assert.deepEqual(await sleeperPids(needle), before, `${label}: the refused close ended nothing`);
      const closed = await command("terminal.tab.close", { sessionId: tab, endProgram: true });
      created.splice(created.indexOf(tab), 1);
      assert.ok(!(await state()).sessions.some(item => item.id === tab), `${label}: the tab is gone from the window`);
      await until(async () => !(await ptyIds()).includes(tab), { message: `${label}: the PTY session to be gone` });
      assert.equal(closed.data.descendants, "not-verified", `${label}: descendants are never claimed`);
      return { before, closed: closed.data };
    };
    // default signal handling: the foreground job ends with the hangup and the shell exit is confirmed by the helper
    const defaultNeedle = newNeedle();
    const defaultClose = await closePhase("default job", `sleep ${defaultNeedle}\n`, defaultNeedle);
    assert.equal(defaultClose.closed.shell.state, "exited", "the helper confirmed its shell exited");
    await until(async () => (await sleeperPids(defaultNeedle)).length === 0, { timeout: 8000, message: "the default-disposition foreground job to end with the hangup" });
    // a hangup-ignoring job survives its closed tab: valid nohup behavior, not a failure, and the tab is still closed
    const survivorNeedle = newNeedle();
    const survivorClose = await closePhase("hangup-ignoring job", `(trap '' HUP; exec sleep ${survivorNeedle})\n`, survivorNeedle);
    assert.ok(["exited", "unknown", "still-running"].includes(survivorClose.closed.shell.state), "the shell scope is one of the three explicit states");
    await sleep(800);
    const survivors = await sleeperPids(survivorNeedle);
    assert.deepEqual(survivors, survivorClose.before, "the hangup-ignoring job is the exact same process and was not killed by the close");
    outcomes.push({ id: "foreground-close", defaultShell: defaultClose.closed.shell, survivorShell: survivorClose.closed.shell, survivorPid: survivors[0] });
    await rejects(command("terminal.tab.rename", { sessionId: created[0], title: "" }), /INVALID_COMMAND_INPUT/u, "empty title");
    await rejects(command("terminal.tab.close", { sessionId: "no-such-session" }), /TARGET_NOT_FOUND|CONTROL_NOT_ACTIONABLE/u, "unknown session");
    await rejects(command("terminal.new-tab", { profile: "no-such-profile" }), /INVALID_COMMAND_INPUT|TARGET_NOT_FOUND|CONTROL_NOT_ACTIONABLE/u, "unknown profile");

    // ---- new window: the command cannot verify the new window, so the script observes it in the window list and closes it by exact id ----
    const windowsBefore = (await listWindows()).filter(item => item.appId === TERMINAL_ID).map(item => item.id);
    await command("terminal.window.new", {});
    const spawned = await until(async () => (await listWindows()).find(item => item.appId === TERMINAL_ID && !windowsBefore.includes(item.id)), { timeout: 15000, message: "a second Terminal window to appear" });
    extraWindows.push(spawned.id);
    covered.add("new-window");

    // ---- owned PTY round trip: admission is not success, so the result is read back from the shell's own output and the xterm buffer ----
    await command("terminal.tab.select", { sessionId: created[1] });
    const marker = `live-${crypto.randomUUID().slice(0, 8)}`;
    const answer = `42-${marker}`;
    const admitted = await rpc("TerminalRpc.writeInput", { sessionId: created[1], data: `echo $((40+2))-${marker}\n` });
    assert.equal(admitted.accepted, true);
    const plain = output => output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
    let lastOutput = "";
    const snapshot = await until(async () => {
      lastOutput = (await rpc("TerminalRpc.readOutputSnapshot", { sessionId: created[1], maxBytes: 4096 })).output;
      return plain(lastOutput).split(/\r?\n/u).some(line => line.trim() === answer || line.trim().endsWith(` ${answer}`)) ? lastOutput : null;
    }, { timeout: 10000, message: "the shell to print the computed marker on its own line" }).catch(error => { throw new Error(`${error.message}; last output (sanitised, ${lastOutput.length} bytes): ${JSON.stringify(plain(lastOutput).slice(-300))}`); });
    assert.ok(snapshot.includes(answer));
    await command("terminal.find.set-open", { open: true });
    assert.equal((await state()).searchOpen, true);
    covered.add("find-open");
    const hit = (await command("terminal.find", { query: answer })).data;
    assert.equal(hit.found, true, "the xterm buffer the user sees contains the shell's answer");
    const miss = (await command("terminal.find", { query: "contract-no-such-text-xyz" })).data;
    assert.equal(miss.found, false);
    covered.add("find-text");
    await command("terminal.find.set-open", { open: false });
    assert.equal((await state()).searchOpen, false);
    await command("terminal.scrollback.clear", {});
    covered.add("clear-scrollback");

    // ---- tab search, reorder, confirmed shell input, clipboard approval requests ------------------------------------------------------
    const stateOf = async (id, input = {}) => (await command("app.state.read", { id, input })).data.value;
    const listed = await stateOf("terminal.tabs", {});
    assert.ok(created.every(id => listed.matches.some(item => item.id === id)), "tab search lists the owned tabs");
    assert.ok(!JSON.stringify(listed).includes(marker), "tab search never returns shell output");
    await command("terminal.tab.rename", { sessionId: created[1], title: `Searchable ${marker}` });
    assert.deepEqual((await stateOf("terminal.tabs", { query: `searchable ${marker}`.toUpperCase() })).matches.map(item => item.id), [created[1]], "case-insensitive title match");
    await command("terminal.tab.reset-title", { sessionId: created[1] });
    covered.add("search-tabs");
    const orderBefore = (await state()).sessions.map(item => item.id);
    await command("terminal.tab.move", { sessionId: orderBefore.at(-1), index: 0 });
    const orderAfter = (await state()).sessions.map(item => item.id);
    assert.deepEqual(orderAfter, [orderBefore.at(-1), ...orderBefore.slice(0, -1)], "the tab moved to the front");
    const stripOrder = await diagnostic("strip-order", `return [...document.querySelectorAll('.oas-tab-row')].map(row => row.dataset.tabId);`);
    assert.deepEqual(stripOrder.slice(0, orderAfter.length), orderAfter, "the visible tab strip shows the same order");
    await rejects(command("terminal.tab.move", { sessionId: orderAfter[0], index: 99 }), /INVALID_COMMAND_INPUT/u, "out-of-range index");
    covered.add("reorder-tabs");
    // confirmed shell input into a session this run owns: harmless arithmetic, the answer read back through the existing owned read path
    await command("terminal.tab.select", { sessionId: created[1] });
    await rejects(command("terminal.input.send", { sessionId: created[1], text: "echo should-not-run", confirm: false }), /CONTROL_NOT_ACTIONABLE/u, "input without confirmation");
    await rejects(command("terminal.input.send", { sessionId: created[1], text: "x\u001b[31m", confirm: true }), /INVALID_COMMAND_INPUT/u, "control characters");
    const sendMarker = `send-${crypto.randomUUID().slice(0, 8)}`;
    const sent = (await command("terminal.input.send", { sessionId: created[1], text: `echo $((6*7))-${sendMarker}`, enter: true, confirm: true })).data;
    assert.equal(sent.accepted, true);
    assert.ok(!JSON.stringify(sent).includes(sendMarker), "the result never echoes the input");
    await until(async () => plain((await rpc("TerminalRpc.readOutputSnapshot", { sessionId: created[1], maxBytes: 4096 })).output).split(/\r?\n/u).some(line => line.trim() === `42-${sendMarker}` || line.trim().endsWith(` 42-${sendMarker}`)), { timeout: 10000, message: "the shell to print the computed marker sent through terminal.input.send" });
    covered.add("type-shell-input");
    // clipboard approval requests: the user decides in the window. A synthetic click carries no browser user activation, so an Allow may be
    // refused by the platform and must then be reported failed; completion is claimed only when the clipboard action really ran.
    const requestOf = async () => (await stateOf("terminal.request", {})).request;
    const waitRequest = async (statuses, message) => until(async () => { const current = await requestOf(); return statuses.includes(current?.status) ? current : null; }, { timeout: 20000, interval: 300, message });
    await command("terminal.find.set-open", { open: true });
    assert.equal((await command("terminal.find", { query: `42-${sendMarker}` })).data.found, true);   // selects text so there is something to copy
    await command("terminal.find.set-open", { open: false });
    await command("terminal.selection.copy.request", {});
    await until(async () => (await requestOf())?.promptOpen, { message: "the copy approval prompt" });
    assert.equal((await requestOf()).status, "awaiting-human");
    await batch("copy-deny", [{ action: "click", selector: ".ota-approval .ota-deny" }]);
    assert.equal((await waitRequest(["cancelled", "completed", "failed"], "the denied copy request")).status, "cancelled");
    await command("terminal.selection.copy.request", {});
    await until(async () => (await requestOf())?.promptOpen, { message: "the copy approval prompt again" });
    await batch("copy-allow", [{ action: "click", selector: ".ota-approval .ota-allow" }]);
    const copyEnd = await waitRequest(["completed", "failed"], "the allowed copy request to end");
    if (copyEnd.status === "completed") covered.add("copy-selection");
    else outcomes.push({ id: "copy-refused-by-platform-reported-failed", reason: String(copyEnd.message).slice(0, 120) });
    // paste feeds the user's clipboard to a shell, so the automated run only proves the prompt and the denial; a positive paste needs the human-assisted mode
    await command("terminal.clipboard.paste.request", {});
    await until(async () => (await requestOf())?.promptOpen, { message: "the paste approval prompt" });
    await batch("paste-deny", [{ action: "click", selector: ".ota-approval .ota-deny" }]);
    assert.equal((await waitRequest(["cancelled", "completed", "failed"], "the denied paste request")).status, "cancelled");
    const afterPaste = plain((await rpc("TerminalRpc.readOutputSnapshot", { sessionId: created[1], maxBytes: 8192 })).output);
    assert.ok(afterPaste.includes(`42-${sendMarker}`), "the shell output is intact after the denied paste");
    outcomes.push({ id: "paste-denied-nothing-pasted-positive-paste-needs-human-assisted-mode" });

    // ---- settings round trip, verified against the owning RPC and restored below ------------------------------------------------------
    const flip = restore.settings.tabsOrientation === "vertical" ? "horizontal" : "vertical";
    await command("terminal.settings.set", { tabsOrientation: flip });
    assert.equal((await state()).settings.tabsOrientation, flip);
    assert.equal((await rpc("TerminalRpc.getSettings")).tabsOrientation, flip, "owning RPC must agree");
    covered.add("change-settings");
    // ---- text size: a step, kept for the profile of the tab by the owning service, and back -----------------------------------------
    const zoomState = await state(), zoomProfile = zoomState.sessions.find(item => item.active)?.profile;
    assert.ok(zoomProfile, "the active tab has a profile");
    const steps = async () => (await rpc("TerminalRpc.getSettings")).textZoom?.[zoomProfile] || 0;
    const normal = (await command("terminal.zoom", { direction: "reset" })).data.fontSize;
    const larger = (await command("terminal.zoom", { direction: "in" })).data.fontSize;
    assert.ok(larger > normal, "one step in is larger");
    await until(async () => (await steps()) === 1, { message: "the service to keep the larger size" });
    assert.equal((await command("terminal.zoom", { direction: "out" })).data.fontSize, normal);
    await until(async () => (await steps()) === 0, { message: "the service to keep the normal size" });
    covered.add("zoom");
    await rejects(command("terminal.settings.set", { renderer: "crt" }), /INVALID_COMMAND_INPUT/u, "unknown renderer");

    // ---- human parity: real clicks on the tab strip, read back from state AND the PTY service ------------------------------------------
    const beforeClick = await ptyIds();
    await batch("add-tab-click", [{ action: "click", selector: CONTROLS.addTab }]);
    // The add button opens a menu: a local terminal, one in a Box, or the Boxes view.
    const localRow = '.os-context-menu .menu-item:has([data-i18n="Local terminal"])';
    const chosenFile = path.join(scratch, "add-tab-menu.json");
    await writeFile(chosenFile, JSON.stringify({ steps: [{ action: "wait", selector: localRow, state: "visible", timeoutMs: 8000 }, { action: "click", selector: localRow }] }));
    const chosen = await cli(["ui", "batch", chosenFile, "--surface", "shell:system_overlay"], { allowFailure: true });
    assert.equal(chosen.ok, true, `the add button's menu offers a local terminal: ${JSON.stringify(chosen.results?.filter(step => !step.ok))}`);
    const humanTab = await until(async () => (await state()).sessions.find(item => !created.includes(item.id) && !initial.sessions.some(known => known.id === item.id))?.id, { message: "the add button to open a new tab" });
    created.push(humanTab);
    assert.equal((await ptyIds()).length, beforeClick.length + 1, "the owning service created exactly one more PTY");
    await batch("tab-click", [{ action: "click", selector: tabSelector(created[0]) }]);
    await until(async () => (await state()).activeSessionId === created[0], { message: "a tab click to select that tab" });
    await batch("tab-close-click", [{ action: "click", selector: tabCloseSelector(humanTab) }]);
    await until(async () => !(await state()).sessions.some(item => item.id === humanTab), { message: "the tab's close button to close the tab" });
    await until(async () => !(await ptyIds()).includes(humanTab), { message: "the PTY of the closed tab to be gone from the owning service" });
    created.splice(created.indexOf(humanTab), 1);
    // ---- human typing: the same input event path the browser uses (an insertText edit on xterm's own focused helper textarea, then Enter) ----
    // The result is read from the shell's own output, not from the page. Only the active, visible terminal's textarea is used.
    await command("terminal.tab.select", { sessionId: created[0] });
    const typed = `typed-${crypto.randomUUID().slice(0, 8)}`;
    const typedAnswer = `55-${typed}`;
    const focusAndType = text => `
      const areas = [...document.querySelectorAll('.xterm-helper-textarea')].filter(area => area.closest('.xterm')?.offsetParent !== null);
      if (areas.length !== 1) return { ok: false, visibleTextareas: areas.length };
      areas[0].focus();
      const accepted = document.execCommand('insertText', false, ${JSON.stringify(text)});
      return { ok: true, accepted, active: document.activeElement === areas[0] };`;
    const typedInto = await diagnostic("type-xterm", focusAndType(`echo $((50+5))-${typed}`));
    assert.equal(typedInto.ok, true, `exactly one visible xterm textarea is required: ${JSON.stringify(typedInto)}`);
    const tailOf = async () => plainText((await rpc("TerminalRpc.readOutputSnapshot", { sessionId: created[0], maxBytes: 4096 })).output);
    // 1. the typed characters themselves must arrive (the shell echoes them) before Enter is pressed: this separates "typing reached the PTY" from "Enter ran it"
    await until(async () => (await tailOf()).includes(`echo $((50+5))-${typed}`), { timeout: 8000, message: `the typed characters to be echoed by the shell (insertText result ${JSON.stringify(typedInto)})` });
    // Use the production shared key operation, not a private event workaround.
    await batch("xterm-enter", [{ action: "key", selector: ".xterm-helper-textarea", key: "Enter", code: "Enter" }]);
    const typedOutput = await until(async () => { const output = await tailOf(); return output.split(/\r?\n/u).some(line => line.trim() === typedAnswer || line.trim().endsWith(` ${typedAnswer}`)) ? output : null; }, { timeout: 10000, message: `the shell to answer ${typedAnswer} after Enter` });
    const typedVia = "execCommand insertText on the focused xterm textarea (echo observed) + os-cfg ui key Enter (answer observed)";
    assert.ok(typedOutput.length > 0);
    outcomes.push({ id: "human-xterm-typing-reached-the-shell", via: typedVia, session: created[0] });

    // ---- renderer switching: the requested and the ACTIVE renderer come from the terminal state (TASK-331); a fallback must be explained ----
    // the journal keeps only the latest 128 notifications, so events are read from a cursor taken now, never from zero
    const eventCursor = (await command("app.events.read", { limit: 1 })).data.sequence;
    assert.ok(Number.isInteger(eventCursor), "the event journal reports its current sequence");
    const rendererSeen = {};
    for (const renderer of ["dom", "webgl", "auto"]) {
      await command("terminal.settings.set", { renderer });
      assert.equal((await rpc("TerminalRpc.getSettings")).renderer, renderer, "owning RPC must agree");
      const reported = (await state()).renderer;
      rendererSeen[renderer] = reported;
      assert.equal(reported?.requested, renderer, "the state reports the requested renderer");
      if (renderer === "dom") assert.equal(reported.active, "dom", "renderer=dom must be active on the open terminal");
      else assert.ok(reported.active === "webgl" || (reported.active === "dom" && typeof reported.fallback === "string" && reported.fallback.length > 0), "webgl/auto must be active, or fall back with a stated reason");
    }
    const webglActive = rendererSeen.webgl.active === "webgl";
    outcomes.push({ id: "renderer-switch", seen: rendererSeen, proven: true,
      note: webglActive ? "dom and webgl were each the active renderer on the open terminal" : "dom was active; webgl fell back on this machine with the reason stated, so only the fallback (not hardware WebGL rendering) is proven" });
    await command("terminal.settings.set", { renderer: restore.settings.renderer });
    const events = await command("app.events.read", { after: eventCursor });
    assert.equal(events.data.gap, false, "no notification was lost between the cursor and now");
    assert.ok(events.data.events.some(event => event.stateId === "terminal.state"), `no terminal.state event was delivered after the cursor; got ${JSON.stringify((events.data.events || []).slice(-6))}`);
    void diagnostic;
    }
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    // the window first (its tabs detach), then every session this run caused, by exact id; the final list must equal the baseline
    await attempt("close Terminal windows opened by terminal.window.new", async () => {
      for (const id of extraWindows) await rpc("DesktopWindowRpc.performAction", { id, action: "close" }).catch(() => {});
      await until(async () => !(await listWindows()).some(item => extraWindows.includes(item.id)), { timeout: 10000, message: "the windows opened by terminal.window.new to disappear" });
    });
    await attempt("close owned Terminal windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === TERMINAL_ID && owned.includes(window.windowInstanceId))) {
        const captured = ownedIncarnations.get(item.windowInstanceId);
        // never retarget a replacement window: a changed incarnation is a reported problem, not a close
        if (captured && item.nativeIncarnation !== captured) throw new Error(`the owned window ${item.windowInstanceId} changed incarnation; not closed`);
        await rpc("DesktopWindowRpc.performAction", { id: item.id, ...(captured ? { expectedIncarnation: captured } : {}), action: "close" });
      }
      await until(async () => !(await listWindows()).some(item => item.appId === TERMINAL_ID && owned.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Terminal windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === TERMINAL_ID), { timeout: 10000, message: "the owned Terminal controller to disconnect" });
    });
    await attempt("reap foreground-close fixtures by exact verified pid", async () => {
      for (const needle of sleepers) {
        let listed = "";
        try { listed = (await exec("pgrep", ["-f", `^sleep ${needle}$`])).stdout; } catch { continue; }
        for (const pid of listed.split("\n").filter(Boolean).map(Number)) {
          const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0").filter(Boolean);
          const owner = Number(/^Uid:\s+(\d+)/mu.exec(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))?.[1]);
          if (cmdline.length === 2 && cmdline[0] === "sleep" && cmdline[1] === needle && owner === Number(uid)) process.kill(pid, "SIGKILL");
        }
        await until(async () => { try { return (await exec("pgrep", ["-f", `^sleep ${needle}$`])).stdout.trim() === "" ? true : null; } catch { return true; } }, { timeout: 5000, message: `the fixture sleep ${needle} to be gone` });
      }
    });
    if (restore.baseline) {
      await attempt("close PTY sessions created by this run", async () => {
        for (const id of await ptyIds()) if (!restore.baseline.includes(id)) await rpc("TerminalRpc.closeSession", { sessionId: id, endProgram: true });
        const final = await until(async () => { const ids = await ptyIds(); return JSON.stringify(ids) === JSON.stringify(restore.baseline) ? ids : null; }, { timeout: 10000, message: "the PTY list to equal the recorded baseline" });
        assert.deepEqual(final, restore.baseline);
      });
    }
    if (restore.settings) {
      await attempt("restore Terminal settings", async () => {
        await restoreSettings(rpc, restore.settings);
        assert.deepEqual(await rpc("TerminalRpc.getSettings"), restore.settings, "settings not restored exactly");
      });
    }
    if (restore.layout) await attempt("restore saved tab layout and selection", () => restoreBaseline(rpc, restore.layout));
    if (restore.recoveryFile && problems.length === 0) await attempt("discard recovery snapshot", async () => { await rm(restore.recoveryFile, { force: true }); restore.recoveryFile = null; });
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, recoveryFile: restore.recoveryFile, restoreHint: restore.recoveryFile ? "the original Terminal settings and PTY baseline are in recoveryFile (JSON); restore with TerminalRpc.saveSettings" : null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, stack: String(failed.stack || "").split("\n").slice(1, 3).join(" | "), lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      // only jobs that genuinely ran are qualified; the rest (the copy and paste approvals) are listed as pending, never claimed
      const qualifiedJobs = JOBS.filter(job => covered.has(job));
      const pendingApprovalJobs = JOBS.filter(job => !covered.has(job));
      if (process.argv[3] === "tabs") {
        // audit scope only: the narrow tabs scenario proves shared tab-strip bindings on owned sessions and qualifies NO job, so it
        // carries no qualification envelope and no job lists (the full run alone emits those)
        process.stdout.write(`${JSON.stringify({ passed: true, app: "terminal", mode: "tabs", scope: "audit", exactTargets, outcomes })}\n`);
      } else {
        process.stdout.write(`${JSON.stringify({ passed: true, app: "terminal", exactTargets, qualifiedJobs, pendingApprovalJobs, outcomes, qualification: { cleanup: true, exactTarget: true, gates: [...GATES], jobs: qualifiedJobs } })}\n`);
      }
    }
  }
}

/**
 * Restore + profile phase (`bun terminal-live-contract.mjs <uid> restore`). Exclusive and destructive-by-design in exactly one way:
 * it restarts the user's session server, which ends every PTY of that user, so it refuses to start unless the user has NO Terminal
 * window, NO Terminal controller and NO PTY session at all. Everything it creates is its own: three sessions with distinct profiles
 * (default/bash and the POSIX sh profile), titles and a saved order and selected tab, then a real `user-session-server@<uid>`
 * restart, then an owned Terminal window that must restore exactly that set (restoreKeys, order, selected tab, profile and shell
 * per tab) through the production restore path. Settings and the saved restore file are restored/compared at the end.
 */
async function restoreMain() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const outcomes = [];
  const owned = [];
  const restore = { settings: null, recoveryFile: null, restoreState: null };
  let blocked = null;
  let failed = null;
  const created = [];
  async function cli(args) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || cause.message || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 5000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let value = null;
      try { value = await check(); } catch (error) { if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}: ${error.message}`); }
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const sessions = () => rpc("TerminalRpc.listSessions");
  try {
    const start = startPreflight({ terminalWindows: (await listWindows()).filter(item => item.appId === TERMINAL_ID), terminalControllers: (await surfaces()).filter(item => item.appId === TERMINAL_ID) });
    const existing = await sessions();
    if (existing.length > 0) start.problems.push(`PTY_SESSIONS_EXIST: ${existing.length} terminal session(s) belong to the user; a restart would end them`);
    if (!start.safe || existing.length > 0) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }

    restore.settings = await rpc("TerminalRpc.getSettings");
    restore.restoreState = await rpc("TerminalRpc.getRestoreState");
    restore.recoveryFile = `/var/tmp/appmage-terminal-restore-recovery-${crypto.randomUUID()}.json`;
    await writeFile(restore.recoveryFile, JSON.stringify({ settings: restore.settings, restoreState: restore.restoreState }, null, 2), { mode: 0o600 });
    const profiles = await rpc("TerminalRpc.listProfiles");
    const byId = Object.fromEntries(profiles.map(item => [item.id, item]));
    assert.ok(byId.default && byId.sh && byId.bash, "the default, bash and sh profiles exist on this image");
    assert.notEqual(byId.sh.shell, byId.default.shell, "the sh profile uses a different shell binary than the default");

    await rpc("TerminalRpc.saveSettings", { restoreLastSession: true, closeBehavior: "keep-until-logout", defaultProfile: "default" });
    assert.equal((await rpc("TerminalRpc.getSettings")).restoreLastSession, true);

    // three sessions, distinct profile + title, then a saved order and selected tab that differ from creation order
    const run = crypto.randomUUID().slice(0, 8);
    const plan = [["A", "default"], ["B", "sh"], ["C", "bash"]];
    const made = {};
    for (const [label, profile] of plan) {
      const session = await rpc("TerminalRpc.createSession", { profile, title: `restore-${label}-${run}` });
      created.push(session.id);
      await rpc("TerminalRpc.setSessionTitle", { sessionId: session.id, title: `restore-${label}-${run}`, locked: true });
      made[label] = { ...session, label, profile };
      assert.equal(session.profile, profile, `session ${label} uses profile ${profile}`);
      assert.equal(session.shell, byId[profile].shell, `session ${label} runs the profile's shell`);
    }
    const order = ["C", "A", "B"];
    const saved = await rpc("TerminalRpc.saveRestoreOrder", { sessionIds: order.map(label => made[label].id), activeSessionId: made.A.id });
    assert.deepEqual(saved.sessionIds, order.map(label => made[label].id));
    const before = await rpc("TerminalRpc.getRestoreState");
    assert.deepEqual(before.sessions.map(item => item.restoreKey), order.map(label => made[label].restoreKey), "saved descriptors follow the saved order");
    assert.equal(before.activeRestoreKey, made.A.restoreKey, "the selected tab is saved by identity");
    assert.deepEqual(before.sessions.map(item => item.profile), order.map(label => made[label].profile));
    outcomes.push({ id: "restore-saved", keys: order.length });

    // the real restart: the user's session server, then the desktop shell that depends on its connection (as sync does)
    const userName = (await exec("getent", ["passwd", uid])).stdout.split(":")[0];
    await exec("systemctl", ["restart", `user-session-server@${uid}.service`], { timeout: 60000 });
    await exec("timeout", ["20", "systemctl", "--user", "-M", `${userName}@`, "restart", "appmage-desktop-shell.service"], { timeout: 40000 }).catch(() => {});
    const after = await until(async () => rpc("TerminalRpc.getRestoreState"), { timeout: 90000, interval: 500, message: "the restarted session server to answer" });
    assert.deepEqual((await sessions()).length, 0, "the restart ended every PTY: nothing is live before the restore");
    assert.deepEqual(after.sessions.map(item => item.restoreKey), before.sessions.map(item => item.restoreKey), "the saved restore state survived the restart in the same order");
    assert.equal(after.activeRestoreKey, before.activeRestoreKey, "and with the same selected tab");
    outcomes.push({ id: "server-restarted" });
    // the desktop shell was restarted too: only launch once its own surfaces are ready again, or the launch is lost mid-restart
    await until(async () => (await surfaces()).some(item => item.surface === "desktop" && item.readinessPhase === "ready"), { timeout: 60000, interval: 500, message: "the restarted desktop shell to be ready" });

    // an owned window restores the set through the production path
    const instance = `terminal-restore-${crypto.randomUUID()}`;
    owned.push(instance);
    let target = null;
    for (let attempt = 0; attempt < 2 && !target; attempt++) {
      // a launch that raced the shell's own start is repeated once for the same owned instance id, never a second window
      // the default startup intent: only a non-"new" launch takes the restore path (a "new" window deliberately opens one fresh tab)
      await rpc("DesktopAppRegistryRpc.launchApp", { id: TERMINAL_ID, windowInstanceId: instance });
      await until(async () => {
        const matches = (await surfaces()).filter(item => item.appId === TERMINAL_ID && item.windowInstanceId === instance);
        assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Terminal window");
        if (matches[0]?.readinessPhase !== "ready") return null;
        target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
        return target;
      }, { timeout: 20000, interval: 200, message: "the owned Terminal window to become ready" }).catch(error => { if (attempt === 1) throw error; });
    }
    const command = async (id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
    const stateOf = async () => (await command("app.state.read", { id: "terminal.state", input: {} })).data.value;
    let lastState = null;
    const restored = await until(async () => { lastState = await stateOf(); return lastState.sessions.length === order.length ? lastState : null; }, { timeout: 30000, interval: 300, message: "the window to restore three tabs" })
      .catch(error => { throw new Error(`${error.message}; last state: ${JSON.stringify({ sessions: lastState?.sessions?.map(item => ({ title: item.title, profile: item.profile })), settings: lastState?.settings })}`); });
    for (const [index, label] of order.entries()) {
      assert.equal(restored.sessions[index].title, `restore-${label}-${run}`, `tab ${index} is session ${label} in the saved order`);
      assert.equal(restored.sessions[index].profile, made[label].profile, `tab ${index} kept its profile`);
    }
    assert.equal(restored.sessions.find(item => item.id === restored.activeSessionId).title, `restore-A-${run}`, "the saved selected tab is the active one");
    const live = await sessions();
    assert.deepEqual(live.map(item => item.restoreKey).sort(), order.map(label => made[label].restoreKey).sort(), "the restored sessions carry the original restore identities");
    assert.ok(live.every(item => !created.includes(item.id)), "restored sessions have fresh access ids, never the old ones");
    for (const item of live) {
      const label = order.find(l => made[l].restoreKey === item.restoreKey);
      assert.equal(item.shell, byId[made[label].profile].shell, `restored ${label} runs its profile's shell`);
      created.push(item.id);
    }
    outcomes.push({ id: "restored", tabs: restored.sessions.length, activeTitleOk: true });

    // profile-bound new tab and the default profile setting
    const sh = (await command("terminal.new-tab", { profile: "sh" })).data;
    created.push(sh.sessionId);
    assert.equal(sh.profile, "sh");
    assert.equal((await sessions()).find(item => item.id === sh.sessionId).shell, byId.sh.shell);
    await command("terminal.settings.set", { defaultProfile: "sh" });
    const dflt = (await command("terminal.new-tab", {})).data;
    created.push(dflt.sessionId);
    assert.equal(dflt.profile, "sh", "a tab without an explicit profile uses the new default profile");
    await command("terminal.settings.set", { defaultProfile: "default" });
    outcomes.push({ id: "profiles", checked: ["sh", "default-profile-setting"] });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    await attempt("close owned Terminal windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === TERMINAL_ID && owned.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === TERMINAL_ID && owned.includes(item.windowInstanceId)), { timeout: 15000, message: "owned Terminal windows to disappear" });
    });
    await attempt("close every PTY this run caused", async () => {
      for (const item of await sessions()) await rpc("TerminalRpc.closeSession", { sessionId: item.id, endProgram: true });
      await until(async () => (await sessions()).length === 0, { timeout: 15000, message: "the PTY list to be empty again" });
    });
    if (restore.settings) {
      await attempt("restore Terminal settings", async () => {
        await restoreSettings(rpc, restore.settings);
        assert.deepEqual(await rpc("TerminalRpc.getSettings"), restore.settings, "settings not restored exactly");
      });
    }
    if (restore.restoreState) {
      await attempt("saved restore state is back to its recorded value", async () => {
        // sessions that never existed after the restart leave their saved descriptors behind; with an empty recorded state the
        // service's own order API rewrites the file empty, nothing else is touched
        if (restore.restoreState.sessions.length === 0) {
          const current = await rpc("TerminalRpc.getRestoreState");
          if (current.sessions.length > 0 && (await sessions()).length === 0) await rpc("TerminalRpc.saveRestoreOrder", { sessionIds: [], activeSessionId: null });
        }
        const now = await rpc("TerminalRpc.getRestoreState");
        assert.deepEqual(now.sessions.map(item => item.restoreKey), restore.restoreState.sessions.map(item => item.restoreKey), "the saved restore descriptors were not left behind");
      });
    }
    if (restore.recoveryFile && problems.length === 0) await attempt("discard recovery snapshot", async () => { await rm(restore.recoveryFile, { force: true }); restore.recoveryFile = null; });
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, recoveryFile: restore.recoveryFile })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ passed: true, app: "terminal", phase: "restore", outcomes })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { if (process.argv[3] === "human-paste") await humanPaste(process.argv[2]); else if (process.argv[3] === "restore") await restoreMain(); else await main(); }
