import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { ComponentBase } from "../../system-ui-server/src/client/core/ComponentBase.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { DesktopNotesWidget } from "../src/client/components/widgets/DesktopNotesWidget.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

function controller() {
  const live = Object.assign(Object.create(UiController.prototype), {
    instanceId: "canvas-controller", generation: 1, commands: new Map(), controls: new Map(), readinessPhase: "ready", register() {}
  });
  live.runtimeContext = () => ({ controllerInstanceId: live.instanceId, generation: live.generation, readinessPhase: live.readinessPhase });
  return live;
}

test("Canvas fields have exact managed readiness, independent scopes and scoped retirement", async () => {
  const live = controller(), parent = new ComponentBase({ appClient: {} }); parent.uiController = live;
  const first = createCanvasFixture(), second = createCanvasFixture();
  first.rpc = second.rpc = async () => ({});
  first.uiController = second.uiController = live;
  assert.equal(first.applicationContract, undefined, "Construction must not create a parallel contract");
  first.initializeCapabilities();
  const operation = { kind: "command", id: "app.state.read", componentInstanceId: first._componentCapabilityInstanceId,
    value: { id: "desktop.widgets.state" } };
  await assert.rejects(live.executeSemantic(operation), { code: "TARGET_NOT_READY" });
  await parent.initializeChild(first); await parent.initializeChild(second);
  assert.notEqual(first.applicationContract, second.applicationContract);
  await assert.rejects(live.executeSemantic({ ...operation, componentInstanceId: undefined }), { code: "AMBIGUOUS_TARGET" });
  assert.equal((await live.executeSemantic(operation)).result.value.workspace, "0,0");
  const originalWrapper = first.desktopWidgetCreateCommand;
  await parent.releaseChild(first);
  await assert.rejects(live.executeSemantic(operation), { code: "COMMAND_NOT_FOUND" });
  assert.throws(() => originalWrapper.call(first, {}), { code: "CONTRACT_CLOSED" });
  assert.notEqual(second.applicationContract.destroyed, true);
  parent.destroy();
  assert.equal(second.applicationContract.destroyed, true); assert.equal(live.commands.size, 0);
});

test("all Canvas schemas derive statically and match actual runtime fields", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const result = await extractComponentCapabilities(path.join(root,
    "subsystems/web-runtime/apps/desktop-shell/src/client/components/desktop/OsDesktopCanvas.js"), root, {
      packageRoot: path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client")
    });
  const canvas = createCanvasFixture(), contract = canvas.initializeCapabilities();
  const note = new DesktopNotesWidget({ canvas, widget: { id: "owned", type: "notes" } });
  const noteContract = note.initializeCapabilities();
  try {
    assert.equal(result.commands.length, 31); assert.equal(result.states.length, 12);
    assert.deepEqual(result.gaps, []);
    assert.ok(result.commands.every(item => item.verification && ["OsDesktopCanvas", "DesktopNotesWidget"].includes(item.component)));
    assert.equal(result.commands.filter(item => item.component === "OsDesktopCanvas").length, 23);
    assert.equal(contract.commands.has("desktop.widget.note.text.set"), false, "Canvas must not aggregate child commands");
    assert.deepEqual(result.commands.map(item => item.id), [...contract.commands.keys(), ...noteContract.commands.keys()].filter(id => id !== "app.state.read" && id !== "app.events.read").sort());
    for (const kind of ["commands", "states"]) for (const metadata of result[kind]) {
      const owner = metadata.component === "OsDesktopCanvas" ? contract : noteContract;
      assert.deepEqual(metadata.inputSchema, JSON.parse(JSON.stringify(owner[kind].get(metadata.id).inputSchema)), metadata.id);
    }
  } finally { note.destroy(); canvas.rpc = async () => ({}); canvas.destroy(); }
});

test("repeated Notes expose separate scopes, reject foreign records and retire without retargeting", async () => {
  const live = controller(), canvas = createCanvasFixture(); canvas.uiController = live;
  canvas.rpc = async () => ({}); canvas.saveLayout = () => {};
  canvas.layout.widgets = [{ id: "first", type: "notes", text: "first" }, { id: "second", type: "notes", text: "second" }];
  canvas.isOnCurrentWorkspace = () => true;
  const first = new DesktopNotesWidget({ canvas, widget: canvas.layout.widgets[0] });
  const second = new DesktopNotesWidget({ canvas, widget: canvas.layout.widgets[1] });
  await canvas.initializeChild(first); await canvas.initializeChild(second);
  canvas.noteWidgets.set(first.widget, first); canvas.noteWidgets.set(second.widget, second);
  const input = { widgetId: "first", workspace: "0,0", noteId: "first", value: "changed" };
  const operation = { kind: "command", id: "desktop.widget.note.text.set", value: input };
  await assert.rejects(live.executeSemantic(operation), { code: "AMBIGUOUS_TARGET" });
  const exact = { ...operation, componentInstanceId: first._componentCapabilityInstanceId };
  assert.equal((await live.executeSemantic(exact)).result.verification.passed, true);
  assert.equal(second.widget.text, "second");
  await assert.rejects(live.executeSemantic({ ...exact, value: { ...input, widgetId: "second", noteId: "second" } }), { code: "STALE_TARGET" });
  const retained = first.setText;
  await canvas.releaseChild(first);
  assert.deepEqual(canvas.notePlacementState(canvas.layout.widgets[0]), { componentInstanceId: null, readinessPhase: "not-mounted" });
  await assert.rejects(live.executeSemantic(exact), { code: "COMMAND_NOT_FOUND" });
  assert.throws(() => retained.call(first, input), { code: "CONTRACT_CLOSED" });
  assert.notEqual(second.applicationContract.destroyed, true);
  canvas.destroy(); assert.equal(second.applicationContract.destroyed, true); assert.equal(live.commands.size, 0);
});

test("Canvas mounts the real Notes renderer and composition teardown revokes that exact scope", async () => {
  const canvas = createCanvasFixture({ appClient: { tx: { t: value => value } } });
  canvas.uiController = controller(); canvas.rpc = async () => ({});
  const widget = { id: "owned", type: "notes", text: "untouched", workspace: "0,0" };
  canvas.layout.widgets = [widget];
  const root = canvas.element = {};
  const body = { dataset: {}, isConnected: true, querySelector() { return null; }, querySelectorAll() { return []; }, closest: () => card };
  const card = { dataset: {}, style: { setProperty() {} }, querySelector: () => body };
  const before = structuredClone(widget);
  const child = await canvas.mountNoteWidget(widget, card, root);
  assert.ok(child instanceof DesktopNotesWidget);
  assert.equal(child.element, body); assert.equal(child.widget, widget);
  assert.equal(canvas.notePlacementState(widget).componentInstanceId, child._componentCapabilityInstanceId);
  assert.equal(canvas.notePlacementState(widget).readinessPhase, "ready");
  assert.deepEqual(widget, before, "Composition must not normalize persisted content");
  await canvas.releaseNoteWidgets();
  assert.equal(child._componentDisposed, true); assert.equal(canvas.noteWidgets.size, 0);
  assert.equal(canvas.uiController.commands.size, 0); canvas.destroy();
});

test("late Notes initialization cannot republish a removed placement or revive session subscriptions", async () => {
  let unblock, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const permission = new Promise(resolve => { unblock = resolve; });
  const events = new EventEmitter();
  const canvas = createCanvasFixture({ appClient: { isLoggedIn: () => true, events: { local: events },
    sessionTokenHandler: { hasPermission: async () => { started(); return permission; } } } });
  canvas.uiController = controller(); canvas.rpc = async () => ({});
  const widget = { id: "pending", type: "notes" }; canvas.layout.widgets = [widget];
  canvas.element = {};
  const pending = canvas.mountNoteWidget(widget, { querySelector: () => null }, canvas.element);
  const rejected = assert.rejects(pending, { code: "CONTRACT_CLOSED" });
  await waiting;
  await canvas.releaseNoteWidgets();
  unblock(true); await rejected;
  assert.equal(canvas.noteWidgets.size, 0); assert.equal(canvas.uiController.commands.size, 0);
  assert.equal(events.listenerCount("SERVER_CONNECTED"), 0);
  assert.equal(events.listenerCount("USER_LOGGED_IN"), 0);
  canvas.destroy();
});

test("Canvas coalesces competing rerenders without overlapping child lifecycle generations", async () => {
  const priorDocument = globalThis.document;
  const canvas = createCanvasFixture(); canvas.rpc = async () => ({});
  const appended = [];
  globalThis.document = { querySelector: () => ({ appendChild: element => appended.push(element) }) };
  let start, unblock, renders = 0, active = 0, maximum = 0;
  const started = new Promise(resolve => { start = resolve; });
  const blocked = new Promise(resolve => { unblock = resolve; });
  canvas.element = { remove() {} };
  canvas.render = async () => {
    active++; maximum = Math.max(maximum, active); renders++;
    if (renders === 1) { start(); await blocked; }
    active--;
    return canvas.element = { generation: renders, remove() {} };
  };
  try {
    const first = canvas.rerender(); await started;
    const second = canvas.rerender(), third = canvas.rerender();
    unblock(); await Promise.all([first, second, third]);
    assert.equal(maximum, 1); assert.equal(renders, 2);
    assert.deepEqual(appended.map(item => item.generation), [1, 2]);
    assert.equal(canvas._rerenderPromise, null);
  } finally { canvas.destroy(); globalThis.document = priorDocument; }
});

test("restoring a note waits for actual composition, not just record insertion", async () => {
  const canvas = createCanvasFixture();
  canvas.layout.archivedWidgets = [{ id: "archived", type: "notes", text: "preserve" }];
  canvas.saveLayout = () => {}; canvas.findAvailableWidgetPoint = () => ({ x: 20, y: 20 });
  let unblock, entered;
  const started = new Promise(resolve => { entered = resolve; });
  canvas.rerender = () => { entered(); return new Promise(resolve => { unblock = resolve; }); };
  let settled = false;
  const restored = canvas.restoreArchivedWidget("archived").then(value => { settled = true; return value; });
  await started; await Promise.resolve();
  assert.equal(settled, false);
  unblock(); const id = await restored;
  assert.equal(settled, true); assert.equal(canvas.layout.widgets[0].id, id);
});
