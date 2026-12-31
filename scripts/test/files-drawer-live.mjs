// Live proof of the Files embedded terminal drawer lifecycle (TASK-499/500/501). Invoked by `just test-files-live <instance> <uid> drawer`.
// Owns ONE Files window it launches itself: it refuses to run when a Files window already exists, because that window would be a borrowed
// user window whose lifetime this script must never end. No shell input is sent and no unrelated window or PTY session is touched.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const uid = process.argv[2];
if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
const APP = "org.appmage.Files";
async function cli(args) {
  try { const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }); return JSON.parse(stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || cause.stderr || "os-cfg operation failed"), { code: step?.code || result?.code });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (check, label, timeout = 20000) => {
  for (const until = Date.now() + timeout; Date.now() < until;) { const value = await check(); if (value) return value; await sleep(200); }
  assert.fail(`timed out: ${label}`);
};
const windows = async () => (await rpc("DesktopWindowRpc.listWindows", {})).map(item => ({ id: item.id, appId: item.appId, windowInstanceId: item.windowInstanceId, nativeIncarnation: item.nativeIncarnation }));
const sessions = async () => (await rpc("TerminalRpc.listSessions", {})).map(item => ({ id: String(item.id), exited: item.exited === true }));
const record = { windowsBefore: null, sessionsBefore: null };
// The ONLY termination authority: exact session ids read from the owned Files window's own panel. A difference between the session
// lists before and after is an assertion, never a reason to close anything (a concurrent user shell would also appear there).
async function panelSessionIds(controllerInstanceId) {
  const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const dir = await mkdtemp(`${os.tmpdir()}/appmage-drawer-ids-`);
  try {
    const file = `${dir}/ids.js`;
    await writeFile(file, `const instances = app.layoutEngine?.componentManager?.componentInstances;
      const list = instances instanceof Map ? [...instances.values()] : Object.values(instances || {});
      const comps = list.filter(item => item?.constructor?.name === "OsFileManagerApp");
      if (comps.length !== 1) return null;
      const sessions = comps[0].terminalPanel?.sessions;
      return Array.isArray(sessions) ? sessions.map(item => String(item.id)) : [];`);
    const result = await cli(["ui", "eval", file, "--surface", controllerInstanceId]);
    const value = result?.results ? result.results[0]?.value : result;
    return Array.isArray(value) ? value : null;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
let syntheticId = null, trackedIds = new Set(), uncertain = [], owned = null, ownedIncarnation = null, target = null, passed = false, failure = null, beforeIds = new Set(), fixture = null, home = null;
try {
  const before = await windows();
  const identity = list => JSON.stringify(list.map(item => [item.id, item.appId, item.windowInstanceId, item.nativeIncarnation]).sort());
  const originalIdentity = identity(before);
  record.windowsBefore = before.length;
  assert.equal(before.some(item => item.appId === APP), false, "Refuse: a Files window already exists, it is a user's window and is never closed by this run");
  // An owned, unrelated shell created through the PTY service by exact id, with no input: the drawer must neither adopt nor close it.
  // It is the only session this script ever closes besides the ones its own panel holds.
  const synthetic = await rpc("TerminalRpc.createSession", { title: "appmage-drawer-synthetic", closeBehavior: "keep-until-logout" });
  syntheticId = String(synthetic.id);
  record.synthetic = { created: true };
  const sessionsBefore = await sessions();
  assert.ok(sessionsBefore.some(item => item.id === syntheticId && !item.exited), "the synthetic session is live");
  record.sessionsBefore = sessionsBefore.length;
  beforeIds = new Set(sessionsBefore.map(item => item.id));
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP });
  owned = await wait(async () => (await windows()).find(item => item.appId === APP && !before.some(old => old.id === item.id)) || null, "the owned Files window appears");
  ownedIncarnation = owned.nativeIncarnation;   // captured once: the final close never retargets a replacement window
  record.ownedWindow = { id: owned.id, windowInstanceId: owned.windowInstanceId, nativeIncarnation: ownedIncarnation };
  target = await wait(async () => { try { return await cli(["ui", "resolve", "--app-id", APP, "--command", "app.state.read"]); } catch { return null; } }, "Files becomes ready");
  target = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, target[key]]));
  assert.equal(target.windowInstanceId, owned.windowInstanceId, "the ready Files surface is the owned window's, not another instance");
  record.exactTarget = { surface: target.surface, windowInstanceId: target.windowInstanceId, controllerInstanceId: target.controllerInstanceId, generation: target.generation };
  const run = async (id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
  const state = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.state", input: {} })]), target, "app.state.read").data.value;
  const initial = await state();
  assert.ok(initial.terminal && initial.terminal.followsFolder === false, "files.state reports a bounded terminal state with followsFolder false");
  record.initialTerminal = initial.terminal;
  const ids = async () => (await sessions()).map(item => item.id);
  // two harmless owned folders: the drawer's launch folder, then a different one to change folders to
  home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
  const tag = `appmage-files-drawer-${Date.now().toString(36)}`;
  fixture = `${home}/${tag}`;
  await rpc("FileManagerRpc.createDirectory", { parentPath: home, name: tag });
  await rpc("FileManagerRpc.createDirectory", { parentPath: fixture, name: "launch" });
  await rpc("FileManagerRpc.createDirectory", { parentPath: fixture, name: "other" });
  const launchDir = `${fixture}/launch`, otherDir = `${fixture}/other`;
  if (!initial.terminal.open) await run("files.navigate", { path: launchDir });
  const expectedCwd = initial.terminal.open ? initial.path : launchDir;
  // open: bounded state ready and exactly one new, not-exited session owned by the PTY service
  const opened = await run("files.terminal.set-open", { open: true });
  assert.equal(opened.verification.passed, true);
  const afterOpen = await sessions();
  const created = afterOpen.filter(item => !beforeIds.has(item.id));
  assert.equal(created.length >= 1 && created.every(item => !item.exited), true, "the drawer's shell is a new, live session");
  assert.ok(created.length <= 1 || initial.terminal.open, "at most the shells this window itself owns were created");
  record.created = created.length;
  // ownership: the ids this Files panel itself holds, cross-checked against the owning PTY service listing
  const panelIds = await panelSessionIds(target.controllerInstanceId);
  assert.ok(Array.isArray(panelIds) && panelIds.length >= 1, "the owned Files panel reports its own session ids");
  for (const id of panelIds) {
    trackedIds.add(id);
    assert.ok(afterOpen.some(item => item.id === id && !item.exited), "a panel-held id is a live session of the owning PTY service");
    assert.ok(!beforeIds.has(id), "a panel-held id is not one of the sessions that existed before");
  }
  assert.deepEqual([...trackedIds].sort(), created.map(item => item.id).sort(), "the new sessions are exactly the panel's own (any extra new session would be someone else's)");
  // the owning PTY service is the evidence of the shell's launch folder and lifetime; no shell input is sent
  assert.equal(created.length >= 1, true);
  const listed = await rpc("TerminalRpc.listSessions", {});
  for (const item of created) {
    const entry = listed.find(candidate => String(candidate.id) === item.id);
    assert.equal(entry.cwd, expectedCwd, "the shell was launched in the folder the drawer was opened from");
    assert.equal(entry.closeBehavior, "terminate-on-close", "the drawer's shell is window-owned");
  }
  record.launchCwdOk = true;
  assert.deepEqual(sessionsBefore.map(item => item.id).sort(), afterOpen.filter(item => beforeIds.has(item.id)).map(item => item.id).sort(), "no pre-existing session was adopted, closed or replaced");
  // hide keeps the shell
  const hidden = await run("files.terminal.set-open", { open: false });
  assert.equal(hidden.verification.passed, true);
  const afterHide = await sessions();
  assert.deepEqual(afterHide.filter(item => !beforeIds.has(item.id)).map(item => item.id).sort(), created.map(item => item.id).sort(), "hiding keeps the same shell");
  record.afterHide = "kept";
  // Human path parity in the installed UI: the real status bar link (a DOM click) and the View menu entry's bound action (the same
  // callable the menu bar invokes) must end in the same verified executor path, on the same single shell.
  const evalFiles = async (name, body) => {
    const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
    const os = await import("node:os");
    const dir = await mkdtemp(`${os.tmpdir()}/appmage-drawer-${name}-`);
    try {
      const file = `${dir}/probe.js`;
      await writeFile(file, `const instances = app.layoutEngine?.componentManager?.componentInstances;
        const list = instances instanceof Map ? [...instances.values()] : Object.values(instances || {});
        const files = list.filter(item => item?.constructor?.name === "OsFileManagerApp");
        if (files.length !== 1) throw new Error("FILES_COMPONENT_AMBIGUOUS:" + files.length);
        const component = files[0];
        ${body}`);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  const sameShell = async label => {
    const now = (await sessions()).filter(item => !beforeIds.has(item.id));
    assert.deepEqual(now.map(item => item.id).sort(), [...trackedIds].sort(), `${label}: still exactly the one drawer shell`);
    assert.ok(now.every(item => !item.exited), `${label}: it is live`);
  };
  const waitOpen = async (expected, label) => wait(async () => { const t = (await state()).terminal; return t.open === expected && (!expected || t.ready) ? t : null; }, label);
  await evalFiles("status-open", `const link = document.querySelector('.ofm-status-term-link'); if (!link) throw new Error('STATUS_LINK_MISSING'); link.click(); return { clicked: true };`);
  const viaLink = await waitOpen(true, "the status link opened the drawer");
  await sameShell("status link open");
  await evalFiles("status-close", `const link = document.querySelector('.ofm-status-term-link'); if (!link) throw new Error('STATUS_LINK_MISSING'); link.click(); return { clicked: true };`);
  await waitOpen(false, "the status link hid the drawer");
  await sameShell("status link hide");
  const menuAction = `const find = items => { for (const item of items || []) { if (!item || typeof item === 'function') continue; if (item.labelKey === 'Embedded Terminal') return item; const hit = find(item.children || item.items); if (hit) return hit; } return null; };
    const item = find(component.menuModel); if (!item) throw new Error('MENU_ITEM_MISSING');
    if (item.commandId !== 'files.terminal.set-open') throw new Error('MENU_ITEM_NOT_COMMAND:' + item.commandId);
    await item.action();
    return { ran: true, commandId: item.commandId };`;
  const menuRan = await evalFiles("menu-open", menuAction);
  assert.equal(menuRan.commandId, "files.terminal.set-open");
  await waitOpen(true, "the View menu entry opened the drawer");
  await sameShell("menu open");
  await evalFiles("menu-close", menuAction);
  await waitOpen(false, "the View menu entry hid the drawer");
  await sameShell("menu hide");
  // The mounted menu: the real application menu button opens the shell's own overlay menu host (an exact transient handle), and the
  // Embedded Terminal row of that rendered menu is clicked once to open and once to hide. Only the exact handle is ever closed.
  const overlayHost = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  const overlayState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(overlayHost), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.overlay.state", input: {} })]), overlayHost, "app.state.read").data.value;
  assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup: an existing menu or dialog is never touched");
  const overlayEval = async (name, body) => {
    const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
    const os = await import("node:os");
    const dir = await mkdtemp(`${os.tmpdir()}/appmage-drawer-${name}-`);
    try {
      const file = `${dir}/probe.js`;
      await writeFile(file, body);
      const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  const renderedMenuToggle = async (expectOpen, label) => {
    await evalFiles(`menu-button-${label}`, `const button = document.querySelector('.oas-menu-button'); if (!button || button.disabled) throw new Error('MENU_BUTTON_UNAVAILABLE'); button.click(); return { clicked: true };`);
    const st = await wait(async () => { const current = await overlayState(); return ["context_menu", "app_shell_menu"].includes(current.activeComponent) && current.target?.requestId && current.menu?.type === "app-shell-menu" ? current : null; }, `${label}: the application menu opens on the overlay`);
    const handle = { requestId: st.target.requestId, generation: st.target.generation };
    record.renderedMenu = { ...(record.renderedMenu || {}), overlayTarget: { surface: overlayHost.surface, controllerInstanceId: overlayHost.controllerInstanceId, generation: overlayHost.generation }, appId: st.menu?.appId ?? null };
    try {
      const row = await overlayEval(`menu-row-${label}`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
        const nodes = [...document.querySelectorAll('[data-command-id]')].filter(node => node.isConnected && !node.disabled && (node.textContent || '').includes('Embedded Terminal'));
        if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
        const checked = nodes[0].getAttribute('aria-checked');
        nodes[0].click();
        return { clicked: true, ariaChecked: checked, label: (nodes[0].textContent || '').trim().slice(0, 40) };`);
      assert.equal(row.clicked, true);
      record.renderedMenu[label] = { ariaChecked: row.ariaChecked, label: row.label };
    } finally {
      const current = await overlayState().catch(() => null);
      if (current?.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" }).catch(() => {});
    }
    await waitOpen(expectOpen, `${label}: the rendered menu row toggled the drawer`);
    await wait(async () => (await overlayState()).activeComponent === null, `${label}: no popup is left open`);
    await sameShell(label);
  };
  await renderedMenuToggle(true, "rendered-menu-open");
  await renderedMenuToggle(false, "rendered-menu-hide");
  record.humanParity = { statusLink: "open and hide verified", viewMenuAction: "open and hide verified (bound item action, not a pointer click)", renderedViewMenuClick: "application menu button then the mounted Embedded Terminal row, open and hide verified", sameShell: true, viaLinkState: { open: viaLink.open, ready: viaLink.ready, followsFolder: viaLink.followsFolder } };
  // the menu checkbox mirrors the drawer after a toggle (reported, not asserted: a stale checkbox is a finding, not a lifecycle failure)
  record.menuCheckedAfterHide = await evalFiles("menu-checked", `const find = items => { for (const item of items || []) { if (!item || typeof item === 'function') continue; if (item.labelKey === 'Embedded Terminal') return item; const hit = find(item.children || item.items); if (hit) return hit; } return null; };
    const item = find(component.menuModel); return item ? { checked: item.checked === undefined ? null : Boolean(item.checked), terminalExpanded: component.terminalExpanded === true } : null;`);
  // a folder change never reaches the pty: the owned shell set is unchanged and still live
  await run("files.navigate", { path: otherDir });
  assert.equal((await state()).path, otherDir, "the folder really changed");
  assert.deepEqual((await ids()).filter(id => !beforeIds.has(id)).sort(), created.map(item => item.id).sort());
  const afterNav = (await rpc("TerminalRpc.listSessions", {})).filter(entry => created.some(item => item.id === String(entry.id)));
  assert.deepEqual(afterNav.map(entry => entry.cwd), created.map(() => expectedCwd), "the shell's service-side folder did not change");
  assert.ok(!trackedIds.has(syntheticId), "the drawer did not adopt the unrelated session");
  assert.ok((await sessions()).some(item => item.id === syntheticId && !item.exited), "the unrelated session is still live while the drawer exists");
  // end the owned window by exact id and incarnation: its shell must not outlive it
  await rpc("DesktopWindowRpc.performAction", { id: owned.id, expectedIncarnation: ownedIncarnation, action: "close" });
  await wait(async () => !(await windows()).some(item => item.appId === APP), "the owned Files window is closed");
  const gone = await wait(async () => {
    const now = await sessions();
    return created.every(item => { const found = now.find(entry => entry.id === item.id); return !found || found.exited; }) ? now : null;
  }, "the drawer's shell ended with its window", 20000);
  record.shellEnded = true;
  assert.deepEqual(sessionsBefore.map(item => item.id).sort(), gone.filter(item => beforeIds.has(item.id)).map(item => item.id).sort(), "every pre-existing session is intact");
  assert.ok((await sessions()).some(item => item.id === syntheticId && !item.exited), "the unrelated session survived the drawer window");
  record.syntheticSurvived = true;
  assert.equal(identity(await windows()), originalIdentity, "the window inventory, ids, instances and incarnations are exactly the original");
  owned = null;
  passed = true;
} catch (error) {
  failure = error;
} finally {
  const problems = [];
  if (owned) {
    try {
      if (target && trackedIds.size === 0) for (const id of (await panelSessionIds(target.controllerInstanceId).catch(() => null)) || []) trackedIds.add(id);
    } catch { /* ownership stays unknown: reported as uncertain below, nothing is closed */ }
    try {
      const current = (await windows()).find(item => item.id === owned.id);
      // the captured incarnation only: a replacement window is never retargeted
      if (current) await rpc("DesktopWindowRpc.performAction", { id: owned.id, expectedIncarnation: ownedIncarnation, action: "close" });
    } catch (error) { problems.push(`close the owned window: ${error.message}`); }
  }
  // Shells this run's own panel held must not leak even on failure. Only exact ids read from that panel are ever retired; a global
  // before/after difference is never termination authority, so an unattributed new session is reported as uncertain and left alone.
  try {
    await sleep(1500);
    const now = await sessions();
    for (const id of trackedIds) {
      const found = now.find(item => item.id === id);
      if (found && !found.exited) {
        problems.push(`a drawer shell outlived its window and was retired by its exact id: ${id.slice(0, 8)}`);
        await rpc("TerminalRpc.closeSession", { sessionId: id, endProgram: true }).catch(error => problems.push(`retire ${id.slice(0, 8)}: ${error.message}`));
      }
    }
    const unattributed = now.filter(item => !beforeIds.has(item.id) && !trackedIds.has(item.id) && !item.exited).map(item => item.id.slice(0, 8));
    if (unattributed.length) { uncertain = unattributed; record.cleanupUncertain = unattributed; }
    // independent post-cleanup confirmation, a fresh read: every tracked shell is gone or exited and every earlier session is untouched
    await sleep(500);
    const confirm = await sessions();
    record.cleanupConfirmed = {
      trackedEnded: [...trackedIds].every(id => { const found = confirm.find(item => item.id === id); return !found || found.exited; }),
      earlierUntouched: [...beforeIds].every(id => confirm.some(item => item.id === id)),
      tracked: trackedIds.size
    };
    if (!record.cleanupConfirmed.trackedEnded) problems.push("post-cleanup: a tracked drawer shell is still live");
    if (!record.cleanupConfirmed.earlierUntouched) problems.push("post-cleanup: an earlier session disappeared");
  } catch (error) { problems.push(`session check: ${error.message}`); }
  if (syntheticId) {
    try {
      await rpc("TerminalRpc.closeSession", { sessionId: syntheticId, endProgram: true });
      record.syntheticClosed = true;
      await sleep(500);
      const last = await sessions();
      const originals = [...beforeIds].filter(id => id !== syntheticId);
      record.syntheticConfirm = {
        gone: !last.some(item => item.id === syntheticId && !item.exited),
        originalSessionsRetained: originals.every(id => last.some(item => item.id === id)),
        originals: originals.length
      };
      if (!record.syntheticConfirm.gone) problems.push("the synthetic fixture session is still live");
      if (!record.syntheticConfirm.originalSessionsRetained) problems.push("an original session disappeared");
    } catch (error) { problems.push(`close the synthetic fixture session: ${error.message}`); }
  }
  if (fixture) { try { await rpc("FileManagerRpc.deletePaths", { paths: [fixture], recursive: true }); } catch (error) { problems.push(`remove fixture: ${error.message}`); } }
  const ok = passed && problems.length === 0;
  // The qualification envelope exists only after confirmed cleanup: the run passed with no problems, every tracked shell ended, the
  // synthetic fixture session was closed and confirmed gone, and the exact target was resolved through the semantic guards. It covers
  // one job; it never means whole Files is qualified.
  const cleanupConfirmed = ok && record.cleanupConfirmed?.trackedEnded === true && record.cleanupConfirmed?.earlierUntouched === true
    && record.syntheticConfirm?.gone === true && record.syntheticConfirm?.originalSessionsRetained === true;
  const qualification = cleanupConfirmed && record.exactTarget?.controllerInstanceId && Number.isInteger(record.exactTarget.generation)
    ? { qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "lifecycle", "cleanup"], jobs: ["toggle-terminal-drawer"] } }
    : {};
  process.stdout.write(`${JSON.stringify({ passed: ok, failure: failure?.message ?? null, problems, record, ...qualification })}\n`);
  process.exitCode = passed && problems.length === 0 ? 0 : 1;
}
