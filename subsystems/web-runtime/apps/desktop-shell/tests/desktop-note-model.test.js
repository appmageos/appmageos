import test from "node:test";
import assert from "node:assert/strict";
import { notePresentation, materializeNoteEdit, updateNoteTasks, checklistFromText } from "../src/client/DesktopNoteModel.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { DesktopNotesWidget } from "../src/client/components/widgets/DesktopNotesWidget.js";

test("archive restoration rejects stale/ambiguous targets and verifies persisted content, not acknowledgement", async () => {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  const note = { id: "archived", type: "notes", workspace: "1,0", text: "private literal", tasks: [{ id: "a", text: "task", done: true }] };
  owner.layout = { widgets: [], archivedWidgets: [structuredClone(note)] };
  owner.findAvailableWidgetPoint = () => ({ x: 24, y: 24 });
  owner.saveLayout = () => {}; owner.rerender = () => {};
  let saved;
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => saved;
  const before = structuredClone(owner.layout);
  await assert.rejects(owner.restoreWorkspaceNote({ widgetId: "archived", workspace: "1,0" }), { code: "STALE_TARGET" });
  assert.deepEqual(owner.layout, before);
  owner.layout.archivedWidgets.push(structuredClone(note));
  await assert.rejects(owner.restoreArchivedWidget("archived"), { code: "AMBIGUOUS_TARGET" });
  owner.layout.archivedWidgets.pop();
  const input = { widgetId: "archived", workspace: "0,0" };
  const result = await owner.restoreWorkspaceNote(input);
  assert.notEqual(result.widgetId, note.id);
  assert.equal(Object.hasOwn(result, "text"), false);
  assert.deepEqual(owner.layout.widgets[0].tasks, note.tasks);
  assert.equal((await owner.verifyRestoredNote(input, result)).passed, true);
  assert.equal((await owner.verifyRestoredNote(input, { ...result, archivedWidgetId: "wrong" })).passed, false);
  for (const value of ["", null, "bad\0id", "x".repeat(257)]) await assert.rejects(owner.restoreArchivedWidget(value), { code: "INVALID_COMMAND_INPUT" });
  saved.widgets[0].text = "wrong";
  assert.equal((await owner.verifyRestoredNote(input, result)).passed, false);
  await assert.rejects(owner.restoreWorkspaceNote(input), { code: "TARGET_NOT_FOUND" });
  const contract = owner.initializeCapabilities();
  const state = contract.states.get("desktop.widgets.state").read();
  assert.deepEqual(state.archivedNotes, []);
  assert.equal(JSON.stringify(state).includes("private literal"), false);
});

test("note presentation is pure and derived task IDs remain stable until an edit", () => {
  const widget = { id: "owned", type: "notes", mode: "todo", text: "first\nsecond" };
  const before = structuredClone(widget);
  const first = notePresentation(widget);
  for (let index = 0; index < 100; index++) assert.equal(notePresentation(widget, first), first);
  assert.deepEqual(widget, before);
  assert.equal(first.view.tasks.length, 2);
  const target = materializeNoteEdit(widget, first);
  assert.equal(target, widget); assert.deepEqual(widget.tasks, first.view.tasks);
  assert.notEqual(widget.tasks, first.view.tasks);
  target.tasks[0].done = true;
  assert.equal(first.view.tasks[0].done, false);
});

test("legacy selection edits preserve siblings and empty active text does not leak parent text", () => {
  const widget = { id: "owned", text: "parent text", activeNoteId: "b", notes: [
    { id: "a", title: "first", text: "untouched" }, { id: "b", title: "second", text: "", mode: "note" }
  ] };
  const original = structuredClone(widget);
  const view = notePresentation(widget);
  assert.equal(view.view.text, ""); assert.deepEqual(widget, original);
  materializeNoteEdit(widget, view).text = "edited";
  assert.deepEqual(widget.notes[0], original.notes[0]);
  assert.equal(widget.notes[1].text, "edited");
  assert.equal(widget.text, "parent text"); assert.equal(widget.activeNoteId, "b");
  widget.activeNoteId = "a";
  assert.throws(() => materializeNoteEdit(widget, view), { code: "STALE_TARGET" });
});

test("production renderer cache uses pure presentation, not stored normalization", () => {
  const widget = { id: "owned", type: "notes", mode: "todo", text: "first" };
  const owner = new DesktopNotesWidget({ widget });
  const before = structuredClone(widget);
  const view = owner.readNotePresentation(widget);
  const body = { dataset: { renderedNoteId: widget.id } };
  owner.element = body;
  owner._renderedNoteViews = new WeakMap([[body, view]]);
  owner.render();
  assert.deepEqual(widget, before);
  const note = owner.materializeNoteEdit(widget);
  note.title = "updated";
  assert.equal(owner.readNotePresentation(widget).view.title, "updated");
});

test("stale presentation cannot overwrite newer content on the same selected note", () => {
  const widget = { id: "owned", title: "original", text: "original" };
  const presentation = notePresentation(widget);
  widget.text = "newer external edit";
  const before = structuredClone(widget);
  assert.throws(() => materializeNoteEdit(widget, presentation), { code: "STALE_TARGET" });
  assert.deepEqual(widget, before);
  assert.equal(materializeNoteEdit(widget, notePresentation(widget)), widget);
});

test("checklist markup is read-only and escapes record IDs", () => {
  const owner = new DesktopNotesWidget({});
  owner.t = value => value;
  const widget = { tasks: [{ id: 'owned" data-extra="bad', text: "literal <text>" }] };
  const before = structuredClone(widget);
  const markup = owner.noteChecklistMarkup(widget);
  assert.ok(markup.includes('data-note-task="owned&quot; data-extra=&quot;bad"'));
  assert.deepEqual(widget, before);
  const missing = {}; owner.noteChecklistMarkup(missing); assert.deepEqual(missing, {});
});

test("production gallery escapes archived IDs in the exact restore attribute", () => {
  const owner = createCanvasFixture();
  owner.t = value => value;
  owner.layout = { archivedWidgets: [{ id: 'owned" data-extra="literal', type: "notes", title: "<literal>", text: "safe" }] };
  owner.installedWidgetTypes = new Set();
  const dialog = { setAttribute() {}, querySelector() { return null; }, querySelectorAll() { return []; } };
  owner.el = () => dialog;
  owner.element = { querySelector() { return null; }, appendChild(value) { assert.equal(value, dialog); } };
  owner.showComposer("widget");
  assert.ok(dialog.innerHTML.includes('data-restore-note="owned&quot; data-extra=&quot;literal"'));
  assert.ok(dialog.innerHTML.includes("&lt;literal&gt;"));
  assert.equal(dialog.innerHTML.includes('data-restore-note="owned" data-extra="literal"'), false);
});

test("production note title binding shares its child executor and rejects replaced or detached editors", async () => {
  const canvas = createCanvasFixture();
  let saves = 0;
  canvas.saveLayout = () => { saves++; };
  const widget = { id: "owned", activeNoteId: "a", notes: [
    { id: "a", title: "first", text: "one" }, { id: "b", title: "second", text: "two" }
  ] };
  widget.type = "notes"; widget.workspace = "0,0";
  canvas.layout = { widgets: [widget] };
  canvas.isOnCurrentWorkspace = () => true;
  const listeners = new Map();
  let title;
  const card = { dataset: {}, style: { setProperty() {} }, querySelector() { return null; }, querySelectorAll() { return []; } };
  const body = {
    dataset: {}, closest: () => card,
    contains: element => element === title,
    querySelector: selector => selector === ".sticky-note-title" ? title : null,
    querySelectorAll: () => [],
    set innerHTML(value) {
      title = { dataset: {}, value: "", isConnected: true,
        addEventListener(type, callback) { listeners.set(this, callback); },
        removeEventListener() {}, setAttribute() {} };
    }
  };
  const owner = new DesktopNotesWidget({ canvas, widget, body });
  owner.t = value => value;
  owner.initializeCapabilities();
  owner.render();
  const originalTitle = title;
  title.value = "edited first";
  listeners.get(title)({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(widget.notes[0].title, "edited first");
  assert.equal(widget.notes[1].title, "second");
  assert.equal(saves, 1);
  widget.activeNoteId = "b";
  originalTitle.value = "must not retarget";
  listeners.get(originalTitle)({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(widget.notes[1].title, "second"); assert.equal(saves, 1);
  owner.render();
  listeners.get(originalTitle)({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saves, 1);
  title.isConnected = false;
  listeners.get(title)({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saves, 1); assert.equal(widget.notes[1].title, "second");
  for (let count = 0; count < 50; count++) { body.dataset.renderedNoteId = ""; owner.render(); }
  assert.equal(owner._commandBindings.size, 1);
  assert.equal(owner.applicationContract.listeners.size, 1);
  owner.destroy();
  assert.equal(owner._commandBindings.size, 0);
});

test("production archive and restore preserve legacy note content and unrelated records", async () => {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  owner.workspaceLocalization = true;
  owner.isOnCurrentWorkspace = widget => widget.workspace === "0,0";
  owner.findAvailableWidgetPoint = () => ({ x: 24, y: 24 });
  let saves = 0, renders = 0;
  owner.saveLayout = () => { saves++; };
  owner.rerender = () => { renders++; };
  const note = { id: "owned", type: "notes", workspace: "0,0", x: 24, y: 24,
    activeNoteId: "second", notes: [{ id: "first", text: "preserve" },
      { id: "second", mode: "todo", text: "two", tasks: [{ id: "task", text: "two", done: true }] }] };
  const other = { id: "other", type: "clock", workspace: "0,0", custom: "unchanged" };
  const archivedOther = { id: "old", type: "notes", text: "unchanged archive" };
  owner.layout = { widgets: [other, note], archivedWidgets: [archivedOther] };
  const original = structuredClone(note);
  owner.removeWidgetById("owned");
  assert.deepEqual(owner.layout.widgets, [other]);
  const archived = owner.layout.archivedWidgets.find(item => item.id === "owned");
  const { archivedAt, ...content } = archived;
  assert.equal(typeof archivedAt, "string"); assert.deepEqual(content, original);
  assert.notEqual(archived.notes, note.notes);
  await owner.restoreArchivedWidget("owned");
  assert.deepEqual(owner.layout.archivedWidgets, [archivedOther]);
  assert.equal(owner.layout.widgets[0], other);
  const restored = owner.layout.widgets[1];
  assert.notEqual(restored.id, original.id);
  assert.equal(Object.hasOwn(restored, "archivedAt"), false);
  assert.deepEqual(restored.notes, original.notes);
  assert.equal(restored.activeNoteId, original.activeNoteId);
  assert.equal(saves, 2); assert.equal(renders, 2);
});

test("Notes child callbacks verify actual state rather than acknowledgement", () => {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  owner.isOnCurrentWorkspace = widget => widget.workspace === owner.currentWorkspaceKey;
  owner.layout = { widgets: [{ id: "owned", type: "notes", workspace: "0,0", activeNoteId: "a",
    notes: [{ id: "a", text: "original" }, { id: "b", text: "sibling" }] }] };
  let saves = 0;
  owner.saveLayout = () => { saves++; };
  const note = new DesktopNotesWidget({ canvas: owner, widget: owner.layout.widgets[0] });
  const contract = note.initializeCapabilities();
  const text = contract.commands.get("desktop.widget.note.text.set");
  const title = contract.commands.get("desktop.widget.note.title.set");
  const state = contract.states.get("desktop.widget.note.state");
  const target = { widgetId: "owned", workspace: "0,0", noteId: "a" };
  const input = { ...target, value: "literal <markup>" };
  assert.equal(text.verify(input).passed, false);
  assert.deepEqual(text.execute(input), { noteId: "a", verificationScope: "ui" });
  assert.deepEqual(text.verify(input), { passed: true, scope: "ui" });
  assert.equal(state.read(target).text, input.value);
  assert.equal(owner.layout.widgets[0].notes[1].text, "sibling");
  title.execute({ ...target, value: "" });
  assert.equal(title.verify({ ...target, value: "" }).passed, true);
  const saved = structuredClone(owner.layout);
  for (const value of ["bad\0text", "x".repeat(65537), 42])
    assert.throws(() => text.execute({ ...target, value }), { code: "INVALID_COMMAND_INPUT" });
  assert.throws(() => text.execute({ ...target, noteId: "b", value: "wrong selection" }), { code: "STALE_TARGET" });
  assert.deepEqual(owner.layout, saved); assert.equal(saves, 2);
  owner.layout.widgets.push(structuredClone(owner.layout.widgets[0]));
  assert.throws(() => state.read(target), { code: "AMBIGUOUS_TARGET" });
  owner.layout.widgets.pop();
  owner.layout.widgets[0].notes.push({ id: "a", text: "duplicate" });
  assert.throws(() => state.read(target), { code: "AMBIGUOUS_TARGET" });
});

test("Notes commands pass production contract schema and verification gates", async () => {
  const owner = createCanvasFixture();
  owner.isOnCurrentWorkspace = () => true;
  owner.layout = { widgets: [{ id: "owned", type: "notes", workspace: "0,0", text: "original" }] };
  owner.saveLayout = () => {};
  const note = new DesktopNotesWidget({ canvas: owner, widget: owner.layout.widgets[0] });
  const contract = note.initializeCapabilities();
  const input = { widgetId: "owned", workspace: "0,0", noteId: "owned", value: "new text" };
  const result = await contract.execute("desktop.widget.note.text.set", input);
  assert.equal(result.verification.passed, true);
  const color = await contract.execute("desktop.widget.note.color.set", { ...input, value: "blue" });
  assert.equal(color.verification.passed, true);
  const mode = await contract.execute("desktop.widget.note.mode.set", { ...input, value: "todo" });
  assert.equal(mode.verification.passed, true);
  assert.equal(owner.layout.widgets[0].tasks[0].text, "new text");
  const taskInput = { ...input, taskId: "owned-task", value: "owned checklist" };
  assert.equal((await contract.execute("desktop.widget.note.task.create", taskInput)).verification.passed, true);
  assert.equal((await contract.execute("desktop.widget.note.task.done.set", { ...taskInput, value: true })).verification.passed, true);
  assert.equal(note.readWidgetNoteTask(taskInput).done, true);
  assert.equal((await contract.execute("desktop.widget.note.task.text.set", { ...taskInput, value: "renamed" })).verification.passed, true);
  await assert.rejects(contract.execute("desktop.widget.note.task.create", taskInput), { code: "TARGET_ALREADY_EXISTS" });
  assert.equal((await contract.execute("desktop.widget.note.task.remove", { widgetId: "owned", workspace: "0,0", noteId: "owned", taskId: "owned-task" })).verification.passed, true);
  assert.equal(note.readWidgetNoteTask(taskInput), null);
  await assert.rejects(contract.execute("desktop.widget.note.task.done.set", { ...taskInput, value: true }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(contract.execute("desktop.widget.note.color.set", { ...input, value: "unknown" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(contract.execute("desktop.widget.note.mode.set", { ...input, value: "html" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(contract.execute("desktop.widget.note.text.set", { ...input, extra: true }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(contract.execute("desktop.widget.note.title.set", { ...input, value: "x".repeat(513) }), { code: "INVALID_COMMAND_INPUT" });
  note.applyWidgetNoteField = () => ({ noteId: "owned", verificationScope: "ui" });
  await assert.rejects(contract.execute("desktop.widget.note.text.set", { ...input, value: "not applied" }), { code: "VERIFICATION_FAILED" });
  note.applyWidgetNoteField = () => {
    owner.layout.widgets[0].workspace = "1,0";
    return { noteId: "owned", verificationScope: "ui" };
  };
  await assert.rejects(contract.execute("desktop.widget.note.text.set", { ...input, value: "replaced during execution" }), { code: "STALE_TARGET" });
});

test("closing a note at archive capacity does not evict unrelated user content", () => {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0"; owner.workspaceLocalization = true;
  owner.isOnCurrentWorkspace = () => true;
  owner.saveLayout = () => {}; owner.rerender = () => {};
  const archived = Array.from({ length: 30 }, (_, index) => ({ id: `prior-${index}`, type: "notes", text: `saved-${index}` }));
  const before = structuredClone(archived);
  owner.layout = { widgets: [{ id: "owned", type: "notes", workspace: "0,0", text: "new" }], archivedWidgets: archived };
  owner.removeWidgetById("owned");
  assert.equal(owner.layout.archivedWidgets.length, 31);
  assert.deepEqual(owner.layout.archivedWidgets.slice(0, 30), before);
  assert.equal(owner.layout.archivedWidgets[30].text, "new");
});

test("checklist edits are pure, exact-targeted and reject invalid or duplicate records", () => {
  const original = notePresentation({ id: "owned", mode: "todo", tasks: [{ id: "one", text: "first", done: false }] });
  const before = structuredClone(original.view);
  const added = updateNoteTasks(original, "create", { taskId: "two", value: "second" });
  assert.equal(added.length, 2); assert.deepEqual(original.view, before);
  const checked = updateNoteTasks({ view: { mode: "todo", tasks: added } }, "done", { taskId: "two", value: true });
  assert.equal(checked[1].done, true); assert.equal(added[1].done, false);
  assert.equal(updateNoteTasks(original, "remove", { taskId: "one" }).length, 0);
  assert.throws(() => updateNoteTasks(original, "create", { taskId: "one", value: "duplicate" }), { code: "TARGET_ALREADY_EXISTS" });
  assert.throws(() => updateNoteTasks(original, "done", { taskId: "missing", value: true }), { code: "TARGET_NOT_FOUND" });
  assert.throws(() => updateNoteTasks(original, "done", { taskId: "one", value: 1 }), { code: "INVALID_COMMAND_INPUT" });
  assert.throws(() => updateNoteTasks({ view: { mode: "todo", tasks: [...added, added[0]] } }, "remove", { taskId: "one" }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.deepEqual(original.view, before);
});

test("checklist conversion derives empty-array notes and preserves matching identities and checked state", () => {
  assert.equal(checklistFromText("first\nsecond", []).length, 2);
  const previous = [{ id: "first-id", text: "first", done: true }, { id: "second-id", text: "second", done: false }];
  const before = structuredClone(previous);
  const next = checklistFromText("second\nnew\nfirst", previous);
  assert.equal(next[0].id, "second-id"); assert.equal(next[2].id, "first-id"); assert.equal(next[2].done, true);
  assert.equal(next[1].text, "new"); assert.deepEqual(previous, before);
  const owner = createCanvasFixture();
  owner.isOnCurrentWorkspace = () => true; owner.saveLayout = () => {};
  owner.layout = { widgets: [{ id: "owned", type: "notes", workspace: "0,0", mode: "note", text: "first", tasks: [] }] };
  const note = new DesktopNotesWidget({ canvas: owner, widget: owner.layout.widgets[0] });
  const target = { widgetId: "owned", workspace: "0,0", noteId: "owned" };
  note.applyWidgetNoteField(target, "mode", "todo");
  assert.equal(owner.layout.widgets[0].tasks[0].text, "first");
  note.applyWidgetNoteTask({ ...target, taskId: "new" }, "create", "new");
  note.applyWidgetNoteTask({ ...target, taskId: "new" }, "remove");
  assert.equal(owner.layout.widgets[0].text, "first");
  note.applyWidgetNoteField(target, "mode", "note");
  note.applyWidgetNoteField(target, "text", " first ");
  note.applyWidgetNoteField(target, "mode", "todo");
  note.applyWidgetNoteTask({ ...target, taskId: owner.layout.widgets[0].tasks[0].id }, "done", true);
  assert.equal(owner.layout.widgets[0].text, " first ", "Checking a task does not rewrite literal text");
});
