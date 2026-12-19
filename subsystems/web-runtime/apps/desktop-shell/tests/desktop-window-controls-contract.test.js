import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { WindowControlsApplet } from "../src/client/components/applets/WindowControlsApplet.js";

function fixture() {
  const args = { appletId: "windowcontrols", appletInstanceId: "applet-a", windowId: "7", nativeIncarnation: "native-a" };
  const instance = Object.assign(new WindowControlsApplet({}), { element: { isConnected: true, querySelector: () => null }, agentWindowControlsInstanceId: args.appletInstanceId, agentWindowTarget: { windowId: args.windowId, nativeIncarnation: args.nativeIncarnation } });
  const win = { id: "7", nativeIncarnation: "native-a", maximized: false, minimized: false };
  let rows = [win]; const calls = []; let beforeLookup;
  const owner = { applets: new Map([[args.appletId, instance]]), rpc: async (method, value) => {
    calls.push({ method, value });
    if (method.endsWith("listWindows")) { beforeLookup?.(); return structuredClone(rows); }
    if (method.endsWith("performAction")) { if (value.action === "close") rows = []; else if (value.action === "minimize") win.minimized = true; else win.maximized = !win.maximized; return { phase: "dispatched", verified: false }; }
    throw new Error("Unexpected method");
  } };
  instance.panel = owner; instance.rpc = (...args) => owner.rpc(...args);
  const contract = instance.initializeCapabilities();
  return { args, instance, win, owner, contract, calls, setRows: value => { rows = value; }, hook: callback => { beforeLookup = callback; } };
}
test("exact applet/native targets forward the native lock and verify compositor state, not dispatch", async () => {
  for (const action of ["toggle-maximize", "minimize", "close"]) {
    const f = fixture();
    try { const result = await f.contract.execute("desktop.panel.window.action", { ...f.args, action });
      assert.equal(result.verification.passed, true); assert.equal(result.verification.evidence.scope, "exact-native-window-post-state");
      assert.deepEqual(f.calls.find(call => call.method.endsWith("performAction")).value, { id: "7", expectedIncarnation: "native-a", action });
    } finally { f.contract.destroy(); }
  }
});
test("wrong displayed target, native reuse, remount, duplicate and invalid action refuse before mutation", async () => {
  const variants = [
    [f => { f.instance.agentWindowTarget = null; }, "STALE_TARGET"],
    [f => { f.instance.agentWindowControlsInstanceId = "new"; }, "STALE_TARGET"],
    [f => { f.win.nativeIncarnation = "reused"; }, "STALE_TARGET"],
    [f => f.setRows([f.win, { ...f.win }]), "AMBIGUOUS_TARGET"],
    [f => f.setRows([]), "TARGET_NOT_FOUND"],
    [f => { delete f.win.maximized; }, "STATE_UNAVAILABLE"],
    [f => f.hook(() => { f.instance.agentWindowTarget = { windowId: 8, nativeIncarnation: "other" }; }), "STALE_TARGET"]
  ];
  for (const [change, code] of variants) {
    const f = fixture(); change(f);
    try { await assert.rejects(f.contract.execute("desktop.panel.window.action", { ...f.args, action: "toggle-maximize" }), { code });
      assert.equal(f.calls.some(call => call.method.endsWith("performAction")), false);
    } finally { f.contract.destroy(); }
  }
  const f = fixture(); try { await assert.rejects(f.contract.execute("desktop.panel.window.action", { ...f.args, action: "kill-all" }), { code: "INVALID_COMMAND_INPUT" }); assert.equal(f.calls.length, 0); } finally { f.contract.destroy(); }
});
test("post-dispatch replacement cannot verify and unconfirmed acknowledgement is not success", async () => {
  const f = fixture();
  try {
    const rpc = f.owner.rpc;
    f.owner.rpc = async (method, value) => { if (method.endsWith("performAction")) { f.win.nativeIncarnation = "reused"; return { phase: "dispatched" }; } return rpc(method, value); };
    await assert.rejects(f.contract.execute("desktop.panel.window.action", { ...f.args, action: "minimize" }), { code: "STALE_TARGET" });
    f.win.nativeIncarnation = "native-a";
    f.owner.rpc = async (method, value) => method.endsWith("performAction") ? { success: true } : rpc(method, value);
    await assert.rejects(f.contract.execute("desktop.panel.window.action", { ...f.args, action: "close" }), { code: "DISPATCH_NOT_CONFIRMED" });
  } finally { f.contract.destroy(); }
});
test("native window IDs are nonempty RPC strings; invalid identities never reach the backend", async () => {
  for (const windowId of [7, ""]) {
    const f = fixture();
    try {
      await assert.rejects(f.contract.execute("desktop.panel.window.action", { ...f.args, windowId, action: "close" }), { code: "INVALID_COMMAND_INPUT" });
      assert.equal(f.calls.length, 0);
    } finally { f.contract.destroy(); }
  }
});
test("actual applet render binds all buttons and treats title as literal text; missing native identity disables action", async () => {
  const f = fixture(); const owner = Object.create(WindowControlsApplet.prototype); const bindings = [];
  const buttons = [0, 1, 2].map(() => ({ disabled: false, setAttribute() {} })); const title = {}; const icon = {};
  const element = { isConnected: true, style: { setProperty() {} }, classList: { add() {}, remove() {} }, addEventListener() {}, querySelectorAll: () => buttons,
    querySelector: selector => selector === ".pill-text" ? title : selector.endsWith(" i") ? icon : selector.includes("win-close") ? buttons[0] : selector.includes("win-minimize") ? buttons[1] : buttons[2] };
  const shown = { id: "7", nativeIncarnation: "native-a", active: true, title: "Literal <b>window</b>", type: "native", appId: "test", maximized: false };
  const managed = new Proxy({}, { get: (_target, key) => owner[key] });
  owner.panel = { activeWindowTitle: shown.title, lastWindowStates: [shown], applets: new Map([["windowcontrols", managed]]) };
  owner.agentWindowControlsInstanceId = "applet-a"; owner.el = () => element; owner.t = text => text;
  owner.bindCommand = (button, binding) => bindings.push({ button, binding });
  await owner.render();
  assert.equal(element.innerHTML.includes(shown.title), false); assert.equal(title.textContent, shown.title);
  assert.deepEqual(bindings.map(item => item.binding.input().action), ["close", "minimize", "toggle-maximize"]);
  assert.ok(bindings.every(item => item.binding.commandId === "desktop.panel.window.action" && item.binding.input().nativeIncarnation === "native-a"));
  owner.updateWindowState([{ ...shown, nativeIncarnation: undefined }]); assert.ok(buttons.every(button => button.disabled));
  assert.throws(() => bindings[0].binding.input(), { code: "TARGET_NOT_READY" });
});

test("window error presentation is bounded typed text, never a title or backend message", () => {
  const owner = Object.create(WindowControlsApplet.prototype), region = {}, notifications = [];
  owner.element = { querySelector: () => region };
  owner.panel = { applicationContract: { notify: id => notifications.push(id) } };
  owner.setAgentWindowError({ code: "STALE_TARGET", message: "private <b>title</b>" });
  assert.equal(region.textContent, "STALE_TARGET"); assert.equal(owner.agentWindowError, "STALE_TARGET");
  owner.setAgentWindowError({ code: "<b>private</b>" }); assert.equal(region.textContent, "WINDOW_ACTION_FAILED");
  owner.setAgentWindowError(null); assert.equal(region.textContent, ""); assert.equal(owner.agentWindowError, null);
  assert.deepEqual(notifications, Array(3).fill("desktop.panel.state"));
});
