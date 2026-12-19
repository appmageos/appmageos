import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../../desktop-shell/src/client/components/desktop/OsDesktopCanvas.js";
import { OsDesktopRoot } from "../../desktop-shell/src/client/components/desktop/OsDesktopRoot.js";
import { createCanvasFixture } from "../../desktop-shell/tests/helpers/desktop-canvas-fixture.js";
function fixture() {
  const canvas = createCanvasFixture();
  canvas.currentWorkspaceKey = "0,0"; canvas.workspaceLocalization = true;
  canvas.layout = { launchers: [], widgets: [] }; let persisted = structuredClone(canvas.layout);
  let renders = 0, writes = 0;
  canvas.isOnCurrentWorkspace = app => app.workspace === canvas.currentWorkspaceKey;
  canvas.saveLayout = () => {}; canvas.rerender = async () => { renders++; };
  canvas.element = { isConnected: true, querySelectorAll: () => canvas.layout.launchers.map(item => ({ dataset: { appId: item.id } })) };
  canvas.rpc = async method => method.endsWith("listApps") ? [{ id: "org.appmage.Calculator", name: "Calculator" }] : persisted;
  canvas.flushLayout = async () => { writes++; persisted = structuredClone(canvas.layout); };
  canvas.initializeCapabilities();
  return { canvas, count: () => ({ renders, writes }), persisted: () => persisted };
}
const input = { appId: "org.appmage.Calculator", workspace: "0,0", value: true };
test("shortcut membership uses the existing Canvas model and independently verifies persistence and render", async () => {
  const f = fixture();
  const result = await f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input);
  assert.equal(result.verification.passed, true);
  assert.equal(f.canvas.layout.launchers[0].workspace, "0,0");
  assert.equal(f.persisted().launchers[0].id, input.appId);
  await f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", { ...input, value: false });
  assert.deepEqual(f.canvas.layout.launchers, []);
  f.canvas.applicationContract.destroy();
});
test("ordinary Canvas rerender replaces DOM without replacing the contract incarnation", async () => {
  const f = fixture();
  f.canvas.rerender = async () => { f.canvas.element = { isConnected: true, querySelectorAll: () => f.canvas.layout.launchers.map(item => ({ dataset: { appId: item.id } })) }; };
  assert.equal((await f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input)).verification.passed, true);
  assert.equal((await f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", { ...input, value: false })).verification.passed, true);
  f.canvas.applicationContract.destroy();
});
test("shortcut refuses unknown, ambiguous, stale and invalid targets before changes", async () => {
  const f = fixture();
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", { ...input, workspace: "1,0" }), { code: "STALE_TARGET" });
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", { ...input, value: "yes" }), { code: "INVALID_COMMAND_INPUT" });
  f.canvas.rpc = async () => [];
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input), { code: "TARGET_NOT_FOUND" });
  f.canvas.rpc = async () => { f.canvas.currentWorkspaceKey = "1,0"; return [{ id: input.appId }]; };
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input), { code: "STALE_TARGET" });
  f.canvas.currentWorkspaceKey = "0,0";
  f.canvas.layout.launchers = [{ id: input.appId, workspace: "0,0" }, { id: input.appId, workspace: "0,0" }];
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input), { code: "AMBIGUOUS_TARGET" });
  assert.equal(f.count().writes, 0); f.canvas.applicationContract.destroy();
});
test("shortcut persistence failure and false saved membership cannot be semantic success", async () => {
  const f = fixture();
  f.canvas.flushLayout = async () => { throw Object.assign(new Error("offline"), { code: "EIO" }); };
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input), { code: "EIO" });
  f.canvas.flushLayout = async () => {};
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.present.set", input), { code: "VERIFICATION_FAILED" });
  f.canvas.applicationContract.destroy();
});
test("human dock shortcut actions invoke the exact same Feature executor", async () => {
  const root = Object.create(OsDesktopRoot.prototype); const calls = [];
  Object.defineProperty(root, "log", { value: { info() {} } });
  root.desktopCanvas = { currentWorkspaceKey: "0,0", applicationContract: { execute: async (...args) => { calls.push(args); return { verified: true }; } } };
  assert.deepEqual(await root.handleContextMenuAction({ action: "desktop_app_shortcut_add", appId: input.appId }), { verified: true });
  assert.deepEqual(await root.handleContextMenuAction({ action: "desktop_app_shortcut_remove", appId: input.appId }), { verified: true });
  assert.deepEqual(calls, [["desktop.shortcut.app.present.set", input], ["desktop.shortcut.app.present.set", { ...input, value: false }]]);
});

test("shortcut launch uses exact existing membership, native lock and rejects failed/stale/ambiguous targets", async () => {
  const f = fixture(), target = { appId: input.appId, workspace: "0,0" };
  f.canvas.layout.launchers = [{ id: input.appId, workspace: "0,0" }];
  f.canvas.element.querySelectorAll = () => [];
  const native = { appId: input.appId, windowInstanceId: "owned", id: 7, nativeIncarnation: "native-7" };
  f.canvas.rpc = async method => method.endsWith("launchApp") ? { success: true, windowInstanceId: "owned" } : [native];
  const answer = await f.canvas.applicationContract.execute("desktop.shortcut.app.open", target);
  assert.equal(answer.verification.passed, true);
  assert.equal(answer.verification.evidence.scope, "exact-native-window-not-app-readiness");
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.open", { ...target, appId: "missing" }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.open", { ...target, workspace: "other" }), { code: "STALE_TARGET" });
  f.canvas.layout.launchers.push(structuredClone(f.canvas.layout.launchers[0]));
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.open", target), { code: "AMBIGUOUS_TARGET" });
  f.canvas.layout.launchers.pop();
  f.canvas.rpc = async () => ({ success: false });
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.open", target), { code: "VERIFICATION_FAILED" });
  assert.equal(f.canvas.readAppShortcuts().errors[0].code, "VERIFICATION_FAILED");
  f.canvas.rpc = async method => {
    if (method.endsWith("launchApp")) { f.canvas.layout.launchers[0] = structuredClone(f.canvas.layout.launchers[0]); return { success: true, windowInstanceId: "owned" }; }
    return [native];
  };
  await assert.rejects(f.canvas.applicationContract.execute("desktop.shortcut.app.open", target), { code: "STALE_TARGET" });
  f.canvas.applicationContract.destroy();
});

test("actual app-icon double-click and context Open use one shared semantic command", async () => {
  const f = fixture(), calls = [], handlers = new Map();
  f.canvas.applicationContract.execute = async (...args) => { calls.push(args); return { accepted: true }; };
  f.canvas.button = () => ({ dataset: {}, style: {}, addEventListener: (event, callback) => handlers.set(event, callback), removeEventListener() {} });
  f.canvas.layout.positions = {}; f.canvas.defaultIconPoint = () => ({ x: 0, y: 0 });
  f.canvas.bindItemMenu = () => {}; f.canvas.makeMovable = () => {}; f.canvas.escape = value => value; f.canvas.t = value => value;
  const icon = f.canvas.createAppIcon({ id: input.appId }, 0);
  handlers.get("dblclick")({ currentTarget: icon }); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await f.canvas.openDesktopItem({ desktopItemType: "app", desktopAppId: input.appId }), { accepted: true });
  assert.deepEqual(calls, Array(2).fill(["desktop.shortcut.app.open", { appId: input.appId, workspace: "0,0" }]));
  f.canvas.applicationContract.destroy();
});
