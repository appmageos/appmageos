import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

function fixture() {
  const owner = createCanvasFixture();
  owner.config = {}; owner.currentWorkspaceKey = "0,0";
  owner.layout = { widgets: [], hiddenSystemIcons: ["other"], positions: {}, untouched: { value: 7 } };
  let saved = structuredClone(owner.layout); let nodes = []; let launchHook;
  const calls = []; const native = { appId: "org.appmage.Files", windowInstanceId: "files-a", id: 9, nativeIncarnation: "native-a" };
  owner.log = { warn() {} }; owner.element = { querySelectorAll: () => nodes };
  owner.saveLayout = () => { saved = structuredClone(owner.layout); };
  owner.flushLayout = async () => {};
  owner.rerender = async () => { nodes = ["home", "trash"].filter(id => !owner.layout.hiddenSystemIcons.includes(id)).map(id => ({ dataset: { systemIcon: id } })); };
  owner.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method.endsWith("getSettings")) return structuredClone(saved);
    if (method.endsWith("launchApp")) { launchHook?.(); return { success: true, windowInstanceId: native.windowInstanceId }; }
    if (method.endsWith("listWindows")) return [structuredClone(native)];
    throw new Error(`Unexpected method ${method}`);
  };
  owner.initializeCapabilities();
  return { owner, calls, native, target: { iconId: "home", workspace: "0,0" }, saved: () => saved,
    hook: callback => { launchHook = callback; }, saveMismatch: () => { owner.saveLayout = () => {}; } };
}

test("system shortcut visibility preserves unrelated fields and verifies saved/rendered membership", async () => {
  const f = fixture(); const execute = value => f.owner.applicationContract.execute("desktop.system-icon.visible.set", { ...f.target, value });
  try {
    assert.equal((await execute(false)).verification.passed, true);
    assert.deepEqual(f.saved().hiddenSystemIcons, ["other", "home"]); assert.deepEqual(f.saved().untouched, { value: 7 });
    await assert.rejects(f.owner.applicationContract.execute("desktop.system-icon.open", f.target), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.equal(f.calls.some(call => call.method.endsWith("launchApp")), false);
    assert.equal((await execute(true)).verification.passed, true); assert.deepEqual(f.saved().hiddenSystemIcons, ["other"]);
    const before = structuredClone(f.owner.layout);
    await assert.rejects(f.owner.applicationContract.execute("desktop.system-icon.visible.set", { ...f.target, workspace: "1,0", value: false }), { code: "STALE_TARGET" });
    await assert.rejects(f.owner.applicationContract.execute("desktop.system-icon.visible.set", { ...f.target, value: "no" }), { code: "INVALID_COMMAND_INPUT" });
    assert.deepEqual(f.owner.layout, before);
    f.saveMismatch(); await assert.rejects(execute(false), { code: "VERIFICATION_FAILED" });
  } finally { f.owner.applicationContract.destroy(); }
});

test("system shortcut launch has fixed paths, native-only proof and stale/ambiguous guards", async () => {
  const f = fixture();
  try {
    const result = await f.owner.applicationContract.execute("desktop.system-icon.open", f.target);
    assert.equal(result.verification.evidence.scope, "exact-native-window-not-app-readiness");
    assert.deepEqual(f.calls[0].params, { id: "org.appmage.Files", filePath: "~" });
    await f.owner.applicationContract.execute("desktop.system-icon.open", { ...f.target, iconId: "trash" });
    assert.equal(f.calls.filter(call => call.method.endsWith("launchApp"))[1].params.filePath, "~/.local/share/Trash/files");
    f.hook(() => { f.owner.currentWorkspaceKey = "1,0"; });
    await assert.rejects(f.owner.applicationContract.execute("desktop.system-icon.open", f.target), { code: "STALE_TARGET" });
    f.owner.currentWorkspaceKey = "0,0"; f.hook(null);
    const changed = { ...result.result, nativeIncarnation: "old" };
    await assert.rejects(f.owner.verifySystemIconOpen(f.target, changed), { code: "STALE_TARGET" });
    f.owner.element = { querySelectorAll: () => [{ dataset: { systemIcon: "home" } }, { dataset: { systemIcon: "home" } }] };
    await assert.rejects(f.owner.verifySystemIconVisible({ ...f.target, value: true }), { code: "AMBIGUOUS_TARGET" });
  } finally { f.owner.applicationContract.destroy(); }
});

test("production system shortcut double-click and context menu use the same executor with literal error state", async () => {
  const f = fixture(); const listeners = new Map(); let alert;
  const button = { dataset: {}, style: {}, isConnected: true, disabled: false,
    setAttribute() {}, getAttribute() { return null; }, addEventListener(event, callback) { listeners.set(event, callback); }, removeEventListener(event) { listeners.delete(event); },
    querySelector: () => alert, appendChild: node => { alert = node; } };
  f.owner.button = () => button; f.owner.t = text => text; f.owner.defaultIconPoint = () => ({ x: 0, y: 0 });
  f.owner.bindItemMenu = () => {}; f.owner.makeMovable = () => {};
  f.owner.el = () => ({ dataset: {}, setAttribute(key, value) { this[key] = value; } });
  f.owner.element = { querySelectorAll: () => [button] };
  try {
    f.owner.createSystemIcon({ id: "home", name: "Home", icon: "home", path: "must-not-use-caller-path" }, 0);
    assert.equal(button.dataset.command, "desktop.system-icon.open"); assert.equal(listeners.has("dblclick"), true);
    listeners.get("dblclick")({ preventDefault() {} });
    for (let step = 0; step < 20 && f.calls.length < 3; step++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls[0].params, { id: "org.appmage.Files", filePath: "~" });
    await f.owner.openDesktopItem({ desktopItemType: "system", systemIconId: "home", path: "ignored" });
    assert.equal(f.calls.filter(call => call.method.endsWith("launchApp")).length, 2);
    f.owner.rpc = async () => { throw Object.assign(new Error("private backend detail"), { code: "BACKEND_UNAVAILABLE" }); };
    await assert.rejects(f.owner.applicationContract.execute("desktop.system-icon.open", f.target), { code: "BACKEND_UNAVAILABLE" });
    assert.equal(alert.textContent, "Couldn't open"); assert.equal(alert.title, "BACKEND_UNAVAILABLE"); assert.equal(alert.role, "alert");
    assert.equal(JSON.stringify(f.owner.readSystemIcons()).includes("private backend detail"), false);
  } finally { f.owner.releaseCommandBindings(); f.owner.applicationContract.destroy(); }
});
