// Read-only reachability audit of the Files context menu and its Open With submenu. Invoked by `just test-files-live <instance> <uid> menu-audit`.
// Owns one uniquely named folder in the session user's home (created and deleted by exact path); opens the menu on an owned fixture row,
// records what the UI controller can see, and CANCELS the menu through its exact transient handle. Nothing is launched, opened, chosen or written
// outside the fixture; no association is written; no approval is given.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const uid = process.argv[2];
const phase = process.argv[3] || "read";   // "read": reachability only; "open": click the first party Open and Open With Text Editor entries; "nav": the human navigation, view, sort and tab bindings
if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
async function cli(args) {
  try { const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }); return JSON.parse(stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || cause.stderr || "os-cfg operation failed"), { code: step?.code || result?.code });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const summary = list => (Array.isArray(list) ? list : list?.surfaces || []).map(item => `${item.appId}|${item.surface ?? item.name}|${String(item.controllerInstanceId || "").slice(0, 8)}`).sort();
const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-files-menu-audit-"));
const record = { handleKeys: null, handles: null, closed: null, surfacesAdded: [], reachable: null };
let folder = null, target = null, passed = false, failure = null, menuHandle = null, originalFiles = null;
try {
  await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files" });
  for (const deadline = Date.now() + 20000; Date.now() < deadline && !target;) {
    try { target = await cli(["ui", "resolve", "--app-id", "org.appmage.Files", "--command", "app.state.read"]); } catch { await new Promise(resolve => setTimeout(resolve, 150)); }
  }
  assert.ok(target, "Files must become ready");
  target = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, target[key]]));
  const command = async (id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id).data;
  const handlesOf = async () => {
    const file = path.join(scratch, "handles.js");
    await writeFile(file, `const instances = app.layoutEngine?.componentManager?.componentInstances;
      const list = instances instanceof Map ? [...instances.values()] : Object.values(instances || {});
      const comps = list.filter(item => item?.constructor?.name === "OsFileManagerApp");
      if (comps.length !== 1) return null;
      return [...(comps[0].transients?.handles?.values?.() || [])].map(h => ({ requestId: String(h.requestId), generation: Number(h.generation), keys: Object.keys(h).slice(0, 12) }));`);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    return result?.results ? result.results[0]?.value : result;
  };
  const readFilesState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.state", input: {} })]), target, "app.state.read").data.value;
  originalFiles = await readFilesState();
  // the preservation assertions below compare against these: they must be real values, never null on both sides
  assert.ok(typeof originalFiles.path === "string" && originalFiles.path.startsWith("/"), `files.state must report the current folder (${JSON.stringify(Object.keys(originalFiles))})`);
  assert.ok(typeof originalFiles.activeTabId === "string" && originalFiles.activeTabId.length > 0, "files.state must report the active tab id");
  assert.ok(Array.isArray(originalFiles.tabs) && originalFiles.tabs.length >= 1 && originalFiles.tabs.every(tab => typeof tab.id === "string" && tab.id.length > 0), "files.state must list non empty tab ids");
  assert.ok(originalFiles.tabs.some(tab => tab.id === originalFiles.activeTabId), "the active tab id is one of the listed tabs");
  assert.equal(originalFiles.selection?.count, 0, "Refuse a user's existing selection: the run never changes or clears it");
  record.originalPath = originalFiles.path; record.originalTab = originalFiles.activeTabId;
  record.originalInventory = { tabs: originalFiles.tabs.map(tab => ({ id: tab.id, path: tab.path })), view: originalFiles.view, sort: originalFiles.sort, showHidden: originalFiles.showHidden, panels: originalFiles.panels, selection: originalFiles.selection?.count, historyLength: originalFiles.history?.length ?? null, historyIndex: originalFiles.history?.index ?? null };
  record.filesTarget = { surface: target.surface, windowInstanceId: target.windowInstanceId, controllerInstanceId: target.controllerInstanceId, generation: target.generation };
  const home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
  folder = `${home}/appmage-contract-files-menu-${Date.now().toString(36)}`;
  await rpc("FileManagerRpc.createDirectory", { parentPath: home, name: folder.split("/").pop() });
  const fixture = `${folder}/plain-menu.json`;
  await rpc("FileManagerRpc.writeFile", { filePath: fixture, content: "{\"menu\":\"audit\"}\n" });
  await command("files.navigate", { path: folder });
  await command("files.refresh");
  const overlayHost = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  const overlayState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(overlayHost), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.overlay.state", input: {} })]), overlayHost, "app.state.read").data.value;
  const initialOverlay = await overlayState();
  assert.equal(initialOverlay.activeComponent, null, "Refuse a user owned active popup: an existing menu or dialog is never touched");
  record.overlayStateKeys = Object.keys(initialOverlay);
  record.overlayTarget = { surface: overlayHost.surface, controllerInstanceId: overlayHost.controllerInstanceId, generation: overlayHost.generation };
  const before = summary(await cli(["ui", "surfaces"]));
  assert.deepEqual(await handlesOf(), [], "Files starts with no open transient surface (an existing menu or dialog is never touched)");
  // a real contextmenu on the exact owned row, through the shell's batch action
  const batch = path.join(scratch, "menu.json");
  await writeFile(batch, JSON.stringify({ steps: [{ action: "contextmenu", selector: `[data-path=${JSON.stringify(fixture)}]` }] }));
  const opened = await cli(["ui", "batch", batch, "--surface", target.controllerInstanceId]);
  record.openedOk = opened.ok === true;
  let handles = [];
  for (const deadline = Date.now() + 5000; Date.now() < deadline && handles.length === 0;) {
    handles = (await handlesOf()) || [];
    if (!handles.length) await new Promise(resolve => setTimeout(resolve, 100));
  }
  record.handles = handles.length;
  record.handleKeys = handles[0]?.keys || null;
  menuHandle = handles.length === 1 ? { requestId: handles[0].requestId, generation: handles[0].generation } : null;
  // The context menu is rendered by the desktop's own overlay host (the registered shell:system_overlay surface). Its exact owned
  // request id and generation come from the overlay's own state; only that handle is ever closed.
  let opened_state = null;
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    opened_state = await overlayState();
    if (opened_state.activeComponent) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  record.activeComponent = opened_state?.activeComponent ?? null;
  record.targetShape = opened_state?.target ? Object.fromEntries(Object.entries(opened_state.target).map(([key, value]) => [key, typeof value === "string" ? (key === "requestId" ? "<id>" : value.slice(0, 40)) : typeof value])) : null;
  record.menuShape = opened_state?.menu ? { keys: Object.keys(opened_state.menu), appId: opened_state.menu.appId ?? null } : null;
  if (opened_state?.target?.requestId && opened_state.target.generation !== undefined) menuHandle = { requestId: opened_state.target.requestId, generation: opened_state.target.generation };
  const readMenu = path.join(scratch, "read-menu.js");
  await writeFile(readMenu, `const nodes = [...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')].filter(node => node.isConnected);
    return { items: nodes.slice(0, 60).map(node => ({ commandId: node.dataset.commandId || null, label: (node.textContent || '').trim().slice(0, 40), disabled: Boolean(node.disabled), expands: node.getAttribute('aria-haspopup') === 'true' || Boolean(node.querySelector('[aria-haspopup]')) })) };`);
  record.menu = await cli(["ui", "eval", readMenu, "--surface", overlayHost.controllerInstanceId]).catch(error => ({ error: String(error.message).slice(0, 160) }));
  const after = summary(await cli(["ui", "surfaces"]));
  record.surfacesAdded = after.filter(item => !before.includes(item));
  record.surfaceCountBefore = before.length; record.surfaceCountAfter = after.length;
  // is the open menu readable by the UI controller? only labels, only if a new surface appeared
  // reachable means the open menu was actually read through the overlay surface, not that a new surface appeared
  record.reachable = record.activeComponent === "context_menu" && Array.isArray(record.menu?.items) && record.menu.items.length > 0;
  // the read only menu is closed (exact handle) before anything else happens
  if (menuHandle) { record.closed = await rpc("DesktopWindowRpc.closeTransientSurface", { ...menuHandle, reason: "audit-cancel" }); menuHandle = null; }
  assert.equal((await overlayState()).activeComponent, null, "the read only menu is closed");
  if (phase === "open") {
    const EDITOR = "org.appmage.TextEditor";
    // the exact original Files folder and tab were captured before the fixture folder was entered
    const resolveEditor = async () => {
      try {
        const resolved = await cli(["ui", "resolve", "--app-id", EDITOR, "--command", "app.state.read"]);
        return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, resolved[key]]));
      } catch (error) {
        if (/TARGET_NOT_READY|TARGET_NOT_FOUND|not ready|No matching|No connected UI target|readiness is/i.test(`${error.stderr || ""}${error.message}`)) return null;
        throw error;
      }
    };
    const editorRead = async (editor, id, input = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", "app.state.read", "--value", JSON.stringify({ id, input })]), editor, "app.state.read").data.value;
    const editorCmd = async (editor, id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", id, "--value", JSON.stringify(value)]), editor, id).data;
    const listWindows = () => rpc("DesktopWindowRpc.listWindows", {});
    const openMenuOnFixture = async () => {
      assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup");
      await cli(["ui", "batch", batch, "--surface", target.controllerInstanceId]);
      let st = null;
      for (const deadline = Date.now() + 5000; Date.now() < deadline;) { st = await overlayState(); if (st.activeComponent === "context_menu" && st.target?.requestId) break; await new Promise(resolve => setTimeout(resolve, 100)); }
      assert.equal(st?.activeComponent, "context_menu", "the menu opened");
      assert.equal(st.menu?.appId, "org.appmage.Files");
      return { requestId: st.target.requestId, generation: st.target.generation };
    };
    // click one control of the overlay's OWN menu, only after re-verifying that the overlay's active transient is exactly the handle opened here
    const clickMenu = async (handle, matcher, label) => {
      const file = path.join(scratch, `click-${label}.js`);
      await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
        const nodes = [...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')].filter(node => node.isConnected && !node.disabled && (${matcher}));
        if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
        nodes[0].click(); return { clicked: true };`);
      const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
      assert.deepEqual(result?.results ? result.results[0]?.value : result, { clicked: true });
    };
    const submenuLabels = async () => {
      const file = path.join(scratch, "submenu.js");
      await writeFile(file, `return [...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')].filter(node => node.isConnected).map(node => ({ commandId: node.dataset.commandId || null, label: (node.textContent || '').trim().slice(0, 40) }));`);
      const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    };
    const runOpenCase = async (name, driveMenu) => {
      const windowsBefore = (await listWindows()).filter(item => item.appId === EDITOR);
      const editorBefore = await resolveEditor();
      const stateBefore = editorBefore ? await editorRead(editorBefore, "text-editor.state") : null;
      const tabsBefore = stateBefore ? stateBefore.tabs.map(tab => ({ id: tab.id, path: tab.path })) : null;
      const activeBefore = stateBefore ? stateBefore.activeTabId : null;
      let handle = null, openedTab = null, editor = null;
      try {
        handle = await openMenuOnFixture();
        await driveMenu(handle);
        for (const deadline = Date.now() + 30000; Date.now() < deadline && !openedTab;) {
          editor = await resolveEditor();
          if (editor) openedTab = (await editorRead(editor, "text-editor.state")).tabs.find(tab => tab.path === fixture) || null;
          if (!openedTab) await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (!openedTab) {
          // diagnostics only, paths and ids: what the editor holds and which windows exist when the expected tab never appears
          const seen = editor ? (await editorRead(editor, "text-editor.state").catch(() => ({ tabs: [] }))).tabs.map(tab => tab.path) : null;
          record[`${name}Diagnostics`] = { editorPaths: seen, windows: (await listWindows()).map(item => item.appId), editorTarget: editor ? { controllerInstanceId: editor.controllerInstanceId, generation: editor.generation } : null };
        }
        assert.ok(openedTab, `${name}: the Text Editor must show a tab bound to the exact fixture path`);
        assert.equal(openedTab.dirty, false);
        assert.equal((await editorRead(editor, "text-editor.state")).activeTabId, openedTab.id);
        assert.equal((await editorRead(editor, "text-editor.buffer", { from: 0, length: 4096 })).text, "{\"menu\":\"audit\"}\n");
      } finally {
        // only the exact owned menu handle, only while it is still the overlay's active target
        try {
          const current = await overlayState();
          if (current.target?.requestId && handle && current.target.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" });
        } catch { /* reported by the post check below */ }
        const live = await resolveEditor().catch(() => null);
        if (tabsBefore) {
          const target2 = live || editorBefore;
          const st = await editorRead(target2, "text-editor.state");
          const mine = st.tabs.find(tab => tab.path === fixture);
          if (mine) await editorCmd(target2, "text-editor.tab.close", { tabId: mine.id, discardChanges: true });
          let after = await editorRead(target2, "text-editor.state");
          if (activeBefore && after.activeTabId !== activeBefore) { await editorCmd(target2, "text-editor.tab.select", { tabId: activeBefore }); after = await editorRead(target2, "text-editor.state"); }
          assert.deepEqual(after.tabs.map(tab => ({ id: tab.id, path: tab.path })), tabsBefore, `${name}: the editor's prior tab set is restored`);
          assert.equal(after.activeTabId, activeBefore);
        } else {
          const created = (await listWindows()).filter(item => item.appId === EDITOR && !windowsBefore.some(before => before.id === item.id && before.windowInstanceId === item.windowInstanceId));
          for (const item of created) await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
          for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
            if (!(await listWindows()).some(item => item.appId === EDITOR)) break;
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          assert.equal((await listWindows()).some(item => item.appId === EDITOR), false, `${name}: the editor window this open created is closed`);
        }
        assert.equal((await overlayState()).activeComponent, null, `${name}: no popup is left open`);
      }
      return { reusedEditor: Boolean(tabsBefore), editorTarget: editor ? { windowInstanceId: editor.windowInstanceId, controllerInstanceId: editor.controllerInstanceId, generation: editor.generation } : null };
    };
    record.open = await runOpenCase("menu-open", handle => clickMenu(handle, "node.dataset.commandId === 'file_open'", "open"));
    // the singleton editor window of the first case has fully gone before the second launch
    for (const deadline = Date.now() + 10000; Date.now() < deadline;) { if (!(await resolveEditor().catch(() => null))) break; await new Promise(resolve => setTimeout(resolve, 200)); }
    await new Promise(resolve => setTimeout(resolve, 1500));
    record.openWith = await runOpenCase("open-with-text-editor", async handle => {
      await clickMenu(handle, "(node.textContent || '').trim() === 'Open With'", "open-with-expander");
      let labels = [];
      for (const deadline = Date.now() + 5000; Date.now() < deadline;) { labels = await submenuLabels(); if (labels.some(item => /Text Editor/u.test(item.label))) break; await new Promise(resolve => setTimeout(resolve, 100)); }
      record.openWithEntries = labels.map(item => item.label).filter(label => !/^(Open|Cut|Copy|Paste|Move|Delete|Rename|Compress)/u.test(label));
      assert.ok(labels.some(item => /Text Editor/u.test(item.label)), "the Open With submenu offers the first party Text Editor");
      await clickMenu(handle, "(node.textContent || '').trim().includes('Text Editor')", "open-with-text-editor");
    });
  }
  if (phase === "nav" || phase === "mutate" || phase === "mutate-keys" || phase === "rename-refuse" || phase === "formats" || phase === "bindings" || phase === "viewmenu" || phase === "closure" || phase === "archive" || phase.startsWith("create") || phase.startsWith("clipboard")) {
    // Human navigation bindings on an owned fixture tree, each effect checked against the independent state and the backend listing,
    // then the exact original tab, folder, view and sort restored. Existing commands only; the overlay is only used for the sort menu.
    const filesState = readFilesState;
    const wait = async (check, label, timeout = 8000) => {
      for (const until = Date.now() + timeout; Date.now() < until;) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail(`timed out: ${label}`);
    };
    const evalFiles = async (name, body) => {
      const file = path.join(scratch, `${name}.js`);
      await writeFile(file, body);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    };
    // the browser lists with the user's own hidden-files setting (the Trash folder holds a hidden .gitkeep), so compare against that same view
    const names = async directory => (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: originalFiles.showHidden === true })).files.map(item => item.name).sort();
    const settled = async (expectedPath, label) => {
      const state = await wait(async () => { const current = await filesState(); return current.path === expectedPath && current.load?.phase === "ready" ? current : null; }, `${label}: path ${expectedPath}`);
      const rows = (semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.entries", input: {} })]), target, "app.state.read").data.value.rows || []).map(row => row.name).sort();
      assert.deepEqual(rows, await names(expectedPath), `${label}: the browser listing equals the backend listing of ${expectedPath}`);
      return state;
    };
    const click = (name, selectorBody) => evalFiles(name, `${selectorBody}\n return { clicked: true };`);
    // click one control of the overlay's own menu, only after re-verifying that its active transient is exactly the handle opened here
    const clickMenu = async (handle, matcher, label) => {
      const file = path.join(scratch, `click-${label}.js`);
      await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
        const nodes = [...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')].filter(node => node.isConnected && !node.disabled && (${matcher}));
        if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
        nodes[0].click(); return { clicked: true };`);
      const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
      assert.deepEqual(result?.results ? result.results[0]?.value : result, { clicked: true });
    };
    const navA = `${folder}/nav-a`, navB = `${navA}/nav-b`;
    await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "nav-a" });
    await rpc("FileManagerRpc.createDirectory", { parentPath: navA, name: "nav-b" });
    await rpc("FileManagerRpc.writeFile", { filePath: `${navB}/leaf.txt`, content: "leaf\n" });
    await rpc("FileManagerRpc.writeFile", { filePath: `${navA}/marker.txt`, content: "marker\n" });
    const navButton = icon => `const button = [...document.querySelectorAll('.ofm-nav-btn')].find(node => node.querySelector('.bi-${icon}')); if (!button || button.disabled) throw new Error('NAV_BUTTON_UNAVAILABLE ${icon}'); button.click();`;
    const startTab = originalFiles.activeTabId;
    const results = {};
    if (phase === "nav") {
    // reach the nested folder through the command, so the history holds folder, nav-a, nav-b
    await command("files.navigate", { path: navA });
    await command("files.navigate", { path: navB });
    await settled(navB, "navigate");
    await click("nav-back", navButton("arrow-left"));
    await settled(navA, "back button");
    await click("nav-forward", navButton("arrow-right"));
    await settled(navB, "forward button");
    await click("nav-up", navButton("arrow-up"));
    await settled(navA, "up button");
    results.history = ["back", "forward", "up"];
    // breadcrumbs: the segment named after the fixture folder
    await command("files.navigate", { path: navB });
    await settled(navB, "navigate nested");
    const folderName = folder.split("/").pop();
    await click("breadcrumb", `const segment = [...document.querySelectorAll('.ofm-breadcrumb-segment')].find(node => (node.textContent || '').trim() === ${JSON.stringify(folderName)}); if (!segment) throw new Error('BREADCRUMB_MISSING'); segment.click();`);
    await settled(folder, "breadcrumb segment");
    results.breadcrumb = true;
    // sidebar home
    const home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
    await click("sidebar-home", `const item = [...document.querySelectorAll('.ofm-sidebar-item')].find(node => node.dataset.path === ${JSON.stringify(home)}); if (!item) throw new Error('SIDEBAR_HOME_MISSING'); item.click();`);
    await wait(async () => (await filesState()).path === home, "sidebar home");
    results.sidebarHome = true;
    await command("files.navigate", { path: folder });
    await settled(folder, "back into the fixture");
    // view buttons
    const originalView = (await filesState()).view;
    for (const [mode, icon] of [["grid", "list-task"], ["tree", "diagram-3-fill"], ["icon", "grid-fill"]]) {
      await click(`view-${mode}`, `const button = [...document.querySelectorAll('.ofm-toolbar-btn')].find(node => node.querySelector('.bi-${icon}')); if (!button) throw new Error('VIEW_BUTTON_MISSING'); button.click();`);
      await wait(async () => (await filesState()).view === mode, `view ${mode}`);
    }
    await command("files.view.set", { mode: originalView });
    results.view = ["grid", "tree", "icon"];
    }
    if (!phase.startsWith("clipboard") && phase !== "archive" && phase !== "mutate-keys" && phase !== "rename-refuse" && phase !== "formats" && phase !== "bindings" && phase !== "viewmenu" && phase !== "closure" && !phase.startsWith("create")) {
    // sort (TASK-495): the toolbar button opens the sort menu on the overlay; one exact owned handle, one enabled item, an independent
    // ordered readback of the owned folder against the backend sizes, then reverse order, then the exact original sort restored
    const originalSort = (await filesState()).sort;
    await rpc("FileManagerRpc.writeFile", { filePath: `${navA}/a-large.txt`, content: "x".repeat(4096) });
    await rpc("FileManagerRpc.writeFile", { filePath: `${navA}/z-small.txt`, content: "y" });
    await command("files.navigate", { path: navA });
    await settled(navA, "sort fixture folder");
    await command("files.sort.set", { by: "name", order: "asc" });
    const orderOf = async () => (semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.entries", input: {} })]), target, "app.state.read").data.value.rows || []).map(row => row.name);
    const menuSort = async (action, label) => {
      assert.equal((await overlayState()).activeComponent, null, `${label}: no popup is open before the sort menu`);
      await click(`sort-menu-${label}`, "const button = [...document.querySelectorAll('.ofm-toolbar-btn')].find(node => node.querySelector('.bi-sort-down')); if (!button) throw new Error('SORT_BUTTON_MISSING'); button.click();");
      const st = await wait(async () => { const current = await overlayState(); return current.activeComponent && current.target?.requestId ? current : null; }, `${label}: the sort menu opens on the overlay`);
      const handle = { requestId: st.target.requestId, generation: st.target.generation };
      try {
        await clickMenu(handle, `node.dataset.commandId === ${JSON.stringify(action)}`, `sort-${label}`);
      } finally {
        const current = await overlayState();
        if (current.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" });
      }
    };
    try {
      assert.deepEqual((await orderOf()).filter(name => name.endsWith(".txt") && ["a-large.txt", "z-small.txt"].includes(name)), ["a-large.txt", "z-small.txt"], "name order puts a-large first");
      await menuSort("sort_size", "size");
      await wait(async () => (await filesState()).sort.by === "size", "the Size menu item changed the sort");
      const sizes = Object.fromEntries((await rpc("FileManagerRpc.listDirectory", { directoryPath: navA, showHidden: true })).files.map(item => [item.name, item.size]));
      assert.ok(sizes["z-small.txt"] < sizes["a-large.txt"], "backend sizes: z-small is smaller");
      const bySize = (await orderOf()).filter(name => ["a-large.txt", "z-small.txt"].includes(name));
      assert.deepEqual(bySize, ["z-small.txt", "a-large.txt"], "size ascending lists the smaller file first, against the backend sizes");
      await menuSort("sort_reverse", "reverse");
      await wait(async () => (await filesState()).sort.order === "desc", "the Reverse Order menu item flipped the order");
      const reversed = (await orderOf()).filter(name => ["a-large.txt", "z-small.txt"].includes(name));
      assert.deepEqual(reversed, ["a-large.txt", "z-small.txt"], "size descending lists the larger file first");
      results.sort = { size: "z-small before a-large", reverse: "a-large before z-small", backendSizes: sizes };
    } finally {
      await command("files.sort.set", { by: originalSort.by, order: originalSort.order });
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
      await command("files.navigate", { path: folder });
    }
    }
    if (phase === "nav") {
    // tab strip: a second tab, then a click on the first tab's own strip entry
    await command("files.tab.new", {});
    const second = (await filesState()).activeTabId;
    assert.notEqual(second, startTab);
    await click("tab-select", `const tab = document.querySelector('.oas-tab[data-tab-id=' + JSON.stringify(${JSON.stringify(startTab)}) + ']'); if (!tab) throw new Error('TAB_MISSING'); tab.click();`);
    await wait(async () => (await filesState()).activeTabId === startTab, "a click on the first tab selects it");
    await command("files.tab.close", { tabId: second });
    await wait(async () => !(await filesState()).tabs.some(tab => tab.id === second), "the owned second tab is closed");
    results.tabs = true;
    }
    record.navigation = results;
    const menuHelpers = () => {
      const menuOn = async (rowPath, label) => {
        assert.equal((await overlayState()).activeComponent, null, `${label}: no popup is open`);
        const file = path.join(scratch, `menu-${label}.json`);
        await writeFile(file, JSON.stringify({ steps: [{ action: "contextmenu", selector: `[data-path=${JSON.stringify(rowPath)}]` }] }));
        await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
        const st = await wait(async () => { const current = await overlayState(); return current.activeComponent === "context_menu" && current.target?.requestId ? current : null; }, `${label}: the menu opens`);
        assert.equal(st.menu?.appId, "org.appmage.Files");
        return { requestId: st.target.requestId, generation: st.target.generation };
      };
      const closeIfStill = async handle => {
        const current = await overlayState();
        if (current.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" });
      };
      return { menuOn, closeIfStill };
    };
    if (phase.startsWith("clipboard")) {
      // Internal file-manager clipboard (localStorage appmage.files.clipboard, exact paths) Cut/Copy/Paste on owned unique fixtures. A name
      // collision would raise the native Replace confirmation, so destination absence is asserted before every paste and no dialog is ever clicked.
      const { randomUUID } = await import("node:crypto");
      const { menuOn, closeIfStill } = menuHelpers();
      const KEY = "appmage.files.clipboard";
      const unique = `appmage-clip-${randomUUID()}`;
      const base = `${folder}/clip`;
      const srcDir = `${base}/src`, dstDir = `${base}/dst`, mvDir = `${base}/mv`;
      const nameA = `${unique}-a.txt`, nameB = `${unique}-b.txt`;
      const listNames = async directory => (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true })).files.map(item => item.name);
      const digestOf = async file => (await rpc("FileManagerRpc.getFileDigest", { filePath: file })).sha256;
      const rawKey = async () => (await evalFiles("clip-read", `return { raw: localStorage.getItem(${JSON.stringify(KEY)}) };`)).raw;
      const tasks = async () => await rpc("TaskRunnerRpc.listTasks", {});
      const clip = record.clipboard = { unique, originalKey: null, steps: [], tasks: [] };
      const original = await rawKey();
      clip.originalKey = original;
      assert.ok(original === null || original === "", "Refuse a nonempty existing internal clipboard: it is never changed");
      for (const [parent, name] of [[base.slice(0, base.lastIndexOf("/")), "clip"], [base, "src"], [base, "dst"], [base, "mv"]]) await rpc("FileManagerRpc.createDirectory", { parentPath: parent, name });
      await rpc("FileManagerRpc.writeFile", { filePath: `${srcDir}/${nameA}`, content: `clipboard fixture A ${unique}\n` });
      await rpc("FileManagerRpc.writeFile", { filePath: `${srcDir}/${nameB}`, content: `clipboard fixture B ${unique}\n` });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dstDir}/harmless-${unique}.txt`, content: "harmless target row\n" });
      await rpc("FileManagerRpc.writeFile", { filePath: `${mvDir}/harmless-${unique}.txt`, content: "harmless target row\n" });
      const digestA = await digestOf(`${srcDir}/${nameA}`), digestB = await digestOf(`${srcDir}/${nameB}`);
      clip.digests = { a: digestA, b: digestB };
      for (const directory of [dstDir, mvDir]) { const names = await listNames(directory); assert.ok(!names.includes(nameA) && !names.includes(nameB), "destination absence before any paste"); }
      const knownTasks = async () => new Set((await tasks()).map(task => task.id));
      // The owning task is identified by the fixture: exactly one new task of the type whose own per-item results name a fixture source,
      // so a concurrent user task of the same type can never supply a false completion.
      const ownedBy = task => (task.metadata?.results ?? []).some(item => String(item.source ?? "").includes(unique));
      const completedTask = async (before, type, label) => {
        const found = await wait(async () => {
          const matching = (await tasks()).filter(task => !before.has(task.id) && task.type === type && ownedBy(task));
          assert.ok(matching.length <= 1, `${label}: more than one new ${type} task carries the fixture identity`);
          return matching.length === 1 && ["completed", "done"].includes(matching[0].status) ? matching[0] : null;
        }, `${label}: the fixture's own ${type} task completes`, 15000);
        const results = found.metadata.results;
        assert.ok(results.length >= 1 && results.every(item => ["copied", "moved"].includes(item.state)), `${label}: every item result is copied or moved`);
        clip.tasks.push({ label, type, status: found.status, id: found.id, sources: results.map(item => String(item.source).slice(0, 120)), targets: results.map(item => String(item.target).slice(0, 120)), states: results.map(item => item.state) });
        return found;
      };
      const itemState = async (handle, commandId) => {
        const file = path.join(scratch, "clip-menu-state.js");
        await writeFile(file, `const node = [...document.querySelectorAll('[data-command-id]')].find(item => item.dataset.commandId === ${JSON.stringify(commandId)}); return node ? { present: true, disabled: Boolean(node.disabled || node.getAttribute('aria-disabled') === 'true') } : { present: false };`);
        const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
        return result?.results ? result.results[0]?.value : result;
      };
      const menuAction = async (rowPath, commandId, label) => {
        const handle = await menuOn(rowPath, label);
        try { await clickMenu(handle, `node.dataset.commandId === ${JSON.stringify(commandId)}`, label); } finally { await closeIfStill(handle); }
      };
      if (phase === "clipboard") {
      // 1. menu Copy of A in src, menu Paste on the harmless row of dst
      await command("files.navigate", { path: srcDir }); await settled(srcDir, "src");
      await menuAction(`${srcDir}/${nameA}`, "file_copy", "copy-a");
      assert.deepEqual(JSON.parse(await rawKey()), { mode: "copy", paths: [`${srcDir}/${nameA}`] }, "the internal clipboard holds the exact copied path");
      await command("files.navigate", { path: dstDir }); await settled(dstDir, "dst");
      let handle = await menuOn(`${dstDir}/harmless-${unique}.txt`, "paste-a");
      try {
        assert.deepEqual(await itemState(handle, "file_paste"), { present: true, disabled: false }, "Paste is enabled while the clipboard holds the copy");
        const before = await knownTasks();
        assert.ok(!(await listNames(dstDir)).includes(nameA), "destination absence just before paste");
        await clickMenu(handle, "node.dataset.commandId === 'file_paste'", "paste-a");
        await completedTask(before, "copy", "copy-a");
      } finally { await closeIfStill(handle); }
      await wait(async () => (await listNames(dstDir)).includes(nameA), "the copy appears in dst");
      assert.equal(await digestOf(`${dstDir}/${nameA}`), digestA, "copied bytes equal the original digest");
      assert.equal(await digestOf(`${srcDir}/${nameA}`), digestA, "the source is intact after a copy");
      assert.equal(JSON.parse(await rawKey()).mode, "copy", "a copy leaves the clipboard in place");
      clip.steps.push("menu-copy-paste");
      // 2. menu Cut of the dst copy, menu Paste on the harmless row of mv
      await command("files.navigate", { path: dstDir }); await settled(dstDir, "dst again");
      await menuAction(`${dstDir}/${nameA}`, "file_cut", "cut-a");
      assert.deepEqual(JSON.parse(await rawKey()), { mode: "cut", paths: [`${dstDir}/${nameA}`] });
      await command("files.navigate", { path: mvDir }); await settled(mvDir, "mv");
      assert.ok(!(await listNames(mvDir)).includes(nameA), "destination absence just before the move");
      handle = await menuOn(`${mvDir}/harmless-${unique}.txt`, "paste-cut");
      try {
        const before = await knownTasks();
        await clickMenu(handle, "node.dataset.commandId === 'file_paste'", "paste-cut");
        await completedTask(before, "move", "cut-a");
      } finally { await closeIfStill(handle); }
      await wait(async () => (await listNames(mvDir)).includes(nameA) && !(await listNames(dstDir)).includes(nameA), "the entry moved from dst to mv");
      assert.equal(await digestOf(`${mvDir}/${nameA}`), digestA, "moved bytes equal the original digest");
      assert.equal(await rawKey(), null, "a cut paste removes the internal clipboard key");
      clip.steps.push("menu-cut-paste");
      // 3. keyboard parity: Ctrl+C then Ctrl+V of B reaches the same internal clipboard and paste path, no native clipboard is read
      const keyOnRow = async (rowPath, key, label) => evalFiles(`key-${label}`, `const row = document.querySelector('[data-path=' + JSON.stringify(${JSON.stringify(rowPath)}) + ']');
        if (!row) throw new Error('ROW_MISSING');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        row.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: true, bubbles: true, cancelable: true }));
        return { sent: true };`);
      await command("files.navigate", { path: srcDir }); await settled(srcDir, "src for keyboard");
      await keyOnRow(`${srcDir}/${nameB}`, "c", "copy");
      await wait(async () => { const raw = await rawKey(); return raw && JSON.parse(raw).mode === "copy" ? raw : null; }, "Ctrl+C filled the internal clipboard");
      assert.deepEqual(JSON.parse(await rawKey()), { mode: "copy", paths: [`${srcDir}/${nameB}`] });
      await command("files.navigate", { path: dstDir }); await settled(dstDir, "dst for keyboard");
      assert.ok(!(await listNames(dstDir)).includes(nameB), "destination absence before Ctrl+V");
      const kb = await knownTasks();
      await keyOnRow(`${dstDir}/harmless-${unique}.txt`, "v", "paste");
      await completedTask(kb, "copy", "ctrl-v-b");
      await wait(async () => (await listNames(dstDir)).includes(nameB), "Ctrl+V pasted B into dst");
      assert.equal(await digestOf(`${dstDir}/${nameB}`), digestB, "keyboard pasted bytes equal the original digest");
      assert.equal(await digestOf(`${srcDir}/${nameB}`), digestB);
      clip.steps.push("keyboard-copy-paste");
      }
      if (phase === "clipboard-same") {
        // same-folder copy never reaches the native Replace confirmation: the server names the copy "<stem> (Copy)<ext>" then "(Copy 2)"
        const copy1 = `${unique}-a (Copy).txt`, copy2 = `${unique}-a (Copy 2).txt`;
        await command("files.navigate", { path: srcDir }); await settled(srcDir, "src same-folder");
        const initial = (await listNames(srcDir)).sort();
        assert.ok(!initial.includes(copy1) && !initial.includes(copy2), "copy names absent before the run");
        await menuAction(`${srcDir}/${nameA}`, "file_copy", "same-copy");
        assert.deepEqual(JSON.parse(await rawKey()), { mode: "copy", paths: [`${srcDir}/${nameA}`] });
        for (const [expected, label] of [[copy1, "paste-1"], [copy2, "paste-2"]]) {
          await new Promise(resolve => setTimeout(resolve, 700));   // the app ignores a second paste inside its 500 ms guard
          const handle = await menuOn(`${srcDir}/${nameA}`, label);
          try {
            const before = await knownTasks();
            await clickMenu(handle, "node.dataset.commandId === 'file_paste'", label);
            await completedTask(before, "copy", label);
          } finally { await closeIfStill(handle); }
          await wait(async () => (await listNames(srcDir)).includes(expected), `${label}: ${expected} appears`);
          assert.equal(await digestOf(`${srcDir}/${expected}`), digestA, `${label}: duplicate bytes equal the original digest`);
          assert.equal(await digestOf(`${srcDir}/${nameA}`), digestA, `${label}: the source is intact`);
          assert.equal(JSON.parse(await rawKey()).mode, "copy", `${label}: a copy leaves the clipboard in place`);
          assert.equal((await overlayState()).activeComponent, null, `${label}: no popup, so no native Replace was raised`);
        }
        const finalNames = (await listNames(srcDir)).sort();
        assert.deepEqual(finalNames, [...initial, copy1, copy2].sort(), "exactly the two duplicates were added, nothing replaced");
        clip.steps.push("same-folder-copy", "same-folder-copy-2");
        clip.duplicates = [copy1, copy2];
      }
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase.startsWith("create")) {
      // Empty-area context menu New Folder... and New File... through the exact menu handle, then the web inline editor (no native
      // prompt). The names are unique, so no replace confirmation is reachable. Only the two exact entries are created.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-new-${randomUUID()}`;
      const base = `${folder}/create`;
      const dirName = `${unique}-dir`, fileName = `${unique}-file.txt`;
      const listing = async () => (await rpc("FileManagerRpc.listDirectory", { directoryPath: base, showHidden: true })).files;
      const created = record.create = { unique, steps: [] };
      await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "create" });
      await command("files.navigate", { path: base }); await settled(base, "create folder");
      // "create" runs in an EMPTY folder (the natural place for a new folder); "create-seeded" first adds one harmless owned row
      const seeded = phase === "create-seeded";
      if (seeded) await rpc("FileManagerRpc.writeFile", { filePath: `${base}/seed-${unique}.txt`, content: "seed\n" });
      await command("files.refresh"); await settled(base, "create folder after seeding");
      created.seeded = seeded;
      const seedNames = seeded ? [`seed-${unique}.txt`] : [];
      assert.deepEqual((await listing()).map(item => item.name), seedNames, "the owned folder starts as expected");
      const emptyAreaMenu = async label => {
        assert.equal((await overlayState()).activeComponent, null, `${label}: no popup is open`);
        const file = path.join(scratch, `empty-menu-${label}.json`);
        await writeFile(file, JSON.stringify({ steps: [{ action: "contextmenu", selector: ".ofm-browser" }] }));
        await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
        const st = await wait(async () => { const current = await overlayState(); return current.activeComponent === "context_menu" && current.target?.requestId ? current : null; }, `${label}: the empty-area menu opens`);
        assert.equal(st.menu?.appId, "org.appmage.Files");
        return { requestId: st.target.requestId, generation: st.target.generation };
      };
      const closeIfStill = async handle => {
        const current = await overlayState();
        if (current.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" });
      };
      const createVia = async (commandId, typedName, label) => {
        const handle = await emptyAreaMenu(label);
        created[`${label}Items`] = (await evalFiles(`empty-items-${label}`, "return [...document.querySelectorAll('[data-command-id]')].map(node => node.dataset.commandId);").catch(() => null));
        try { await clickMenu(handle, `node.dataset.commandId === ${JSON.stringify(commandId)}`, label); } finally { await closeIfStill(handle); }
        await wait(async () => (await evalFiles(`inline-probe-${label}`, "return { editing: Boolean(document.querySelector('.ofm-inline-editor-input')) };")).editing, `${label}: the inline editor appears`);
        const typed = await evalFiles(`inline-commit-${label}`, `const input = document.querySelector('.ofm-inline-editor-input');
          if (!input) throw new Error('INLINE_EDITOR_MISSING');
          input.value = ${JSON.stringify(typedName)};
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
          return { committed: true };`);
        assert.deepEqual(typed, { committed: true });
      };
      await createVia("folder_new", dirName, "new-folder");
      const madeDir = await wait(async () => (await listing()).find(item => item.name === dirName) || null, "the new folder exists");
      assert.equal(madeDir.isDir, true, "New Folder created a directory");
      created.steps.push("menu-new-folder");
      await settled(base, "after new folder");
      await createVia("file_new", fileName, "new-file");
      const madeFile = await wait(async () => (await listing()).find(item => item.name === fileName) || null, "the new file exists");
      assert.equal(madeFile.isDir, false, "New File created a file");
      assert.equal(madeFile.size, 0, "the new file is empty");
      assert.equal(await rpc("FileManagerRpc.getFileDigest", { filePath: `${base}/${fileName}` }).then(value => value.sha256), "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "the empty file digest");
      created.steps.push("menu-new-file");
      assert.deepEqual((await listing()).map(item => item.name).sort(), [...seedNames, dirName, fileName].sort(), "exactly the two entries were created");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "archive") {
      // Real context menu Compress to ZIP, then Extract Here, on one owned UUID fixture. The archive is moved to a second owned folder by
      // the RPC between the two clicks (setup, not under test) so Extract Here never collides with the source name and the native Replace
      // confirmation is never reachable. Exact handles, completed compress and extract tasks, independent digests.
      const { randomUUID } = await import("node:crypto");
      const { menuOn, closeIfStill } = menuHelpers();
      const unique = `appmage-arc-${randomUUID()}`;
      const base = `${folder}/arc`, srcDir = `${base}/src`, dstDir = `${base}/dst`;
      const name = `${unique}.txt`, zipName = `${name}.zip`;
      const listNames = async directory => (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true })).files.map(item => item.name);
      const digestOf = async file => (await rpc("FileManagerRpc.getFileDigest", { filePath: file })).sha256;
      const tasks = async () => await rpc("TaskRunnerRpc.listTasks", {});
      const arc = record.archive = { unique, steps: [], tasks: [] };
      for (const [parent, dir] of [[folder, "arc"], [base, "src"], [base, "dst"]]) await rpc("FileManagerRpc.createDirectory", { parentPath: parent, name: dir });
      await rpc("FileManagerRpc.writeFile", { filePath: `${srcDir}/${name}`, content: `archive fixture ${unique}\n`.repeat(40) });
      const digest = await digestOf(`${srcDir}/${name}`);
      arc.digest = digest;
      // The owning task is identified by the fixture, not by type and novelty: its own per-entry results must carry the unique fixture
      // name, and exactly one new task may match, so a concurrent task of the same type can never supply a false completion.
      const ownedBy = task => JSON.stringify(task.metadata?.results ?? []).includes(unique);
      const completed = async (before, type, label) => {
        const found = await wait(async () => {
          const matching = (await tasks()).filter(task => !before.has(task.id) && task.type === type && ownedBy(task));
          assert.ok(matching.length <= 1, `${label}: more than one new ${type} task carries the fixture identity`);
          return matching.length === 1 && ["completed", "done"].includes(matching[0].status) ? matching[0] : null;
        }, `${label}: the fixture's own ${type} task completes`, 30000);
        const results = found.metadata.results;
        assert.ok(results.length >= 1 && results.every(item => item.state !== "failed" && item.state !== "cancelled"), `${label}: every entry result is accepted`);
        arc.tasks.push({ label, type, status: found.status, id: found.id, resultPaths: results.map(item => String(item.path).slice(0, 120)), resultStates: results.map(item => item.state) });
      };
      const known = async () => new Set((await tasks()).map(task => task.id));
      const click = async (rowPath, commandId, label) => {
        const handle = await menuOn(rowPath, label);
        try { await clickMenu(handle, `node.dataset.commandId === ${JSON.stringify(commandId)}`, label); } finally { await closeIfStill(handle); }
      };
      // 1. Compress to ZIP
      await command("files.navigate", { path: srcDir }); await settled(srcDir, "archive src");
      assert.ok(!(await listNames(srcDir)).includes(zipName), "the archive name is absent before the click");
      let before = await known();
      await click(`${srcDir}/${name}`, "file_compress", "compress");
      await completed(before, "compress", "compress");
      await wait(async () => (await listNames(srcDir)).includes(zipName), "the archive appears next to the source");
      const zipInfo = (await rpc("FileManagerRpc.listDirectory", { directoryPath: srcDir, showHidden: true })).files.find(item => item.name === zipName);
      assert.ok(zipInfo && zipInfo.size > 0, "the archive has bytes");
      arc.zipBytes = zipInfo.size;
      assert.equal(await digestOf(`${srcDir}/${name}`), digest, "the source is intact after compress");
      assert.deepEqual((await listNames(srcDir)).sort(), [name, zipName].sort(), "only the archive was added");
      arc.steps.push("menu-compress");
      // setup: move the archive to the empty owned folder (not under test)
      await rpc("FileManagerRpc.renameOrMove", { sourcePath: `${srcDir}/${zipName}`, targetPath: `${dstDir}/${zipName}` });
      await command("files.navigate", { path: dstDir }); await settled(dstDir, "archive dst");
      assert.deepEqual(await listNames(dstDir), [zipName], "dst holds only the archive");
      // 2. Extract Here
      before = await known();
      await click(`${dstDir}/${zipName}`, "file_extract", "extract");
      await completed(before, "extract", "extract");
      await wait(async () => (await listNames(dstDir)).includes(name), "the extracted entry appears");
      assert.equal(await digestOf(`${dstDir}/${name}`), digest, "extracted bytes equal the original digest");
      assert.deepEqual((await listNames(dstDir)).sort(), [name, zipName].sort(), "only the extracted entry was added");
      arc.steps.push("menu-extract");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "closure") {
      // ONE combined, reversible gate for the remaining software-only Files bindings: View menu Sort By / Reverse Order / View Mode
      // submenus and New Tab / Close Tab rendered rows, Ctrl+T / Ctrl+W / Ctrl+A / Backspace / Ctrl+F, sidebar places, the New Window
      // menu item, and a synthetic drag-and-drop move. Refuses a nonempty selection and a popup; restores every captured original.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-closure-${randomUUID()}`;
      const dir = `${folder}/closure`, subDir = `${dir}/sub`, dndSrc = `${dir}/dnd-src`, dndDst = `${dir}/dnd-dst`;
      const files = [`${unique}-a.txt`, `${unique}-b.txt`, `${unique}-c.txt`];
      const cl = record.closure = { unique, steps: [], skipped: [], menuRows: {} };
      for (const [parent, name] of [[folder, "closure"], [dir, "sub"], [dir, "dnd-src"], [dir, "dnd-dst"]]) await rpc("FileManagerRpc.createDirectory", { parentPath: parent, name });
      for (const [index, name] of files.entries()) await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${name}`, content: `${"closure fixture ".repeat(4)}${index} ${unique}\n` });
      assert.equal(originalFiles.selection?.count, 0, "Refuse a nonempty user selection (captured at the start)");
      assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup");
      await command("files.navigate", { path: dir }); await settled(dir, "closure folder");
      const rows = async () => (semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.entries", input: {} })]), target, "app.state.read").data.value.rows || []);
      // a selection that appeared after the start can only come from this run's own folder; anything else is refused, never cleared
      const preSelected = (await rows()).filter(row => row.selected);
      cl.preSelected = preSelected.map(row => row.name);
      assert.ok(preSelected.every(row => String(row.path).startsWith(`${folder}/`)), "any selection present belongs to this run's fixture folder");
      if (preSelected.length) await command("files.selection.set", { paths: [] });
      await wait(async () => (await filesState()).selection.count === 0, "the run starts with an empty selection");
      const original = await filesState();
      const overlayEval = async (name, body) => {
        const file = path.join(scratch, `${name}.js`);
        await writeFile(file, body);
        const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
        return result?.results ? result.results[0]?.value : result;
      };
      // a rendered application menu path: each segment is clicked on the exact overlay handle; submenu parents expand, the leaf runs
      const menuPath = async (segments, check, label) => {
        await evalFiles(`cl-button-${label}`, `const button = document.querySelector('.oas-menu-button'); if (!button || button.disabled) throw new Error('MENU_BUTTON_UNAVAILABLE'); button.click(); return { clicked: true };`);
        const st = await wait(async () => { const current = await overlayState(); return ["context_menu", "app_shell_menu"].includes(current.activeComponent) && current.target?.requestId && current.menu?.type === "app-shell-menu" ? current : null; }, `${label}: the application menu opens`);
        const handle = { requestId: st.target.requestId, generation: st.target.generation };
        try {
          for (const [index, segment] of segments.entries()) {
            const last = index === segments.length - 1;
            const row = await wait(async () => {
              try {
                return await overlayEval(`cl-row-${label}-${index}`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
                  if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
                  const all = [...new Set([...document.querySelectorAll('[data-command-id], .os-context-menu button, .os-context-menu [role="menuitem"]')])].filter(node => node.isConnected && !node.disabled);
                  const text = node => (node.textContent || '').trim();
                  let nodes = all.filter(node => text(node) === ${JSON.stringify(segment)});
                  if (nodes.length === 0) nodes = all.filter(node => text(node).startsWith(${JSON.stringify(segment)}));
                  if (nodes.length === 0) return null;
                  if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
                  nodes[0].click(); return { clicked: true, text: text(nodes[0]).slice(0, 40) };`);
              } catch (error) { if (/AMBIGUOUS|STALE/u.test(error.message)) throw error; return null; }
            }, `${label}: the menu row ${segment} is present`, 6000);
            cl.menuRows[`${label}.${segment}`] = row.text;
            if (!last) await sleep(150);
          }
        } finally {
          const current = await overlayState().catch(() => null);
          if (current?.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" }).catch(() => {});
        }
        await wait(check, `${label}: the rendered menu path had its effect`);
        await wait(async () => (await overlayState()).activeComponent === null, `${label}: no popup is left open`);
      };
      const hotkey = (key, extra = "ctrlKey: true") => evalFiles(`cl-key-${key}`, `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ${extra}, bubbles: true, cancelable: true })); return { sent: true };`);
      // 1. Sort By and View Mode submenus, Reverse Order
      const o = original;
      await menuPath(["Sort By", "Size"], async () => (await filesState()).sort.by === "size", "sort-size");
      await menuPath(["Sort By", "Reverse Order"], async () => (await filesState()).sort.order !== (o.sort.order), "sort-reverse");
      await command("files.sort.set", { by: o.sort.by, order: o.sort.order });   // restoration, not under test
      cl.steps.push("menu-sort-by", "menu-reverse-order");
      const otherView = o.view === "grid" ? "icon" : "grid";
      await menuPath(["View Mode", otherView === "grid" ? "Grid View" : "Icon View"], async () => (await filesState()).view === otherView, "view-mode");
      await command("files.view.set", { mode: o.view });
      cl.steps.push("menu-view-mode");
      // 2. tabs: menu New Tab then Ctrl+W, Ctrl+T then menu Close Tab; the exact original inventory returns each time
      const tabIds = async () => (await filesState()).tabs.map(tab => tab.id);
      const originalTabs = await tabIds();
      await menuPath(["New Tab"], async () => (await tabIds()).length === originalTabs.length + 1, "menu-new-tab");
      assert.notEqual((await filesState()).activeTabId, o.activeTabId, "the new tab is active");
      await hotkey("w");
      await wait(async () => JSON.stringify(await tabIds()) === JSON.stringify(originalTabs), "Ctrl+W closed the new active tab");
      await hotkey("t");
      await wait(async () => (await tabIds()).length === originalTabs.length + 1, "Ctrl+T opened a tab");
      await menuPath(["Close Tab"], async () => JSON.stringify(await tabIds()) === JSON.stringify(originalTabs), "menu-close-tab");
      await wait(async () => (await filesState()).activeTabId === o.activeTabId, "the original tab is active again");
      cl.steps.push("menu-new-tab", "ctrl-w", "ctrl-t", "menu-close-tab");
      // 3. Ctrl+A selects every entry; restored empty
      await hotkey("a");
      const total = (await rows()).length;
      await wait(async () => (await filesState()).selection.count === total, "Ctrl+A selected every listed entry");
      assert.ok(total >= files.length, "the fixture entries are among them");
      await command("files.selection.set", { paths: [] });
      await wait(async () => (await filesState()).selection.count === 0, "the selection is empty again");
      cl.steps.push("ctrl-a");
      // 4. Backspace goes to the parent folder
      await command("files.navigate", { path: subDir }); await settled(subDir, "closure sub folder");
      await hotkey("Backspace", "ctrlKey: false");
      await wait(async () => (await filesState()).path === dir, "Backspace went to the parent folder");
      cl.steps.push("backspace-parent");
      // 5. Ctrl+F focuses the search box
      await hotkey("f");
      const focused = await wait(async () => (await evalFiles("cl-focus", `const instances = app.layoutEngine?.componentManager?.componentInstances;
        const list = instances instanceof Map ? [...instances.values()] : Object.values(instances || {});
        const component = list.find(item => item?.constructor?.name === 'OsFileManagerApp');
        return { focused: Boolean(component && component.searchInput && document.activeElement === component.searchInput) };`)).focused, "Ctrl+F focused the search box");
      await evalFiles("cl-blur", "document.activeElement && document.activeElement.blur && document.activeElement.blur(); return { blurred: true };");
      assert.ok(focused);
      cl.steps.push("ctrl-f");
      // 6. sidebar places other than Home: up to two real folders, each clicked and read back
      const places = await evalFiles("cl-places", `return [...document.querySelectorAll('.ofm-sidebar-item[data-path]')].map(node => node.dataset.path).filter(Boolean);`);
      const home2 = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
      const picked = [];
      for (const place of places) {
        if (picked.length >= 2) break;
        if (place === home2 || place === dir || /\/Trash\//u.test(place) || !place.startsWith("/")) continue;
        try { await rpc("FileManagerRpc.listDirectory", { directoryPath: place, showHidden: false }); picked.push(place); } catch { /* not a listable place */ }
      }
      for (const place of picked) {
        await evalFiles("cl-place", `const item = [...document.querySelectorAll('.ofm-sidebar-item[data-path]')].find(node => node.dataset.path === ${JSON.stringify(place)}); if (!item) throw new Error('PLACE_MISSING'); item.click(); return { clicked: true };`);
        await wait(async () => (await filesState()).path === place, `the sidebar place ${place.split("/").pop()} opened`);
      }
      cl.places = picked.map(place => place.split("/").pop());
      if (picked.length === 0) cl.skipped.push("sidebar-places: no listable place other than Home and the fixture was present");
      else cl.steps.push("sidebar-places");
      await command("files.navigate", { path: dir }); await settled(dir, "back to the closure folder");
      // 7. drag and drop: synthetic events; the drop handler moves the dragged file into the current folder
      await command("files.navigate", { path: dndDst }); await settled(dndDst, "dnd destination");
      const movedName = `${unique}-dnd.txt`;
      await rpc("FileManagerRpc.writeFile", { filePath: `${dndSrc}/${movedName}`, content: `drag fixture ${unique}\n` });
      const dndDigest = (await rpc("FileManagerRpc.getFileDigest", { filePath: `${dndSrc}/${movedName}` })).sha256;
      const dropped = await evalFiles("cl-drop", `const container = document.querySelector('.ofm-browser'); if (!container) throw new Error('BROWSER_MISSING');
        const uri = 'file://' + ${JSON.stringify(`${dndSrc}/${movedName}`)};
        const data = { 'text/uri-list': uri, 'text/plain': ${JSON.stringify(`${dndSrc}/${movedName}`)} };
        const transfer = { types: Object.keys(data), getData: type => data[type] || '', setData() {}, dropEffect: 'move', effectAllowed: 'copyMove' };
        const event = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: transfer });
        container.dispatchEvent(event);
        return { dispatched: true };`);
      assert.deepEqual(dropped, { dispatched: true });
      await wait(async () => (await rpc("FileManagerRpc.listDirectory", { directoryPath: dndDst, showHidden: true })).files.some(item => item.name === movedName), "the dropped file arrived in the current folder");
      assert.equal((await rpc("FileManagerRpc.getFileDigest", { filePath: `${dndDst}/${movedName}` })).sha256, dndDigest, "moved bytes equal the original digest");
      assert.equal((await rpc("FileManagerRpc.listDirectory", { directoryPath: dndSrc, showHidden: true })).files.some(item => item.name === movedName), false, "the source no longer holds it");
      cl.steps.push("drop-move");
      cl.dragMode = "synthetic drop event with a stub DataTransfer on the browser container";
      await command("files.navigate", { path: dir }); await settled(dir, "closure folder again");
      // 8. New Window menu item: a second window, if one appears, is closed by its exact id and captured incarnation only
      const filesWindows = async () => (await rpc("DesktopWindowRpc.listWindows", {})).filter(item => item.appId === "org.appmage.Files").map(item => ({ id: item.id, windowInstanceId: item.windowInstanceId, nativeIncarnation: item.nativeIncarnation }));
      const windowsBefore = await filesWindows();
      await menuPath(["New Window"], async () => true, "menu-new-window");
      await sleep(3000);
      const windowsAfter = await filesWindows();
      const created = windowsAfter.filter(item => !windowsBefore.some(old => old.id === item.id && old.nativeIncarnation === item.nativeIncarnation));
      cl.newWindow = { before: windowsBefore.length, after: windowsAfter.length, created: created.length };
      for (const item of created) {
        await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
      }
      if (created.length) await wait(async () => (await filesWindows()).length === windowsBefore.length, "the extra Files window was closed", 15000);
      assert.equal(JSON.stringify(await filesWindows()), JSON.stringify(windowsBefore), "the Files window inventory is exactly the original");
      cl.steps.push("menu-new-window");
      const fin = await filesState();
      assert.deepEqual([fin.view, fin.sort, fin.showHidden, fin.panels, fin.selection.count, JSON.stringify(await tabIds())], [o.view, o.sort, o.showHidden, o.panels, 0, JSON.stringify(originalTabs)], "view, sort, hidden, panels, selection and the tab inventory are back at their originals");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "viewmenu") {
      // The rendered application (View) menu route proven for the drawer, reused for Sidebar and Preview Panel; the wide-preview button in
      // the preview header; and Ctrl+R / Ctrl+H / Ctrl+P through the document-level hotkey manager. Everything is reversible and the end
      // state is asserted equal to the captured originals. A nonempty user selection was refused at the start.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-view-${randomUUID()}`;
      const dir = `${folder}/view`;
      const aName = `${unique}-a.txt`, hiddenName = `.${unique}-hidden`, lateName = `${unique}-late.txt`;
      const vm = record.viewMenu = { unique, steps: [], menuRows: {} };
      await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "view" });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${aName}`, content: `view fixture ${unique}\n` });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${hiddenName}`, content: "hidden\n" });
      await command("files.navigate", { path: dir }); await settled(dir, "view folder");
      const entryRows = async () => (semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.entries", input: {} })]), target, "app.state.read").data.value.rows || []);
      const overlayEval = async (name, body) => {
        const file = path.join(scratch, `${name}.js`);
        await writeFile(file, body);
        const result = await cli(["ui", "eval", file, "--surface", overlayHost.controllerInstanceId]);
        return result?.results ? result.results[0]?.value : result;
      };
      const renderedMenuRow = async (label, check) => {
        await evalFiles(`vm-button-${label}`, `const button = document.querySelector('.oas-menu-button'); if (!button || button.disabled) throw new Error('MENU_BUTTON_UNAVAILABLE'); button.click(); return { clicked: true };`);
        const st = await wait(async () => { const current = await overlayState(); return ["context_menu", "app_shell_menu"].includes(current.activeComponent) && current.target?.requestId && current.menu?.type === "app-shell-menu" ? current : null; }, `${label}: the application menu opens`);
        const handle = { requestId: st.target.requestId, generation: st.target.generation };
        try {
          const row = await overlayEval(`vm-row-${label}`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
            if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(handle.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(handle.generation)}) throw new Error('STALE_TARGET');
            const nodes = [...document.querySelectorAll('[data-command-id]')].filter(node => node.isConnected && !node.disabled && (node.textContent || '').trim().startsWith(${JSON.stringify(label)}));
            if (nodes.length !== 1) throw new Error('AMBIGUOUS_TARGET:' + nodes.length);
            nodes[0].click(); return { clicked: true, text: (nodes[0].textContent || '').trim().slice(0, 40) };`);
          vm.menuRows[label] = row.text;
        } finally {
          const current = await overlayState().catch(() => null);
          if (current?.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" }).catch(() => {});
        }
        await wait(check, `${label}: the rendered menu row had its effect`);
        await wait(async () => (await overlayState()).activeComponent === null, `${label}: no popup is left open`);
      };
      assert.equal((await overlayState()).activeComponent, null, "Refuse a user owned active popup");
      const original = await filesState();
      assert.equal(original.selection.count, 0, "Refuse a nonempty selection");
      // 1. Sidebar and Preview Panel through the rendered View menu, each toggled and restored
      await renderedMenuRow("Sidebar", async () => (await filesState()).panels.sidebar === !original.panels.sidebar);
      await renderedMenuRow("Sidebar", async () => (await filesState()).panels.sidebar === original.panels.sidebar);
      vm.steps.push("menu-sidebar");
      await renderedMenuRow("Preview Panel", async () => (await filesState()).panels.preview === !original.panels.preview);
      await renderedMenuRow("Preview Panel", async () => (await filesState()).panels.preview === original.panels.preview);
      vm.steps.push("menu-preview-panel");
      // 2. wide preview: the preview header button needs the panel open and a selected file
      if (!original.panels.preview) await command("files.panels.set", { preview: true });   // setup only
      if (original.panels.rightTab !== "preview") await command("files.panels.set", { rightTab: "preview" });   // setup only
      await command("files.selection.set", { paths: [`${dir}/${aName}`] });                // setup only; restored below
      await wait(async () => (await evalFiles("vm-wide-probe", "return { present: Boolean(document.querySelector('.ofm-preview-tool-btn .bi-layout-sidebar-inset-reverse')) };")).present, "the preview header's wide button is rendered");
      const wideClick = () => evalFiles("vm-wide", `const icon = document.querySelector('.ofm-preview-tool-btn .bi-layout-sidebar-inset-reverse'); const button = icon && icon.closest('button'); if (!button) throw new Error('WIDE_BUTTON_MISSING'); button.click(); return { clicked: true };`);
      await wideClick();
      await wait(async () => (await filesState()).panels.widePreview === !original.panels.widePreview, "the wide button flipped the preview width");
      await wideClick();
      await wait(async () => (await filesState()).panels.widePreview === original.panels.widePreview, "the second click restored the width");
      vm.steps.push("wide-preview");
      await command("files.selection.set", { paths: [] });
      await wait(async () => (await filesState()).selection.count === 0, "the selection is empty again");
      // 3. hotkeys: document-level, no element focus, synthetic keydown with ctrl
      const hotkey = key => evalFiles(`vm-key-${key}`, `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: true, bubbles: true, cancelable: true })); return { sent: true };`);
      const loadBefore = (await filesState()).load.loadId;
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${lateName}`, content: "late\n" });
      await hotkey("r");
      await wait(async () => { const current = await filesState(); return current.load.loadId > loadBefore && current.load.phase === "ready"; }, "Ctrl+R started a new load");
      await wait(async () => (await entryRows()).some(row => row.name === lateName), "Ctrl+R listed the entry added behind the browser");
      vm.steps.push("ctrl-r");
      const hiddenStart = (await filesState()).showHidden;
      await hotkey("h");
      await wait(async () => (await filesState()).showHidden === !hiddenStart, "Ctrl+H flipped hidden files");
      await wait(async () => (await entryRows()).some(row => row.name === hiddenName) === !hiddenStart, "the listing follows Ctrl+H");
      await hotkey("h");
      await wait(async () => (await filesState()).showHidden === hiddenStart, "a second Ctrl+H restored hidden files");
      vm.steps.push("ctrl-h");
      const previewStart = (await filesState()).panels.preview;
      await hotkey("p");
      await wait(async () => (await filesState()).panels.preview === !previewStart, "Ctrl+P flipped the preview panel");
      await hotkey("p");
      await wait(async () => (await filesState()).panels.preview === previewStart, "a second Ctrl+P restored it");
      vm.steps.push("ctrl-p");
      const fin = await filesState();
      assert.deepEqual([fin.showHidden, fin.panels, fin.selection.count], [original.showHidden, original.panels, 0], "hidden files, every panel setting and the selection are back at their originals");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "bindings") {
      // Real toolbar, header and row bindings for Refresh, hidden files, the preview panel and right tabs, row selection and the preview
      // read, each effect read back through files.state / files.entries and the preview DOM. Reversible; a nonempty user selection is
      // refused up front (asserted at the start) and every setting is restored to its captured original.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-bind-${randomUUID()}`;
      const dir = `${folder}/bind`;
      const marker = `bind-marker-${unique}`;
      const aName = `${unique}-a.txt`, bName = `${unique}-b.txt`, hiddenName = `.${unique}-hidden`, lateName = `${unique}-late.txt`;
      const bind = record.bindings = { unique, steps: [] };
      await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "bind" });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${aName}`, content: `${marker}\nsecond line\n` });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${bName}`, content: "b\n" });
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${hiddenName}`, content: "hidden\n" });
      await command("files.navigate", { path: dir }); await settled(dir, "bindings folder");
      const entryNames = async () => (semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.entries", input: {} })]), target, "app.state.read").data.value.rows || []);
      const clickWhere = (label, body) => evalFiles(`bind-${label}`, `${body}\n return { clicked: true };`);
      const toolbar = icon => `const button = [...document.querySelectorAll('.ofm-toolbar-btn, .ofm-nav-btn')].find(node => node.querySelector('.bi-${icon}')); if (!button || button.disabled) throw new Error('BUTTON_UNAVAILABLE ${icon}'); button.click();`;
      // 1. Refresh button: a new load of the same folder, and an entry added behind the browser's back is listed
      const before = (await filesState()).load.loadId;
      await rpc("FileManagerRpc.writeFile", { filePath: `${dir}/${lateName}`, content: "late\n" });
      await clickWhere("refresh", toolbar("arrow-clockwise"));
      await wait(async () => { const current = await filesState(); return current.load.loadId > before && current.load.phase === "ready" ? current : null; }, "the Refresh button started a new load");
      await wait(async () => (await entryNames()).some(row => row.name === lateName), "the refreshed listing shows the entry added behind its back");
      bind.steps.push("refresh");
      // 2. hidden-files toggle
      assert.equal((await filesState()).showHidden, originalFiles.showHidden === true, "hidden files start at the original setting");
      assert.equal((await entryNames()).some(row => row.name === hiddenName), originalFiles.showHidden === true, "the dot file starts as the original setting implies");
      await clickWhere("hidden-on", toolbar("eye"));
      await wait(async () => (await filesState()).showHidden === !(originalFiles.showHidden === true), "the hidden toggle flipped the setting");
      await wait(async () => (await entryNames()).some(row => row.name === hiddenName) === !(originalFiles.showHidden === true), "the listing follows the hidden setting");
      await clickWhere("hidden-off", toolbar("eye"));
      await wait(async () => (await filesState()).showHidden === (originalFiles.showHidden === true), "the second click restored the setting");
      bind.steps.push("hidden-toggle");
      // 3. preview panel toggle and the right tabs
      const originalPanels = (await filesState()).panels;
      await clickWhere("preview-toggle", toolbar("layout-sidebar-reverse"));
      await wait(async () => (await filesState()).panels.preview === !originalPanels.preview, "the preview toggle flipped the panel");
      await clickWhere("preview-toggle-back", toolbar("layout-sidebar-reverse"));
      await wait(async () => (await filesState()).panels.preview === originalPanels.preview, "the second click restored the panel");
      if (!originalPanels.preview) await command("files.panels.set", { preview: true });   // setup only: the right tabs need the panel open
      const tab = label => `const tab = [...document.querySelectorAll('.ofm-right-tab')].find(node => (node.textContent || '').trim() === ${JSON.stringify(label)}); if (!tab) throw new Error('RIGHT_TAB_MISSING'); tab.click();`;
      await clickWhere("tab-properties", tab("Properties"));
      await wait(async () => (await filesState()).panels.rightTab === "properties", "the Properties tab was selected");
      await clickWhere("tab-preview", tab("Preview"));
      await wait(async () => (await filesState()).panels.rightTab === "preview", "the Preview tab was selected");
      bind.steps.push("preview-toggle", "right-tabs");
      // 4. row click selection and the preview read of the selected text file
      assert.equal((await filesState()).selection.count, 0, "no selection before the click");
      const rowClick = (path, ctrl) => evalFiles("bind-row", `const row = document.querySelector('[data-path=' + JSON.stringify(${JSON.stringify(path)}) + ']'); if (!row) throw new Error('ROW_MISSING');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: ${ctrl ? "true" : "false"} })); return { clicked: true };`);
      await rowClick(`${dir}/${aName}`, false);
      await wait(async () => (await filesState()).selection.count === 1, "a row click selected exactly one entry");
      assert.deepEqual((await entryNames()).filter(row => row.selected).map(row => row.name), [aName], "the selected entry is the clicked row");
      let preview = null;
      for (const until = Date.now() + 10000; Date.now() < until && !(preview || "").includes(marker);) {
        preview = await evalFiles("bind-preview", "return document.querySelector('.ofm-preview-text')?.textContent ?? null;");
        if (!(preview || "").includes(marker)) await sleep(150);
      }
      assert.ok((preview || "").includes(marker), "the preview panel shows the selected file's own content");
      const bytes = await rpc("FileManagerRpc.readFile", { filePath: `${dir}/${aName}` });
      assert.ok(String(bytes.content).includes(marker), "the independent read agrees with the preview");
      await rowClick(`${dir}/${bName}`, true);
      await wait(async () => (await filesState()).selection.count === 2, "a Ctrl+click added the second entry");
      assert.deepEqual((await entryNames()).filter(row => row.selected).map(row => row.name).sort(), [aName, bName].sort());
      await command("files.selection.set", { paths: [] });   // restoration of the original empty selection, not under test
      await wait(async () => (await filesState()).selection.count === 0, "the selection is empty again");
      bind.steps.push("row-selection", "preview-read");
      const fin = await filesState();
      assert.deepEqual([fin.showHidden, fin.panels.preview, fin.panels.rightTab], [originalFiles.showHidden === true, originalFiles.panels.preview, originalFiles.panels.rightTab], "hidden files and panels are back at their originals");
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "formats") {
      // Structured Files commands only (the menu offers ZIP only, so no tar menu claim): files.archive.compress to tar.gz and tar.xz, then
      // files.archive.extract into an owned empty destination. The exact returned task id is read back from the task service, its own
      // metadata results must name the fixture and be created/extracted, and the source and extracted digests are read independently.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-fmt-${randomUUID()}`;
      const base = `${folder}/fmt`, srcDir = `${base}/src`;
      const members = [`${unique}-a.txt`, `${unique}-b.txt`];
      const digestOf = async file => (await rpc("FileManagerRpc.getFileDigest", { filePath: file })).sha256;
      const listNames = async directory => (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true })).files.map(item => item.name).sort();
      const taskById = async id => (await rpc("TaskRunnerRpc.listTasks", {})).find(task => task.id === id) || null;
      const fmt = record.formats = { unique, runs: [] };
      for (const [parent, name] of [[folder, "fmt"], [base, "src"], [base, "out-tar-gz"], [base, "out-tar-xz"]]) await rpc("FileManagerRpc.createDirectory", { parentPath: parent, name });
      const digests = {};
      for (const [index, member] of members.entries()) {
        await rpc("FileManagerRpc.writeFile", { filePath: `${srcDir}/${member}`, content: `format fixture ${index} ${unique}\n`.repeat(200) });
        digests[member] = await digestOf(`${srcDir}/${member}`);
      }
      fmt.digests = digests;
      const owning = async (taskId, type, label) => {
        assert.ok(typeof taskId === "string" && taskId.length > 0, `${label}: the command returned its exact task id`);
        const task = await wait(async () => { const found = await taskById(taskId); return found && ["completed", "done"].includes(found.status) ? found : null; }, `${label}: the returned task completes`, 30000);
        assert.equal(task.type, type, `${label}: the task type`);
        const results = task.metadata?.results ?? [];
        assert.ok(results.length >= 1 && results.every(item => ["created", "extracted"].includes(item.state)), `${label}: every result is created or extracted`);
        assert.ok(JSON.stringify(results).includes(unique), `${label}: the task's own results name the fixture`);
        return { id: task.id, type: task.type, status: task.status, states: results.map(item => item.state), paths: results.map(item => String(item.path).slice(0, 140)) };
      };
      for (const format of ["tar.gz", "tar.xz"]) {
        const archiveName = `${unique}.${format}`, archivePath = `${srcDir}/${archiveName}`, out = `${base}/out-${format.replace(".", "-")}`;
        assert.ok(!(await listNames(srcDir)).includes(archiveName), `${format}: the archive name is absent before`);
        assert.deepEqual(await listNames(out), [], `${format}: the destination is empty`);
        const made = await command("files.archive.compress", { paths: members.map(member => `${srcDir}/${member}`), archiveName, format });
        const compressTask = await owning(made?.taskId ?? made?.result?.taskId, "compress", `${format} compress`);
        const archiveInfo = (await rpc("FileManagerRpc.listDirectory", { directoryPath: srcDir, showHidden: true })).files.find(item => item.name === archiveName);
        assert.ok(archiveInfo && archiveInfo.size > 0, `${format}: the archive exists with bytes`);
        for (const member of members) assert.equal(await digestOf(`${srcDir}/${member}`), digests[member], `${format}: the source ${member} is intact`);
        const unpacked = await command("files.archive.extract", { archivePath, targetDirectory: out });
        const extractTask = await owning(unpacked?.taskId ?? unpacked?.result?.taskId, "extract", `${format} extract`);
        assert.deepEqual(await listNames(out), [...members].sort(), `${format}: exactly the member entries were extracted`);
        for (const member of members) assert.equal(await digestOf(`${out}/${member}`), digests[member], `${format}: extracted ${member} equals the source digest`);
        fmt.runs.push({ format, archiveBytes: archiveInfo.size, compressTask, extractTask });
      }
      assert.equal((await overlayState()).activeComponent, null, "no popup is left open");
    }
    if (phase === "rename-refuse") {
      // TASK-505: a rename the backend refuses (a name with a path separator is invalid, so no replace confirmation is reachable) must
      // leave the folder untouched AND tear the inline editor down. F2 is a synthetic key event on the real row.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-ren-${randomUUID()}`;
      const dir = `${folder}/ren`, name = `${unique}.txt`, file = `${dir}/${name}`;
      const names = async () => (await rpc("FileManagerRpc.listDirectory", { directoryPath: dir, showHidden: true })).files.map(item => item.name).sort();
      const digestOf = async () => (await rpc("FileManagerRpc.getFileDigest", { filePath: file })).sha256;
      const ren = record.renameRefuse = {};
      await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "ren" });
      await rpc("FileManagerRpc.writeFile", { filePath: file, content: `rename refusal fixture ${unique}\n` });
      const digest = await digestOf();
      await command("files.navigate", { path: dir }); await settled(dir, "rename refusal folder");
      const probe = label => evalFiles(`ren-probe-${label}`, `const input = document.querySelector('.ofm-inline-editor-input');
        const row = document.querySelector('[data-path=' + JSON.stringify(${JSON.stringify(file)}) + ']');
        const nameNode = row ? row.querySelector('.ofm-item-name, .ofm-list-name-col span:last-child, .ofm-tree-item span:last-child') : null;
        const files = [...document.querySelectorAll('.os-no-such')];
        return { editorPresent: Boolean(input), rowPresent: Boolean(row), nameVisible: nameNode ? nameNode.style.display !== 'none' : null };`);
      const keyed = (label, key) => evalFiles(`ren-key-${label}`, `const row = document.querySelector('[data-path=' + JSON.stringify(${JSON.stringify(file)}) + ']');
        if (!row) throw new Error('ROW_MISSING');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        row.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
        return { sent: true };`);
      await keyed("f2", "F2");
      await wait(async () => (await probe("open")).editorPresent, "the inline rename editor appears");
      const refusedName = `bad/${unique}.txt`;
      await evalFiles("ren-commit", `const input = document.querySelector('.ofm-inline-editor-input'); if (!input) throw new Error('INLINE_EDITOR_MISSING');
        input.value = ${JSON.stringify(refusedName)};
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        return { committed: true };`);
      await sleep(1500);
      ren.afterRefusal = await probe("after");
      ren.namesAfter = (await names()).length;
      ren.bytesUnchanged = (await digestOf()) === digest;
      assert.deepEqual(await names(), [name], "the source is unchanged and nothing was created");
      assert.equal(ren.bytesUnchanged, true, "the source bytes are unchanged");
      // Files usage B2 (FILES-PASS 2026-12-12): the refusal is shown in the system error dialog, never only logged, and no
      // replace confirmation is raised. The dialog is read and closed through its own rendered OK button.
      const shown = await overlayState();
      assert.equal(shown.activeComponent, "dialog", "the refused rename is reported in a dialog");
      const dialogFile = path.join(scratch, "ren-dialog.js");
      await writeFile(dialogFile, `const card = document.querySelector('[aria-describedby="oud-description"]');
        const text = card ? card.textContent.replace(/\\s+/g, ' ').trim() : null;
        const ok = card ? [...card.querySelectorAll('button')].filter(b => b.offsetParent !== null) : [];
        if (ok.length !== 1) return { text, buttons: ok.length };
        ok[0].click(); return { text, buttons: 1, clicked: true };`);
      const dialogResult = await cli(["ui", "eval", dialogFile, "--surface", overlayHost.controllerInstanceId]);
      ren.dialog = dialogResult?.results ? dialogResult.results[0]?.value : dialogResult;
      assert.match(String(ren.dialog?.text), /Rename failed/u, "the dialog names the failed rename");
      assert.equal(ren.dialog?.buttons, 1, "an alert with one button, not a replace confirmation");
      await wait(async () => (await overlayState()).activeComponent === null, "the error dialog closed through its OK button");
      assert.equal(ren.afterRefusal.editorPresent, false, "the inline editor is torn down after a refused rename");
      assert.equal(ren.afterRefusal.nameVisible, true, "the original name is visible again");
      // recovery: a second F2 works (the editing flag was reset) and Escape cancels it cleanly
      await keyed("f2-again", "F2");
      await wait(async () => (await probe("reopen")).editorPresent, "a second rename editor can open");
      await evalFiles("ren-escape", `const input = document.querySelector('.ofm-inline-editor-input'); if (!input) throw new Error('INLINE_EDITOR_MISSING');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return { cancelled: true };`);
      await wait(async () => { const state = await probe("escape"); return !state.editorPresent && state.nameVisible === true; }, "Escape tears the second editor down");
      ren.recovered = true;
      assert.deepEqual(await names(), [name]);
      assert.equal(await digestOf(), digest);
    }
    if (phase === "mutate" || phase === "mutate-keys") {
      // "mutate-keys" drives Rename (F2) and Move to Trash (Delete) with the real keyboard handler instead of menu clicks; Restore stays
      // on the Trash view menu (it has no shortcut). No native prompt is reachable: the names are unique and Delete is not Shift+Delete.
      const viaKeys = phase === "mutate-keys";
      const keyOnRow = async (rowPath, key, label) => evalFiles(`mkey-${label}`, `const row = document.querySelector('[data-path=' + JSON.stringify(${JSON.stringify(rowPath)}) + ']');
        if (!row) throw new Error('ROW_MISSING');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        row.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
        return { sent: true };`);
      // Rename (web inline editor, no native prompt) then Move to Trash then Restore of one owned unique fixture, all through the real menu's
      // exact handle. Only this fixture's exact Trash file and .trashinfo record are ever touched; nothing is emptied or globally cleaned.
      const { randomUUID } = await import("node:crypto");
      const unique = `appmage-mutate-${randomUUID()}`;
      const mutDir = `${folder}/mut`;
      const startName = `${unique}.txt`, renamedName = `${unique}-renamed.txt`;
      const startPath = `${mutDir}/${startName}`, renamedPath = `${mutDir}/${renamedName}`;
      const trashFiles = `${home}/.local/share/Trash/files`, trashInfo = `${home}/.local/share/Trash/info`;
      const listNames = async directory => { try { return (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true })).files.map(item => item.name); } catch { return []; } };
      const digestOf = async file => (await rpc("FileManagerRpc.getFileDigest", { filePath: file })).sha256;
      const mut = record.mutate = { unique, trashRecordPaths: null, steps: [] };
      mut.trashBefore = { file: (await listNames(trashFiles)).includes(startName) || (await listNames(trashFiles)).includes(renamedName), info: (await listNames(trashInfo)).some(name => name.startsWith(unique)) };
      assert.deepEqual(mut.trashBefore, { file: false, info: false }, "the unique fixture identity is absent from the Trash before the run");
      await rpc("FileManagerRpc.createDirectory", { parentPath: folder, name: "mut" });
      await rpc("FileManagerRpc.writeFile", { filePath: startPath, content: `mutate fixture ${unique}\n` });
      const originalDigest = await digestOf(startPath);
      mut.digest = originalDigest;
      await command("files.navigate", { path: mutDir });
      await settled(mutDir, "mutate fixture folder");
      const menuOn = async (rowPath, label) => {
        assert.equal((await overlayState()).activeComponent, null, `${label}: no popup is open`);
        const file = path.join(scratch, `mutate-menu-${label}.json`);
        await writeFile(file, JSON.stringify({ steps: [{ action: "contextmenu", selector: `[data-path=${JSON.stringify(rowPath)}]` }] }));
        await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
        const st = await wait(async () => { const current = await overlayState(); return current.activeComponent === "context_menu" && current.target?.requestId ? current : null; }, `${label}: the menu opens`);
        assert.equal(st.menu?.appId, "org.appmage.Files");
        return { requestId: st.target.requestId, generation: st.target.generation };
      };
      const closeIfStill = async handle => {
        const current = await overlayState();
        if (current.target?.requestId === handle.requestId && current.target.generation === handle.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...handle, reason: "audit-cancel" });
      };
      // 1. Rename through the menu's exact handle, then the inline editor
      let handle = null;
      if (viaKeys) {
        const keyed = await keyOnRow(startPath, "F2", "rename");
        assert.deepEqual(keyed, { sent: true });
      } else {
        handle = await menuOn(startPath, "rename");
        try { await clickMenu(handle, "node.dataset.commandId === 'file_rename'", "rename"); } finally { await closeIfStill(handle); }
      }
      await wait(async () => (await evalFiles("inline-probe", "return { editing: Boolean(document.querySelector('.ofm-inline-editor-input')) };")).editing, "the inline rename editor appears");
      const typed = await evalFiles("inline-commit", `const input = document.querySelector('.ofm-inline-editor-input');
        if (!input) throw new Error('INLINE_EDITOR_MISSING');
        input.value = ${JSON.stringify(renamedName)};
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        return { committed: true };`);
      assert.deepEqual(typed, { committed: true });
      await wait(async () => { const listed = await listNames(mutDir); return listed.includes(renamedName) && !listed.includes(startName); }, "the backend shows the new name and not the old");
      assert.equal(await digestOf(renamedPath), originalDigest, "renamed bytes equal the original digest");
      mut.steps.push("rename");
      await settled(mutDir, "after rename");
      // 2. Move to Trash through the menu's exact handle
      if (viaKeys) {
        const keyed = await keyOnRow(renamedPath, "Delete", "trash");
        assert.deepEqual(keyed, { sent: true });
      } else {
        handle = await menuOn(renamedPath, "trash");
        try { await clickMenu(handle, "node.dataset.commandId === 'file_trash'", "trash"); } finally { await closeIfStill(handle); }
      }
      await wait(async () => !(await listNames(mutDir)).includes(renamedName), "the entry left the folder");
      await wait(async () => (await listNames(trashFiles)).includes(renamedName), "the entry is in the Trash by its exact name");
      const trashed = `${trashFiles}/${renamedName}`;
      mut.trashName = renamedName;
      assert.equal(await digestOf(trashed), originalDigest, "the trashed bytes equal the original digest");
      const infoRaw = (await rpc("FileManagerRpc.readFile", { filePath: `${trashInfo}/${renamedName}.trashinfo` }));
      const infoText = typeof infoRaw === "string" ? infoRaw : (infoRaw.content ?? infoRaw.text ?? "");
      const owning = infoText.split("\n").find(line => line.startsWith("Path="));
      assert.ok(owning, "the .trashinfo record has a Path line");
      mut.trashRecordPaths = decodeURIComponent(owning.slice(5).trim());
      assert.equal(mut.trashRecordPaths, renamedPath, "the owning Trash record names the exact original path");
      mut.steps.push("trash");
      // 3. Restore from the Trash view through the menu's exact handle
      await command("files.navigate", { path: trashFiles });
      await settled(trashFiles, "trash view");
      handle = await menuOn(trashed, "restore");
      try { await clickMenu(handle, "node.dataset.commandId === 'file_restore'", "restore"); } finally { await closeIfStill(handle); }
      await wait(async () => (await listNames(mutDir)).includes(renamedName), "the entry is restored to its original folder");
      assert.equal(await digestOf(renamedPath), originalDigest, "restored bytes equal the original digest");
      await wait(async () => !(await listNames(trashFiles)).includes(renamedName) && !(await listNames(trashInfo)).includes(`${renamedName}.trashinfo`), "the Trash file and its record are gone");
      mut.steps.push("restore");
      await command("files.navigate", { path: folder });
      record.mutate.trashAfter = { file: (await listNames(trashFiles)).includes(renamedName), info: (await listNames(trashInfo)).includes(`${renamedName}.trashinfo`) };
    }
  }
  passed = true;
} catch (error) {
  failure = error;
} finally {
  const problems = [];
  const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
  if (menuHandle) await attempt("cancel the exact menu handle", async () => { record.closed = await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: menuHandle.requestId, generation: menuHandle.generation, reason: "audit-cancel" }); });
  if (target && originalFiles) await attempt("return Files to its exact original tab and folder", async () => {
    const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id).data;
    if (originalFiles.activeTabId) await command("files.tab.select", { tabId: originalFiles.activeTabId }).catch(() => {});
    if (originalFiles.path) await command("files.navigate", { path: originalFiles.path });
    const now = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "files.state", input: {} })]), target, "app.state.read").data.value;
    assert.equal(now.path, originalFiles.path, "Files is back in its original folder");
    assert.equal(now.activeTabId, originalFiles.activeTabId, "and its original tab");
    assert.deepEqual(now.tabs.map(tab => ({ id: tab.id, path: tab.path })), originalFiles.tabs.map(tab => ({ id: tab.id, path: tab.path })), "the exact tab inventory is unchanged");
    assert.deepEqual([now.view, now.sort, now.showHidden, now.panels], [originalFiles.view, originalFiles.sort, originalFiles.showHidden, originalFiles.panels], "view, sort, hidden files and panels are unchanged");
    assert.equal(now.selection?.count, originalFiles.selection?.count, "the selection is unchanged");
    // history is never overwritten with a stale copy: the entries this run added are reported, not removed
    record.historyAfter = { length: now.history?.length ?? null, index: now.history?.index ?? null, addedEntries: (now.history?.length ?? 0) - (originalFiles.history?.length ?? 0) };
  });
  if (record.clipboard && target) await attempt("restore the exact internal clipboard key", async () => {
    const original = record.clipboard.originalKey;
    const file = path.join(scratch, "clip-restore.js");
    await writeFile(file, original === null ? `localStorage.removeItem("appmage.files.clipboard"); return { raw: localStorage.getItem("appmage.files.clipboard") };` : `localStorage.setItem("appmage.files.clipboard", ${JSON.stringify(original)}); return { raw: localStorage.getItem("appmage.files.clipboard") };`);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    const raw = (result?.results ? result.results[0]?.value : result)?.raw;
    record.clipboard.restoredKey = raw;
    assert.equal(raw, original, "the internal clipboard key is back to its captured value");
  });
  if (record.mutate?.unique) await attempt("remove only this run's exact Trash file and record if still present", async () => {
    const home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
    const unique = record.mutate.unique;
    const owned = [];
    for (const [directory, suffix] of [[`${home}/.local/share/Trash/files`, ""], [`${home}/.local/share/Trash/info`, ".trashinfo"]]) {
      const names = (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true }).catch(() => ({ files: [] }))).files.map(item => item.name);
      for (const name of [`${unique}.txt${suffix}`, `${unique}-renamed.txt${suffix}`]) if (names.includes(name)) owned.push(`${directory}/${name}`);
    }
    if (owned.length) { record.mutate.cleanedTrash = owned; await rpc("FileManagerRpc.deletePaths", { paths: owned, recursive: false }); }
  });
  if (folder) await attempt("remove the fixture folder", async () => { await rpc("FileManagerRpc.deletePaths", { paths: [folder], recursive: true }); });
  await attempt("remove scratch", () => rm(scratch, { recursive: true, force: true }));
  process.stdout.write(`${JSON.stringify({ passed: passed && problems.length === 0, failure: failure?.message ?? null, problems, record })}\n`);
  process.exitCode = passed && problems.length === 0 ? 0 : 1;
}
