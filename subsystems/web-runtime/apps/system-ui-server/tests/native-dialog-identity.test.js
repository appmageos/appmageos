import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Execute the actual injected JS, not a second implementation of request().
const bridge = await readFile(new URL("../../../shell/src/bridge.rs", import.meta.url), "utf8");
const source = bridge.match(/r#"\s*(window\.AppMageDialog = window\.AppMageDialog[\s\S]*?\n\}\)\(\);)\s*"#/u)?.[1];
assert.ok(source, "native dialog injection must be found unambiguously");

function harness({ appId = "org.appmage.TextEditor", configuredId, datasetId, context = true, rejectOpen = false, hostsDialogs = false } = {}) {
  const calls = [], native = [], listeners = new Map(), timers = new Map(), nodes = new Map();
  let nextTimer = 0;
  const document = {
    activeElement: { focus() {} }, body: { inert: false },
    documentElement: { dataset: { appId: datasetId }, append(node) { nodes.set(node.id, node); } },
    getElementById(id) { return nodes.get(id); },
    createElement() { return { style: {}, setAttribute() {}, querySelector() { return { textContent: "" }; }, remove() { nodes.delete(this.id); } }; }
  };
  const rpcClient = {
    socket: { on(name, callback) { listeners.set(name, callback); }, off(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); } },
    async call(method, params) {
      calls.push({ method, params });
      if (rejectOpen) throw new Error("managed host unavailable");
      return { requestId: params.requestId, generation: 17 };
    }
  };
  const window = { appClient: { config: { appId: configuredId }, rpcClient },
    webkit: { messageHandlers: { appmageDialog: { postMessage(json) { native.push(JSON.parse(json)); } } } },
    ...(context ? { __appmageUiController: { runtimeContext() { return { appId, windowInstanceId: "owned-window" }; } } } : {}),
    ...(hostsDialogs ? { __appmageHostsManagedDialogs: true } : {})
  };
  vm.runInNewContext(source, { window, document, location: { search: "?windowInstanceId=owned-window" }, URLSearchParams,
    setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); },
    getComputedStyle() { return { getPropertyValue() { return ""; } }; } });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { window, document, calls, native, listeners, timers, flush };
}

test("ordinary native dialog requests use the registered application identity, not generic client config", async () => {
  const h = harness({ configuredId: "org.appmage.System" });
  const pending = h.window.AppMageDialog.request({ type: "choice", message: "Owned fixture", actions: [{ id: "replace", value: "replace" }] });
  await h.flush();
  const { method, params } = h.calls[0];
  assert.equal(method, "DesktopWindowRpc.openTransientSurface");
  assert.equal(params.source.appId, "org.appmage.TextEditor");
  assert.equal(params.source.windowInstanceId, "owned-window");
  assert.equal(h.native.length, 0);
  const listener = h.listeners.get("transient-surface-result");
  listener({ requestId: "foreign", generation: 17, action: "replace", payload: { value: "wrong" } });
  listener({ requestId: params.requestId, generation: 18, action: "replace", payload: { value: "stale" } });
  assert.equal(h.document.body.inert, true, "foreign/stale results do not release modality");
  listener({ requestId: params.requestId, generation: 17, action: "replace", payload: { value: "replace" } });
  assert.equal(await pending, "replace");
  assert.equal(h.document.body.inert, false);
  assert.equal(h.timers.size, 0);
  assert.equal(h.listeners.size, 0);
});

test("non-app and pre-initialization dialogs retain existing identity fallbacks", async () => {
  for (const [options, expected] of [
    [{ context: false, configuredId: "org.appmage.Settings" }, "org.appmage.Settings"],
    [{ appId: null, datasetId: "org.appmage.Login" }, "org.appmage.Login"],
    [{ context: false }, "org.appmage.System"]
  ]) {
    const h = harness(options);
    const pending = h.window.AppMageDialog.confirm("Owned fallback fixture");
    await h.flush();
    const params = h.calls[0].params;
    assert.equal(params.source.appId, expected);
    h.listeners.get("transient-surface-result")({ requestId: params.requestId, generation: 17, action: "cancel" });
    assert.equal(await pending, null);
    assert.equal(h.document.body.inert, false);
  }
});

test("password and sensitive requests never enter the managed RPC/UiController surface", async () => {
  for (const options of [{ type: "prompt-password" }, { type: "prompt", password: true }, { type: "prompt", sensitive: true }]) {
    const h = harness();
    const pending = h.window.AppMageDialog.request({ message: "Owned synthetic secret prompt", ...options });
    await h.flush();
    assert.equal(h.calls.length, 0);
    assert.equal(h.native.length, 1);
    h.window.__appmageDialogResolve(h.native[0].id, { cancelled: true });
    assert.equal(await pending, null);
    assert.equal(h.document.body.inert, false);
  }
});

test("managed host failure still falls back to native without duplicating listeners", async () => {
  const h = harness({ rejectOpen: true });
  const pending = h.window.AppMageDialog.confirm("Owned fallback fixture");
  await h.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.native.length, 1);
  assert.equal(h.listeners.size, 0);
  h.window.__appmageDialogResolve(h.native[0].id, { cancelled: true });
  assert.equal(await pending, null);
  assert.equal(h.document.body.inert, false);
});

// Test laptop, 2026-12-09 and 2026-12-15: Escape on "Restart?" restarted the machine. A
// close without a pressed button reaches the page as { requestId, generation, reason } with no
// `action`; it must be a cancel, never a confirmation.
test("a dialog closed without a pressed button (Escape, dismissal, timeout, host gone) is a cancel", async () => {
  for (const reason of ["dismissed", "escape", "timeout", "replaced", "host-unavailable", "source-destroyed", "suspended-by-modal"]) {
    const h = harness();
    const pending = h.window.AppMageDialog.confirm("Are you sure you want to restart the system?", { title: "Restart" });
    await h.flush();
    const params = h.calls[0].params;
    h.listeners.get("transient-surface-result")({ requestId: params.requestId, generation: 17, reason });
    assert.equal(await pending, null, `close reason ${reason} must not confirm`);
    assert.equal(h.document.body.inert, false);
  }
});

test("a pressed confirm button still confirms, and Cancel cancels", async () => {
  const yes = harness();
  const confirmed = yes.window.AppMageDialog.confirm("Restart?");
  await yes.flush();
  yes.listeners.get("transient-surface-result")({ requestId: yes.calls[0].params.requestId, generation: 17, reason: "action", action: "confirm", payload: { value: true } });
  assert.equal(await confirmed, true);
  const no = harness();
  const cancelled = no.window.AppMageDialog.confirm("Restart?");
  await no.flush();
  no.listeners.get("transient-surface-result")({ requestId: no.calls[0].params.requestId, generation: 17, reason: "action", action: "cancel", payload: { cancelled: true } });
  assert.equal(await cancelled, null);
});

// Quick Settings' power menu lives in the shell overlay page that also renders the
// managed dialog. Blocking that page made the dialog's own buttons inert (no hover, no click).
test("the page that hosts managed dialogs does not make itself inert while asking one", async () => {
  const h = harness({ hostsDialogs: true });
  const pending = h.window.AppMageDialog.confirm("Are you sure you want to power off the system?");
  await h.flush();
  assert.equal(h.calls[0].method, "DesktopWindowRpc.openTransientSurface");
  assert.equal(h.document.body.inert, false, "the dialog host's body must stay interactive");
  assert.equal(h.document.getElementById("appmage-modal-source-blocker"), undefined, "no full-screen source blocker over the host's own dialog");
  h.listeners.get("transient-surface-result")({ requestId: h.calls[0].params.requestId, generation: 17, reason: "action", action: "cancel" });
  assert.equal(await pending, null);
  assert.equal(h.document.body.inert, false);
});

test("the dialog host still blocks itself when the managed host fails and the native dialog is used", async () => {
  const h = harness({ hostsDialogs: true, rejectOpen: true });
  const pending = h.window.AppMageDialog.confirm("Owned fallback fixture");
  await h.flush();
  assert.equal(h.native.length, 1);
  assert.equal(h.document.body.inert, true, "a separate native dialog surface needs the source blocked");
  h.window.__appmageDialogResolve(h.native[0].id, { cancelled: true });
  assert.equal(await pending, null);
  assert.equal(h.document.body.inert, false);
});

test("the shell overlay that renders managed dialogs declares itself as their host", async () => {
  const overlay = await readFile(new URL("../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /window\.__appmageHostsManagedDialogs === true/u);
  assert.match(overlay, /window\.__appmageHostsManagedDialogs = true;/u);
});
