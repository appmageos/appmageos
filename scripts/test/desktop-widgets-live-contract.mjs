// Creates/removes a uniquely identified Clock or Timer fixture, preserving existing layout.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const mode = process.argv[3] || "clock";
assert.ok(["clock", "notes", "notes-overflow", "presentation", "calendar", "calendar-install", "quicklinks", "quicklinks-install", "timer", "timer-install"].includes(mode));
const type = mode === "presentation" || mode.startsWith("notes") ? "notes" : mode.startsWith("calendar") ? "calendar" : mode.startsWith("quicklinks") ? "quicklinks" : mode === "clock" ? "clock" : "timer";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { let response; for (const output of [error.stdout, error.stderr]) { try { response = JSON.parse(output); break; } catch {} }
    const step = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || response?.error || `Widget CLI failed (${args.slice(0, 2).join(" ")}): ${(error.stderr || error.message || "no diagnostic").slice(0, 400)}`), { code: step?.code || response?.code || "CLI_FAILED" }); }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = await cli(["ui", "surfaces"]);
const matches = surfaces.filter(item => item.surface === "desktop");
assert.equal(matches.length, 1, "Require one exact desktop"); assert.equal(matches[0].readinessPhase, "ready");
const target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
const canvasScopes = matches[0].commands.filter(item => item.id === "desktop.widget.create");
assert.equal(canvasScopes.length, 1, "Require one exact Canvas command scope");
assert.equal(canvasScopes[0].componentType, "OsDesktopCanvas");
assert.equal(canvasScopes[0].readinessPhase, "ready");
assert.equal(typeof canvasScopes[0].componentInstanceId, "string");
assert.ok(canvasScopes[0].componentInstanceId.length);
target.componentInstanceId = canvasScopes[0].componentInstanceId;
const noteTargets = new Map();
let noteScopeProof = null;
async function command(id, value) {
  const noteOperation = (id.startsWith("desktop.widget.note.") && id !== "desktop.widget.note.restore")
    || (id === "app.state.read" && value.id === "desktop.widget.note.state");
  let exact = target;
  if (noteOperation) {
    const input = id === "app.state.read" ? value.input : value;
    if (!noteTargets.has(input.widgetId)) {
      const rows = (await state()).widgets.filter(item => item.id === input.widgetId && item.workspace === input.workspace);
      assert.equal(rows.length, 1, "Resolve one exact stable Notes placement");
      assert.equal(rows[0].readinessPhase, "ready");
      assert.equal(typeof rows[0].componentInstanceId, "string");
      noteTargets.set(input.widgetId, { ...target, componentInstanceId: rows[0].componentInstanceId });
    }
    exact = noteTargets.get(input.widgetId);
  }
  const result = await cli(["ui", "semantic", JSON.stringify(exact), "command", id, "--value", JSON.stringify(value)]);
  return semanticResult(result, exact, id).data;
}
const state = async () => (await command("app.state.read", { id: "desktop.widgets.state" })).value;
const initial = await state();
assert.ok(initial.catalog.some(item => item.type === type), "Fixture type must exist");
const persisted = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
assert.ok(Array.isArray(persisted?.widgets), "Existing layout must already be persisted");
if (mode === "notes") assert.ok((persisted.archivedWidgets || []).length < 30, "Use notes-overflow to prove preservation at capacity");
if (["timer", "calendar", "quicklinks"].includes(type)) {
  assert.equal(persisted.widgets.some(item => item.type === type), false, "Use a clean fixture workspace for optional widget content tests");
  assert.equal(persisted.widgetFavorites?.includes(type) || false, false, "Do not remove an existing widget favorite during optional-content cleanup");
}
const fingerprint = fixtureFingerprint;
const originalWidgetsHash = fingerprint(persisted.widgets);
const { widgets: _originalWidgets, ...originalOther } = persisted;
const originalOtherHash = fingerprint(originalOther);
const widgetId = `desktop-widget-test-${crypto.randomUUID()}`;
const ownedWidgetIds = new Set([widgetId]);
const workspace = initial.workspace;
assert.equal(initial.widgets.some(item => item.id === widgetId), false);
const originalContent = ["timer", "calendar", "quicklinks"].includes(type) ? (await rpc("AppCenterRpc.getContentExtensions")).installed : null;
const originalWindows = type === "quicklinks" ? await rpc("DesktopWindowRpc.listWindows") : null;
if (originalWindows) assert.equal(originalWindows.some(item => item.appId === "org.appmage.Settings"), false, "Refuse changing an existing user Settings window");
const ownedWindows = [];
async function closeOwnedWindow(window) {
  if (window.closed) return;
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.windowInstanceId === window.windowInstanceId);
  if (!matches.length) return;
  assert.equal(matches.length, 1); assert.equal(matches[0].id, window.id); assert.equal(matches[0].nativeIncarnation, window.nativeIncarnation);
  await rpc("DesktopWindowRpc.performAction", { id: window.id, expectedIncarnation: window.nativeIncarnation, action: "close" });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === window.windowInstanceId)) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === window.windowInstanceId), false);
  window.closed = true;
}
let ownsInstall = false;
let contentAppId;
const ownedTasks = [];
const directory = await mkdtemp("/tmp/appmage-widget-bindings-");
const timerTarget = { widgetId, workspace };
const timer = async () => {
  const matches = (await state()).widgets.filter(item => item.id === widgetId);
  assert.equal(matches.length, 1); return matches[0].timer;
};
async function waitTimer(predicate) {
  const deadline = Date.now() + 5000;
  do { const current = await timer(); if (predicate(current)) return current; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline);
  throw new Error("Owned Timer did not reach expected state");
}
async function human(operation, value) {
  const file = `${directory}/event.js`;
  await writeFile(file, `
    const cards = [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
    if (cards.length !== 1 || !cards[0].isConnected) throw new Error('TARGET_NOT_FOUND');
    const card = cards[0];
    const element = card.querySelector(${JSON.stringify(operation === "duration" ? ".widget-body input[type=range]" : operation === "reset" ? "[data-timer-reset]" : "[data-timer-start]")});
    if (!element || element.disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
    ${operation === "duration" ? `element.value = ${JSON.stringify(value)}; element.dispatchEvent(new Event('input', { bubbles: true }));` : "element.click();"}
    return { dispatched: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { dispatched: true });
}
try {
  if (mode === "presentation") {
    const presentationTarget = { widgetId, workspace };
    await command("desktop.widget.create", { type, widgetId, workspace });
    await command("desktop.widget.presentation.set", { ...presentationTarget, value: { size: "large", opacity: 0.6 } });
    const value = (await command("app.state.read", { id: "desktop.widget.presentation.state", input: presentationTarget })).value;
    assert.equal(value.size, "large"); assert.equal(value.opacity, 0.6);
    await assert.rejects(command("desktop.widget.presentation.set", { ...presentationTarget, value: { opacity: 2 } }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(command("desktop.widget.presentation.set", { ...presentationTarget, workspace: "stale", value: { opacity: 0.55 } }), { code: "STALE_TARGET" });
    const file = `${directory}/presentation-human.js`;
    await writeFile(file, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0];
      if (owner.element.querySelector('.desktop-composer')) throw new Error('Refuse user composer');
      const matches = owner.layout.widgets.filter(item => item.id === ${JSON.stringify(widgetId)});
      if (matches.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      owner.showWidgetConfiguration(matches[0]);
      const dialog = owner.element.querySelector('.widget-config-composer');
      if (!dialog) throw new Error('TARGET_NOT_READY');
      dialog.querySelector('[name=size]').value = 'compact';
      const opacity = dialog.querySelector('[name=opacity]'); opacity.value = '0.55'; opacity.dispatchEvent(new Event('input', { bubbles: true }));
      dialog.querySelector('form').requestSubmit();
      return { submitted: true };
    `);
    assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { submitted: true });
    const deadline = Date.now() + 5000;
    let saved;
    do { saved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId); if (saved?.opacity === 0.55) break; await new Promise(resolve => setTimeout(resolve, 25)); } while (Date.now() < deadline);
    assert.equal(saved.opacity, 0.55);
    const actual = (await command("app.state.read", { id: "desktop.widget.presentation.state", input: presentationTarget })).value;
    assert.equal(actual.size, "compact"); assert.equal(actual.opacity, 0.55);
    assert.equal(saved.w, actual.width); assert.equal(saved.h, actual.height);
  } else if (mode === "notes-overflow") {
    const originalArchive = structuredClone(persisted.archivedWidgets || []);
    for (let index = 0; index < 31; index++) {
      const id = `${widgetId}-${index}`;
      ownedWidgetIds.add(id); // A lost acknowledgement may still have created it.
      await command("desktop.widget.create", { type, widgetId: id, workspace });
      await command("desktop.widget.remove", { widgetId: id, workspace });
    }
    const after = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    assert.equal(after.archivedWidgets.length, originalArchive.length + 31);
    assert.equal(fingerprint(after.archivedWidgets.slice(0, originalArchive.length)), fingerprint(originalArchive), "Closing fixtures evicted or changed user archives");
    const lastId = `${widgetId}-30`;
    const humanFile = `${directory}/note-overflow-gallery.js`;
    await writeFile(humanFile, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0];
      if (owner.element.querySelector('.desktop-composer')) throw new Error('Refuse closing user composer');
      const before = new Set(owner.layout.widgets.map(item => item.id));
      owner.showComposer('widget');
      const dialog = owner.element.querySelector('.desktop-composer');
      try {
        const buttons = [...dialog.querySelectorAll('[data-restore-note]')].filter(item => item.dataset.restoreNote === ${JSON.stringify(lastId)});
        if (buttons.length !== 1) throw new Error('TARGET_NOT_FOUND');
        buttons[0].click();
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const added = owner.layout.widgets.filter(item => !before.has(item.id));
          if (added.length > 1) throw new Error('AMBIGUOUS_TARGET');
          if (added.length === 1) { await owner.flushLayout(); return { widgetId: added[0].id }; }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('TARGET_NOT_READY: human restore did not update live state');
      } finally { owner.releaseCommandBindings(dialog); dialog.remove(); }
    `);
    const restored = await cli(["ui", "eval", humanFile, "--surface", target.controllerInstanceId]);
    ownedWidgetIds.add(restored.widgetId);
    const saved = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    assert.equal(saved.archivedWidgets.length, originalArchive.length + 30);
    assert.ok(saved.widgets.some(item => item.id === restored.widgetId && item.type === "notes"));
    assert.equal(fingerprint(saved.archivedWidgets.slice(0, originalArchive.length)), fingerprint(originalArchive));

    // Detached production gallery/checklist parsing: harmless quotes, no user state or arbitrary code execution.
    const quoteFile = `${directory}/note-quoted-attributes.js`;
    await writeFile(quoteFile, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0], quoted = 'owned" data-extra="literal';
      const fixture = Object.create(Object.getPrototypeOf(owner));
      fixture.layout = { widgets: [], archivedWidgets: [{ id: quoted, type: 'notes', title: '<literal>', text: 'safe' }] };
      fixture.installedWidgetTypes = new Set(); fixture.currentWorkspaceKey = ${JSON.stringify(workspace)};
      fixture.element = document.createElement('section'); fixture.t = value => value;
      fixture.el = (tag, cls) => { const element = document.createElement(tag); element.className = cls; return element; };
      const observed = [];
      fixture.bindCommand = (element, binding) => element.addEventListener('click', () => observed.push({ id: binding.commandId, input: binding.input() }));
      fixture.releaseCommandBindings = () => {};
      try {
        fixture.showComposer('widget');
        const button = fixture.element.querySelector('[data-restore-note]');
        if (!button || button.dataset.restoreNote !== quoted || button.hasAttribute('data-extra') || button.textContent.includes('&lt;')) throw new Error('Quoted archive ID did not round-trip');
        button.click();
        if (observed.length !== 1 || observed[0].id !== 'desktop.widget.note.restore' || observed[0].input.widgetId !== quoted) throw new Error('Gallery binding changed literal ID');
        const body = document.createElement('div');
        const Notes = await app.layoutEngine.componentManager.loadComponent('DesktopNotesWidget');
        body.innerHTML = Notes.prototype.noteChecklistMarkup.call(fixture, { tasks: [{ id: quoted, text: '<literal>', done: true }] });
        const task = body.querySelector('[data-note-task]');
        if (!task || task.dataset.noteTask !== quoted || task.hasAttribute('data-extra')) throw new Error('Quoted checklist ID did not round-trip');
        return { gallery: true, checklist: true, literalBinding: true };
      } finally { fixture.element.remove(); }
    `);
    assert.deepEqual(await cli(["ui", "eval", quoteFile, "--surface", target.controllerInstanceId]), { gallery: true, checklist: true, literalBinding: true });
  } else {
  if (!initial.catalog.some(item => item.type === type && item.installed)) {
    assert.equal(mode, `${type}-install`, "Use explicit owned trusted-content installation mode");
    assert.equal(persisted.widgets.some(item => item.type === type), false, "Do not install/remove content affecting existing widget records");
    const catalog = await rpc("AppCenterRpc.search", { provider: "appmage", query: type });
    const records = (catalog.apps || []).filter(item => item.contentType === "widget" && item.runtimeId === type);
    assert.equal(records.length, 1, "TARGET_NOT_FOUND/AMBIGUOUS_TARGET: require one actual trusted widget catalog record");
    contentAppId = records[0].id;
    assert.equal(originalContent.includes(contentAppId), false);
    const details = await rpc("AppCenterRpc.getAppDetails", { provider: "appmage", appId: contentAppId });
    assert.equal(details.contentType, "widget"); assert.equal(details.runtimeId, type);
    ownsInstall = true; // A lost acknowledgement may still have installed it.
    const installed = await rpc("AppCenterRpc.install", { provider: "appmage", appId: contentAppId });
    assert.equal(installed.success, true); if (installed.taskId) ownedTasks.push(installed.taskId);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await state()).catalog.some(item => item.type === type && item.installed)) await new Promise(resolve => setTimeout(resolve, 50));
  }
  const added = await command("desktop.widget.create", { type, widgetId, workspace });
  assert.equal(added.widgetId, widgetId); assert.equal(added.workspace, workspace);
  const current = await state();
  assert.ok(current.widgets.some(item => item.id === widgetId && item.type === type && item.visibleOnWorkspace));
  assert.ok((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.some(item => item.id === widgetId));
  if (type === "quicklinks") {
    const linkTarget = { widgetId, workspace, appId: "org.appmage.Settings" };
    const links = (await command("app.state.read", { id: "desktop.widget.quicklinks.state", input: { widgetId, workspace } })).value;
    assert.equal(links.links.filter(item => item.appId === linkTarget.appId).length, 1);
    await assert.rejects(command("desktop.widget.quicklinks.open", { ...linkTarget, appId: "missing" }), { code: "TARGET_NOT_FOUND" });
    await assert.rejects(command("desktop.widget.quicklinks.open", { ...linkTarget, workspace: "stale" }), { code: "STALE_TARGET" });
    const launched = await command("desktop.widget.quicklinks.open", linkTarget);
    ownedWindows.push(launched);
    assert.equal(launched.appId, linkTarget.appId);
    await closeOwnedWindow(launched);
    const file = `${directory}/quicklinks-human.js`;
    await writeFile(file, `const cards = [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)}); if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const buttons = [...cards[0].querySelectorAll('[data-app-id]')].filter(item => item.dataset.appId === ${JSON.stringify(linkTarget.appId)}); if (buttons.length !== 1 || !buttons[0].isConnected || buttons[0].dataset.command !== 'desktop.widget.quicklinks.open') throw new Error('TARGET_NOT_READY'); buttons[0].click(); return { dispatched: true };`);
    assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { dispatched: true });
    const deadline = Date.now() + 5000;
    let matches = [];
    do { matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === linkTarget.appId); if (matches.length) break; await new Promise(resolve => setTimeout(resolve, 25)); } while (Date.now() < deadline);
    if (matches.length !== 1) {
      const actual = (await command("app.state.read", { id: "desktop.widget.quicklinks.state", input: { widgetId, workspace } })).value;
      throw new Error(`Quick Links human native launch not observed: ${JSON.stringify({ count: matches.length, error: actual.error })}`);
    }
    assert.ok(matches[0].nativeIncarnation);
    assert.notEqual(matches[0].nativeIncarnation, launched.nativeIncarnation, "Human binding recreated a fresh native incarnation; singleton window key may remain the same");
    ownedWindows.push(matches[0]);
    assert.equal((await command("app.state.read", { id: "desktop.widget.quicklinks.state", input: { widgetId, workspace } })).value.error, null);
  }
  if (type === "calendar") {
    const calendarTarget = { widgetId, workspace };
    const calendar = async () => (await command("app.state.read", { id: "desktop.widget.calendar.state", input: calendarTarget })).value;
    await command("desktop.widget.calendar.month.set", { ...calendarTarget, value: { year: 2024, month: 2 } });
    await command("desktop.widget.calendar.date.select", { ...calendarTarget, value: "2024-02-29" });
    assert.deepEqual(await calendar(), { year: 2024, month: 2, selectedDate: "2024-02-29" });
    await assert.rejects(command("desktop.widget.calendar.date.select", { ...calendarTarget, value: "2023-02-29" }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(command("desktop.widget.calendar.today", { ...calendarTarget, workspace: "stale" }), { code: "STALE_TARGET" });
    const localToday = new Date();
    const todayExpected = { year: localToday.getFullYear(), month: localToday.getMonth() + 1, selectedDate: `${localToday.getFullYear()}-${String(localToday.getMonth() + 1).padStart(2, "0")}-${String(localToday.getDate()).padStart(2, "0")}` };
    for (const [selector, expected] of [["[data-calendar-next]", { year: 2024, month: 3 }], ["[data-calendar-prev]", { year: 2024, month: 2 }], ['[data-calendar-date="2024-02-12"]', { selectedDate: "2024-02-12" }], ["[data-calendar-today]", todayExpected]]) {
      const file = `${directory}/calendar-human.js`;
      await writeFile(file, `const cards = [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)}); if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const button = cards[0].querySelector(${JSON.stringify(selector)}); if (!button?.isConnected || button.disabled) throw new Error('TARGET_NOT_READY'); button.click(); return { dispatched: true };`);
      assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { dispatched: true });
      const deadline = Date.now() + 5000;
      let observed;
      do { observed = await calendar(); if (Object.entries(expected).every(([key, value]) => observed[key] === value)) break; await new Promise(resolve => setTimeout(resolve, 25)); } while (Date.now() < deadline);
      for (const [key, value] of Object.entries(expected)) assert.equal(observed[key], value);
    }
    await command("desktop.widget.calendar.today", calendarTarget);
    const today = new Date();
    assert.deepEqual(await calendar(), { year: today.getFullYear(), month: today.getMonth() + 1, selectedDate: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}` });
    const saved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId);
    assert.equal(saved.selectedDate, (await calendar()).selectedDate);
  }
  if (type === "notes") {
    const peerId = `${widgetId}-peer`;
    ownedWidgetIds.add(peerId);
    await command("desktop.widget.create", { type, widgetId: peerId, workspace });
    const placements = (await state()).widgets.filter(item => [widgetId, peerId].includes(item.id));
    assert.equal(placements.length, 2);
    assert.ok(placements.every(item => item.readinessPhase === "ready" && typeof item.componentInstanceId === "string"));
    assert.notEqual(placements[0].componentInstanceId, placements[1].componentInstanceId);
    const unqualified = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, target[key]]));
    await assert.rejects(cli(["ui", "semantic", JSON.stringify(unqualified), "command", "desktop.widget.note.text.set", "--value",
      JSON.stringify({ widgetId, workspace, noteId: widgetId, value: "must not dispatch ambiguously" })]), { code: "AMBIGUOUS_TARGET" });
    noteScopeProof = { placements: placements.map(item => ({ widgetId: item.id, componentInstanceId: item.componentInstanceId })), ambiguousRefused: true, retiredRefused: false };
    const row = current.widgets.find(item => item.id === widgetId);
    const noteTarget = { widgetId, workspace, noteId: row.selectedNoteId };
    assert.equal(noteTarget.noteId, widgetId);
    const readNote = async () => (await command("app.state.read", { id: "desktop.widget.note.state", input: noteTarget })).value;
    await command("desktop.widget.note.title.set", { ...noteTarget, value: "Owned Notes test" });
    await command("desktop.widget.note.text.set", { ...noteTarget, value: "literal <text>\nsecond line" });
    assert.equal((await readNote()).text, "literal <text>\nsecond line");
    await assert.rejects(command("desktop.widget.note.text.set", { ...noteTarget, noteId: "stale-note", value: "must not write" }), { code: "STALE_TARGET" });
    const eventFile = `${directory}/note-human.js`;
    await writeFile(eventFile, `
      const cards = [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
      if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const title = cards[0].querySelector('.sticky-note-title');
      const text = cards[0].querySelector('.sticky-note-textarea');
      if (!title?.isConnected || !text?.isConnected) throw new Error('TARGET_NOT_READY');
      if (title.value !== 'Owned Notes test' || text.value !== 'literal <text>\\nsecond line') throw new Error('Semantic edit not rendered');
      const canvas = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDesktopCanvas');
      const widget = canvas.layout.widgets.find(item => item.id === ${JSON.stringify(widgetId)});
      const note = canvas.noteWidgets.get(widget);
      if (note?._componentCapabilityInstanceId !== ${JSON.stringify(noteTargets.get(widgetId).componentInstanceId)}) throw new Error('STALE_TARGET');
      const wait = async predicate => { const end=Date.now()+5000; while(Date.now()<end) {
        if (!note.applicationContract.busy && predicate()) return; await new Promise(resolve=>setTimeout(resolve,10));
      } throw new Error('Human edit did not settle'); };
      title.value = 'Human owned title'; title.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(()=>note.noteState(${JSON.stringify(noteTarget)}).title === 'Human owned title');
      text.value = 'Human owned text'; text.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(()=>note.noteState(${JSON.stringify(noteTarget)}).text === 'Human owned text');
      return { dispatched: true };
    `);
    assert.deepEqual(await cli(["ui", "eval", eventFile, "--surface", target.controllerInstanceId]), { dispatched: true });
    assert.equal((await readNote()).title, "Human owned title");
    assert.equal((await readNote()).text, "Human owned text");
    await command("desktop.widget.note.color.set", { ...noteTarget, value: "blue" });
    await command("desktop.widget.note.mode.set", { ...noteTarget, value: "todo" });
    assert.equal((await readNote()).mode, "todo");
    const taskId = `owned-task-${crypto.randomUUID()}`;
    await command("desktop.widget.note.task.create", { ...noteTarget, taskId, value: "Semantic task" });
    await command("desktop.widget.note.task.done.set", { ...noteTarget, taskId, value: true });
    await command("desktop.widget.note.task.text.set", { ...noteTarget, taskId, value: "Renamed task" });
    assert.deepEqual((await readNote()).tasks.find(item => item.id === taskId), { id: taskId, text: "Renamed task", done: true });
    await command("desktop.widget.note.task.remove", { ...noteTarget, taskId });
    assert.equal((await readNote()).tasks.some(item => item.id === taskId), false);
    const taskEventFile = `${directory}/note-task-human.js`;
    await writeFile(taskEventFile, `
      const cards = [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
      if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const card = cards[0];
      const canvas = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDesktopCanvas');
      const note = canvas.noteWidgets.get(canvas.layout.widgets.find(item => item.id === ${JSON.stringify(widgetId)}));
      if (note?._componentCapabilityInstanceId !== ${JSON.stringify(noteTargets.get(widgetId).componentInstanceId)}) throw new Error('STALE_TARGET');
      const wait = async predicate => { const end=Date.now()+5000; while(Date.now()<end) {
        if (!note.applicationContract.busy && predicate()) return; await new Promise(resolve=>setTimeout(resolve,10));
      } throw new Error('Human checklist edit did not settle'); };
      if (card.dataset.noteColor !== 'blue') throw new Error('Semantic color not rendered');
      card.querySelector('[data-note-color="pink"]').click();
      await wait(()=>card.dataset.noteColor === 'pink');
      const form = card.querySelector('.note-task-form');
      if (!form?.isConnected) throw new Error('TARGET_NOT_READY');
      form.elements.task.value = 'Human checklist task';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await wait(()=>[...card.querySelectorAll('.note-task-row')].some(row => row.querySelector('span')?.textContent === 'Human checklist task'));
      const rows = [...card.querySelectorAll('.note-task-row')].filter(row => row.querySelector('span')?.textContent === 'Human checklist task');
      if (rows.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const input = rows[0].querySelector('[data-note-task]');
      input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(()=>note.noteState(${JSON.stringify(noteTarget)}).tasks.find(item=>item.id===input.dataset.noteTask)?.done === true);
      return { taskId: input.dataset.noteTask };
    `);
    const humanTask = await cli(["ui", "eval", taskEventFile, "--surface", target.controllerInstanceId]);
    assert.equal((await readNote()).tasks.find(item => item.id === humanTask.taskId)?.done, true);
    assert.equal((await readNote()).color, "pink");
    await writeFile(taskEventFile, `
      const card = [...document.querySelectorAll('[data-widget-id]')].find(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
      const buttons = [...card.querySelectorAll('[data-remove-note-task]')].filter(item => item.dataset.removeNoteTask === ${JSON.stringify(humanTask.taskId)});
      if (buttons.length !== 1 || !buttons[0].isConnected) throw new Error('STALE_TARGET');
      const canvas = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDesktopCanvas');
      const note = canvas.noteWidgets.get(canvas.layout.widgets.find(item => item.id === ${JSON.stringify(widgetId)}));
      if (note?._componentCapabilityInstanceId !== ${JSON.stringify(noteTargets.get(widgetId).componentInstanceId)}) throw new Error('STALE_TARGET');
      const wait = async predicate => { const end=Date.now()+5000; while(Date.now()<end) {
        if (!note.applicationContract.busy && predicate()) return; await new Promise(resolve=>setTimeout(resolve,10));
      } throw new Error('Human edit did not settle'); };
      buttons[0].click();
      await wait(()=>!note.noteState(${JSON.stringify(noteTarget)}).tasks.some(item=>item.id===${JSON.stringify(humanTask.taskId)}));
      card.querySelector('[data-note-mode]').click();
      await wait(()=>note.noteState(${JSON.stringify(noteTarget)}).mode === 'note');
      return { dispatched: true };
    `);
    assert.deepEqual(await cli(["ui", "eval", taskEventFile, "--surface", target.controllerInstanceId]), { dispatched: true });
    assert.equal((await readNote()).tasks.some(item => item.id === humanTask.taskId), false);
    assert.equal((await readNote()).mode, "note");
    const deadline = Date.now() + 5000;
    let saved;
    do {
      saved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId);
      if (saved?.title === "Human owned title" && saved.text === "Human owned text" && saved.mode === "note" && saved.color === "pink") break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.equal(saved?.title, "Human owned title"); assert.equal(saved?.text, "Human owned text");
    assert.equal(saved?.mode, "note"); assert.equal(saved?.color, "pink");
    const beforeArchive = structuredClone(saved);
    assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === peerId)?.text, "", "Editing the first note must not affect its peer");
    await command("desktop.widget.remove", { widgetId, workspace });
    await assert.rejects(command("desktop.widget.note.text.set", { ...noteTarget, value: "must not retarget a surviving peer" }), error => ["TARGET_NOT_FOUND", "COMMAND_NOT_FOUND", "STALE_TARGET"].includes(error.code));
    noteScopeProof.retiredRefused = true;
    assert.ok((await state()).archivedNotes.some(item => item.widgetId === widgetId));
    const restored = await command("desktop.widget.note.restore", { widgetId, workspace });
    ownedWidgetIds.add(restored.widgetId);
    assert.notEqual(restored.widgetId, widgetId);
    const restoredSaved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === restored.widgetId);
    for (const key of ["title", "text", "color", "mode", "tasks", "notes", "activeNoteId"]) assert.deepEqual(restoredSaved[key], beforeArchive[key], `Restored ${key}`);
    assert.equal((await state()).archivedNotes.some(item => item.widgetId === widgetId), false);
    await command("desktop.widget.remove", { widgetId: restored.widgetId, workspace });
    const restoreEventFile = `${directory}/note-restore-human.js`;
    await writeFile(restoreEventFile, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0];
      if (owner.element.querySelector('.desktop-composer')) throw new Error('Refuse closing an existing user composer');
      const before = new Set(owner.layout.widgets.map(item => item.id));
      owner.showComposer('widget');
      const dialog = owner.element.querySelector('.desktop-composer');
      try {
        const buttons = [...dialog.querySelectorAll('[data-restore-note]')].filter(item => item.dataset.restoreNote === ${JSON.stringify(restored.widgetId)});
        if (buttons.length !== 1) throw new Error('TARGET_NOT_FOUND');
        buttons[0].click();
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const added = owner.layout.widgets.filter(item => !before.has(item.id));
          if (added.length > 1) throw new Error('AMBIGUOUS_TARGET');
          if (added.length === 1) return { widgetId: added[0].id };
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('Human restore did not update live state');
      } finally { owner.releaseCommandBindings(dialog); dialog.remove(); }
    `);
    const humanRestored = await cli(["ui", "eval", restoreEventFile, "--surface", target.controllerInstanceId]);
    ownedWidgetIds.add(humanRestored.widgetId);
    assert.notEqual(humanRestored.widgetId, restored.widgetId);
    let humanSaved;
    const humanDeadline = Date.now() + 5000;
    do {
      const settings = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
      humanSaved = settings.widgets.find(item => item.id === humanRestored.widgetId);
      if (humanSaved && !settings.archivedWidgets.some(item => item.id === restored.widgetId)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < humanDeadline);
    assert.ok(humanSaved, "Human restore must persist");
    for (const key of ["title", "text", "color", "mode", "tasks", "notes", "activeNoteId"]) assert.deepEqual(humanSaved[key], beforeArchive[key], `Human restored ${key}`);
    assert.equal((await state()).archivedNotes.some(item => item.widgetId === restored.widgetId), false);
  }
  if (type === "clock") {
    const file = `${directory}/weather-fixture.js`;
    await writeFile(file, `
      const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
      if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
      const owner = owners[0];
      const rows = owner.layout.widgets.filter(item => item.id === ${JSON.stringify(widgetId)});
      if (rows.length !== 1 || rows[0].type !== 'clock') throw new Error('STALE_TARGET');
      if (owner.layout.widgets.some(item => item.id !== ${JSON.stringify(widgetId)} && item.latitude === 0.12345 && item.longitude === 0.54321)) throw new Error('Fixture coordinates collide');
      const fixture = rows[0]; fixture.latitude = 0.12345; fixture.longitude = 0.54321; fixture.showWeather = true;
      const before = JSON.stringify(fixture);
      // The widget reads the OS weather source (WeatherRpc.current); this fixture answers for its own coordinates only.
      const ownRpc = Object.prototype.hasOwnProperty.call(owner, 'rpc') ? owner.rpc : undefined;
      const original = owner.rpc;
      owner.rpc = async function(method, params) {
        if (method === 'WeatherRpc.current' && params?.latitude === 0.12345 && params?.longitude === 0.54321) {
          return { ok: true, source: 'fixture', current: { temperature_2m: 22, apparent_temperature: 21, wind_speed_10m: 5 } };
        }
        return original.call(this, method, params);
      };
      try { await owner.refreshRemoteWidgets();
        const calendar = { id: 'owned-detached-calendar', type: 'calendar' };
        const calendarBefore = JSON.stringify(calendar);
        const calendarBody = document.createElement('div');
        owner.renderCalendarWidget(calendarBody, calendar, new Date(2026, 0, 15));
        const links = { id: 'owned-detached-links', type: 'quicklinks' };
        const linksBefore = JSON.stringify(links);
        owner.renderQuickLinksWidget(document.createElement('div'), links);
        const note = { id: 'owned-detached-note', type: 'notes', mode: 'todo', text: 'one\\ntwo', activeNoteId: 'selected', notes: [
          { id: 'sibling', text: 'preserve sibling' }, { id: 'selected', mode: 'todo', text: 'one\\ntwo' }
        ] };
        const noteBefore = JSON.stringify(note);
        const noteCard = document.createElement('div'); noteCard.className = 'desktop-widget';
        const noteBody = document.createElement('div'); noteCard.append(noteBody);
        const Notes = await app.layoutEngine.componentManager.loadComponent('DesktopNotesWidget');
        const renderer = new Notes({ canvas: { layout: {widgets:[note]}, isOnCurrentWorkspace:()=>true, saveLayout(){throw new Error('Pure render must not save');} }, widget: note, body: noteBody });
        let noteChecks;
        try {
          await owner.initializeChild(renderer);
          renderer.render();
          const firstIds = [...noteBody.querySelectorAll('[data-note-task]')].map(item => item.dataset.noteTask);
          renderer.render();
          noteChecks = { preserved: JSON.stringify(note) === noteBefore, taskCount: firstIds.length,
            stableIds: JSON.stringify(firstIds) === JSON.stringify([...noteBody.querySelectorAll('[data-note-task]')].map(item => item.dataset.noteTask)) };
        } finally { await owner.releaseChild(renderer); noteCard.remove(); }
        const card = [...document.querySelectorAll('[data-widget-id]')].find(item => item.dataset.widgetId === ${JSON.stringify(widgetId)});
        return { fixturePreserved: JSON.stringify(fixture) === before, runtimeWeather: owner.readClockWeather(fixture), renderedTemperature: card?.querySelector('.widget-weather-summary strong')?.textContent,
          detachedRendererChecks: { calendarPreserved: JSON.stringify(calendar) === calendarBefore, calendarRendered: Boolean(calendarBody.querySelector('.calendar-grid')), linksPreserved: JSON.stringify(links) === linksBefore, notes: noteChecks } };
      }
      finally { if (ownRpc === undefined) delete owner.rpc; else owner.rpc = ownRpc; }
    `);
    assert.deepEqual(await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]), { fixturePreserved: true, runtimeWeather: { temperature: 22, apparent: 21, wind: 5 }, renderedTemperature: "22°",
      detachedRendererChecks: { calendarPreserved: true, calendarRendered: true, linksPreserved: true, notes: { preserved: true, taskCount: 2, stableIds: true } } });
  }
  if (type === "timer") {
    await assert.rejects(command("desktop.widget.timer.duration.set", { ...timerTarget, value: 61 }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(command("desktop.widget.timer.running.set", { ...timerTarget, workspace: "stale-test-workspace", value: true }), { code: "STALE_TARGET" });
    await command("desktop.widget.timer.duration.set", { ...timerTarget, value: 120 });
    assert.deepEqual(await timer(), { running: false, duration: 120, remaining: 120 });
    await command("desktop.widget.timer.running.set", { ...timerTarget, value: true });
    await waitTimer(current => current.running && current.remaining < 120);
    await command("desktop.widget.timer.running.set", { ...timerTarget, value: false });
    await command("desktop.widget.timer.reset", timerTarget);
    assert.deepEqual(await timer(), { running: false, duration: 120, remaining: 120 });
    const inspectFile = `${directory}/inspect.js`;
    await writeFile(inspectFile, `return [...document.querySelectorAll('[data-widget-id]')].filter(item => item.dataset.widgetId === ${JSON.stringify(widgetId)}).map(item => ({ mounted: item.isConnected, start: Boolean(item.querySelector('[data-timer-start]')), reset: Boolean(item.querySelector('[data-timer-reset]')), slider: Boolean(item.querySelector('.widget-body input[type=range]')) }));`);
    assert.deepEqual(await cli(["ui", "eval", inspectFile, "--surface", target.controllerInstanceId]), [{ mounted: true, start: true, reset: true, slider: true }]);
    await human("duration", 180); await waitTimer(current => current.duration === 180 && current.remaining === 180 && !current.running);
    await human("running"); await waitTimer(current => current.running);
    await human("running"); await waitTimer(current => !current.running);
    await human("reset"); await waitTimer(current => !current.running && current.remaining === 180);
    const deadline = Date.now() + 5000;
    let saved;
    do { saved = (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgets.find(item => item.id === widgetId); if (saved?.timerDuration === 180 && saved.timerRunning === false) break; await new Promise(resolve => setTimeout(resolve, 100)); } while (Date.now() < deadline);
    assert.equal(saved?.timerDuration, 180); assert.equal(saved?.timerRunning, false);
  }
  }
} finally {
  try { for (const window of ownedWindows) await closeOwnedWindow(window); } finally {
  try { const current = await state();
    for (const ownedWidgetId of ownedWidgetIds) if (current.widgets.some(item => item.id === ownedWidgetId)) {
    assert.equal(current.workspace, workspace, "Workspace changed; refusing to retarget removal");
    await command("desktop.widget.remove", { widgetId: ownedWidgetId, workspace });
    }
    if (type === "notes") {
      const cleanupFile = `${directory}/note-cleanup.js`;
      await writeFile(cleanupFile, `
        const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
        if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
        const owner = owners[0];
        const owned = new Set(${JSON.stringify([...ownedWidgetIds])});
        if (owner.layout.widgets.some(item => owned.has(item.id))) throw new Error('Fixture still active');
        if (Array.isArray(owner.layout.archivedWidgets)) {
          owner.layout.archivedWidgets = owner.layout.archivedWidgets.filter(item => !owned.has(item.id));
          if (${JSON.stringify(!Object.hasOwn(persisted, "archivedWidgets"))} && owner.layout.archivedWidgets.length === 0) delete owner.layout.archivedWidgets;
        }
        await owner.flushLayout(); return { cleaned: true };
      `);
      assert.deepEqual(await cli(["ui", "eval", cleanupFile, "--surface", target.controllerInstanceId]), { cleaned: true });
    }
  } finally { try {
    if (ownsInstall && (await rpc("AppCenterRpc.getContentExtensions")).installed.includes(contentAppId)) {
      const remaining = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
      assert.equal(remaining.widgets.some(item => item.type === type), false, "Refuse removing content with a user widget record");
      const removed = await rpc("AppCenterRpc.uninstall", { provider: "appmage", appId: contentAppId });
      assert.equal(removed.success, true); if (removed.taskId) ownedTasks.push(removed.taskId);
    }
    for (const id of ownedTasks) assert.equal((await rpc("TaskRunnerRpc.removeTask", { id })).success, true);
    if (originalContent) assert.deepEqual((await rpc("AppCenterRpc.getContentExtensions")).installed.sort(), [...originalContent].sort());
  } finally { await rm(directory, { recursive: true, force: true }); } }
  }
}
assert.equal((await state()).widgets.some(item => item.id === widgetId), false);
const final = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
assert.equal(final.widgets.some(item => item.id === widgetId), false);
const changedFields = [];
for (let index = 0; index < Math.max(persisted.widgets.length, final.widgets.length); index++) {
  const before = persisted.widgets[index], after = final.widgets[index];
  if (fingerprint([before]) === fingerprint([after])) continue;
  const known = ["id", "type", "workspace", "x", "y", "w", "h", "weather", "latitude", "longitude", "location", "showWeather", "zones", "_lastTick", "timerRunning", "timerRemaining", "timerDuration"];
  const fields = known.filter(key => fingerprint({ present: Object.hasOwn(before || {}, key), value: before?.[key] }) !== fingerprint({ present: Object.hasOwn(after || {}, key), value: after?.[key] }));
  changedFields.push({ index, fields: fields.length ? fields : ["other-fields"] });
}
assert.equal(fingerprint(final.widgets), originalWidgetsHash, `Pre-existing widget records/order changed: ${JSON.stringify(changedFields.slice(0, 32))}`);
const { widgets: _finalWidgets, ...finalOther } = final;
assert.equal(fingerprint(finalOther), originalOtherHash, "Non-widget layout state changed");
if (originalWindows) assert.deepEqual((await rpc("DesktopWindowRpc.listWindows")).map(item => [item.windowInstanceId, item.nativeIncarnation]).sort(), originalWindows.map(item => [item.windowInstanceId, item.nativeIncarnation]).sort(), "Original native window membership changed");
const scope = mode === "presentation" ? "owned common widget size/opacity semantic and actual configuration form, invalid/stale refusal, persisted preferences (not pixels) and complete layout/archive preservation" : mode === "notes-overflow" ? "31 owned Notes archives beyond the former cap, persisted preservation, mounted gallery restoration, detached production quoted-attribute parsing/binding and full cleanup" : {
  quicklinks: "owned Quick Links semantic and actual human Settings launches, exact native identity only (not app readiness), stale/missing refusal and complete layout/content/window preservation",
  calendar: "owned Calendar widget semantic month/date/today, mounted previous/next/date/Today bindings, invalid/stale refusal, persisted fields and full layout/content preservation",
  notes: "owned Notes title/text/color/mode/checklist and archive restore semantic/mounted human bindings, persisted readback, stale selection rejection and full layout/archive preservation",
  timer: "owned Timer semantic/human controls, tick, persisted state, full layout/content preservation and cleanup",
  clock: "owned Clock lifecycle/weather/display, Calendar/Quick Links/legacy Notes detached renderer purity, persisted membership and full original-layout preservation"
}[type];
process.stdout.write(`${JSON.stringify({ ok: true, scope, target, ...(noteScopeProof ? { noteScopeProof } : {}), originalWidgetCount: persisted.widgets.length }, null, 2)}\n`);
