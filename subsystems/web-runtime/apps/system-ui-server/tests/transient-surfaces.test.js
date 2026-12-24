import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { TransientSurfaceClient } from "../src/client/components/transient/TransientSurfaceClient.js";

const appRoot = path.resolve(import.meta.dirname, "..");
const read = rel => fs.readFileSync(path.join(appRoot, rel), "utf8");
const sourceTree = dir => fs.readdirSync(path.join(appRoot, dir), { withFileTypes: true }).flatMap(entry => {
  const relative = path.join(dir, entry.name);
  return entry.isDirectory() ? sourceTree(relative) : entry.name.endsWith(".js") ? [read(relative)] : [];
}).join("\n");

function serviceFixture() {
  const emitted = [];
  const target = { emit: (name, payload) => emitted.push({ name, payload }) };
  const service = Object.create(DesktopWindowService.prototype);
  service.transientGeneration = 0;
  service.activeTransientByLane = new Map();
  service.transientTarget = () => target;
  service.listCompositorWindows = async () => [{
    appId: "org.appmage.Browser", windowInstanceId: "browser-1", active: true,
    x: 200, y: 100, width: 1200, height: 800
  }];
  service.appServer = {
    io: { emit: (name, payload) => emitted.push({ name, payload }) },
    getService: async () => ({ refresh: async () => ({ targets: [] }) })
  };
  return { service, emitted };
}

test("idle-only popup opening never replaces a newer popup admitted during anchor lookup", async () => {
  const { service, emitted } = serviceFixture();
  const newer = { requestId: "user-popup", generation: 20, component: "quick" };
  service.resolveTransientAnchor = async () => { service.activeTransientByLane.set("interactive", newer); return { x: 0, y: 0 }; };
  await assert.rejects(service.openTransientSurface({ component: "context_menu", requestId: "owned", requireIdle: true }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(service.activeTransientByLane.get("interactive"), newer);
  assert.equal(emitted.length, 0);
});

test("popup preparation deadline is checked again after asynchronous lookup", async () => {
  const { service, emitted } = serviceFixture();
  service.resolveTransientAnchor = async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { x: 0, y: 0 }; };
  await assert.rejects(service.openTransientSurface({ component: "context_menu", requestId: "owned", requireIdle: true, notAfter: Date.now() + 5 }), { code: "COMMAND_TIMEOUT" });
  assert.equal(service.activeTransientByLane.size, 0); assert.equal(emitted.length, 0);
});

test("exact transient publication rejects host replacement and preserves normal legacy opens", async () => {
  const { service, emitted } = serviceFixture();
  const original = { id: "old", emit() {} };
  const replacement = { id: "new", emit() { throw new Error("must not deliver to replacement"); } };
  service.appServer.getService = async () => ({ resolveTarget: () => ({ socket: original }) });
  service.transientTarget = () => replacement;
  await assert.rejects(service.openTransientSurface({ component: "context_menu", requestId: "owned", requireIdle: true,
    expectedController: { surface: "shell:system_overlay", controllerInstanceId: "old-controller", generation: 1 } }), { code: "STALE_TARGET" });
  assert.equal(service.activeTransientByLane.size, 0); assert.equal(emitted.length, 0);
  service.transientTarget = () => original;
  const opened = await service.openTransientSurface({ component: "quick", requestId: "human" });
  assert.equal(opened.success, true);
});

test("transient surfaces translate window-local anchors through compositor geometry", async () => {
  const { service, emitted } = serviceFixture();
  const opened = await service.openTransientSurface({
    component: "app_shell_menu", lane: "interactive",
    source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window" },
    anchor: { x: 12, y: 8, width: 32, height: 32 }, props: { items: [] }
  });
  assert.equal(opened.generation, 1);
  const command = emitted.find(event => event.name === "transient-surface-open").payload;
  assert.deepEqual(command.resolvedAnchor, { x: 212, y: 108, width: 32, height: 32 });
});

test("cold requests discover and await the one typed transient host", async () => {
  const service = Object.create(DesktopWindowService.prototype);
  let target = null;
  const expected = { emit() {} };
  service.transientTarget = () => target;
  service.appServer = { io: { emit: name => { if (name === "transient-surface-host-discovery") target = expected; } } };
  assert.equal(await service.awaitTransientTarget(100), expected);
});

test("transient host tracking is scoped to one service generation", () => {
  const source = read("src/server/services/DesktopWindowService.js");
  assert.match(source, /trackedTransientSockets\s*=\s*new WeakSet\(\)/);
  assert.doesNotMatch(source, /socket\.data\?\.appmageOverlayTracking/);
});

test("modal transient clients block and restore only their source window", () => {
  const source = read("src/client/components/transient/TransientSurfaceClient.js");
  assert.match(source, /options\?\.lane === "modal"/);
  assert.match(source, /__appmageAcquireModalBlocker/);
  assert.match(source, /if \(handle\._blocksSource\) window\.__appmageReleaseModalBlocker/);
});

test("typed RPC host registration binds delivery and clears it on disconnect", () => {
  const handlers = new Map();
  const socket = { id: "overlay-1", on: (name, fn) => handlers.set(name, fn) };
  const service = Object.create(DesktopWindowService.prototype);
  service.transientHostSocketId = null;
  service.trackedTransientSockets = new WeakSet();
  service.log = { info() {} };
  service.appServer = { io: { sockets: { sockets: new Map([[socket.id, socket]]) } } };
  assert.deepEqual(service.registerTransientSurfaceHost(socket, { role: "system_overlay" }), {
    success: true, role: "system_overlay", socketId: socket.id
  });
  assert.equal(service.transientTarget(), socket);
  handlers.get("disconnect")();
  assert.equal(service.transientTarget(), null);
});

test("transient anchors use authoritative geometry adjusted to the overlay viewport", async () => {
  const { service, emitted } = serviceFixture();
  service.transientViewportInsets = { top: 48, bottom: 0, left: 0, right: 0 };
  service.appServer.getService = async () => ({
    refresh: async () => ({ targets: [{ output: "Virtual-1", windows: [{
      appId: "com.appmage.shell.desktop",
      title: "Browser | browser-1 - AppMageOS - org.appmage.Browser",
      x: 240, y: 90, width: 1200, height: 800
    }] }] })
  });
  await service.openTransientSurface({
    component: "app_shell_menu", lane: "interactive",
    source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window" },
    anchor: { x: 8, y: 4, width: 32, height: 32 }, props: { items: [] }
  });
  const command = emitted.find(event => event.name === "transient-surface-open").payload;
  assert.deepEqual(command.resolvedAnchor, { x: 248, y: 46, width: 32, height: 32 });
});

test("transient anchors fall back to raw Wayfire geometry without a normalized owner", async () => {
  const { service, emitted } = serviceFixture();
  service.listCompositorWindows = async () => [];
  service.appServer.getService = async () => ({
    refresh: async () => ({ targets: [{ output: "Virtual-1", windows: [{
      appId: "com.appmage.shell.desktop",
      title: "Browser | browser-1 - AppMageOS - org.appmage.Browser",
      x: 240, y: 90, width: 1200, height: 800
    }] }] })
  });
  await service.openTransientSurface({
    component: "app_shell_menu", lane: "interactive",
    source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window" },
    anchor: { x: 8, y: 4, width: 32, height: 32 }, props: { items: [] }
  });
  const command = emitted.find(event => event.name === "transient-surface-open").payload;
  assert.deepEqual(command.resolvedAnchor, { x: 248, y: 94, width: 32, height: 32 });
});

test("opening in one lane atomically replaces the previous generation", async () => {
  const { service, emitted } = serviceFixture();
  const first = await service.openTransientSurface({ component: "launcher", lane: "interactive", source: {}, anchor: {} });
  const second = await service.openTransientSurface({ component: "quick", lane: "interactive", source: {}, anchor: {} });
  assert.equal(second.generation, first.generation + 1);
  assert.ok(emitted.some(event => event.name === "transient-surface-close" && event.payload.requestId === first.requestId && event.payload.reason === "replaced"));
  assert.equal(service.activeTransientByLane.get("interactive").requestId, second.requestId);
});

test("typed transient requests toggle the same shared surface closed", async () => {
  const { service, emitted } = serviceFixture();
  const request = { component: "quick", lane: "interactive", source: {}, anchor: {}, behavior: { toggle: true } };
  const opened = await service.openTransientSurface(request);
  const toggled = await service.openTransientSurface(request);
  assert.equal(opened.success, true);
  assert.deepEqual(toggled, { success: true, component: "quick", lane: "interactive", visible: false, toggled: true });
  assert.equal(service.activeTransientByLane.has("interactive"), false);
  assert.ok(emitted.some(event => event.name === "transient-surface-close" && event.payload.reason === "toggled"));
});

test("typed transient requests replace a different shared surface", async () => {
  const { service, emitted } = serviceFixture();
  const launcher = await service.openTransientSurface({ component: "launcher", lane: "interactive", source: {}, anchor: {}, behavior: { toggle: true } });
  const quick = await service.openTransientSurface({ component: "quick", lane: "interactive", source: {}, anchor: {}, behavior: { toggle: true } });
  assert.notEqual(launcher.requestId, quick.requestId);
  assert.equal(service.activeTransientByLane.get("interactive").component, "quick");
  assert.ok(emitted.some(event => event.name === "transient-surface-close" && event.payload.requestId === launcher.requestId && event.payload.reason === "replaced"));
});

test("stale updates, actions, and closes cannot affect a newer surface", async () => {
  const { service } = serviceFixture();
  const first = await service.openTransientSurface({ component: "launcher", lane: "interactive", source: {}, anchor: {} });
  await service.openTransientSurface({ component: "quick", lane: "interactive", source: {}, anchor: {} });
  assert.deepEqual(await service.updateTransientSurface({ ...first, patch: { props: { unsafe: true } } }), { success: false, stale: true });
  assert.deepEqual(await service.triggerTransientAction({ ...first, action: "unsafe" }), { success: false, stale: true });
  assert.deepEqual(await service.closeTransientSurface({ ...first }), { success: false, stale: true });
});

test("browser-panel interactions are correlated without closing the surface", async () => {
  const { service, emitted } = serviceFixture();
  const opened = await service.openTransientSurface({ component: "browser_panel", lane: "interactive", source: {}, anchor: {} });
  assert.deepEqual(await service.interactTransientSurface({ ...opened, action: "find", payload: { query: "mage" } }), { success: true });
  assert.equal(service.activeTransientByLane.get("interactive").requestId, opened.requestId);
  assert.ok(emitted.some(event => event.name === "transient-surface-interaction" && event.payload.action === "find"));
});

test("modal surfaces suspend stale interactive UI but keep system launchers available", async () => {
  const { service, emitted } = serviceFixture();
  const menu = await service.openTransientSurface({ component: "launcher", lane: "interactive", source: {}, anchor: {} });
  await service.openTransientSurface({ component: "keyring_prompt", lane: "modal", source: {}, anchor: {} });
  assert.ok(emitted.some(event => event.name === "transient-surface-result" && event.payload.requestId === menu.requestId && event.payload.reason === "suspended-by-modal"));
  const quick = await service.openTransientSurface({ component: "quick", lane: "interactive", source: {}, anchor: {} });
  assert.equal(quick.success, true);
});

test("repeated warm opens retain a bounded lane registry", async () => {
  const { service } = serviceFixture();
  for (let index = 0; index < 250; index += 1) {
    await service.openTransientSurface({ component: index % 2 ? "quick" : "launcher", lane: "interactive", source: {}, anchor: {} });
  }
  assert.equal(service.activeTransientByLane.size, 1);
  assert.equal(service.transientGeneration, 250);
});

test("source destruction and deadlines close requests deterministically", async () => {
  const { service, emitted } = serviceFixture();
  const sourceBound = await service.openTransientSurface({
    component: "app_shell_menu", lane: "interactive",
    source: { windowInstanceId: "browser-1", coordinateSpace: "window" }, anchor: {}
  });
  await service.reconcileTransientSources([]);
  assert.ok(emitted.some(event => event.name === "transient-surface-result" && event.payload.requestId === sourceBound.requestId && event.payload.reason === "source-destroyed"));

  const expiring = await service.openTransientSurface({ component: "launcher", lane: "interactive", source: {}, anchor: {}, deadlineMs: 1000 });
  service.activeTransientByLane.get("interactive").expiresAt = Date.now() - 1;
  await service.reconcileTransientSources([]);
  assert.ok(emitted.some(event => event.name === "transient-surface-result" && event.payload.requestId === expiring.requestId && event.payload.reason === "timeout"));
});

test("ordinary user-owned menus do not acquire an implicit timeout", async () => {
  const { service } = serviceFixture();
  await service.openTransientSurface({ component: "quick", lane: "interactive", source: {}, anchor: {} });
  assert.equal(service.activeTransientByLane.get("interactive").expiresAt, null);
  await service.reconcileTransientSources([]);
  assert.equal(service.activeTransientByLane.get("interactive").component, "quick");
});

test("client handles correlate results and ignore stale generations", async () => {
  const listeners = new Map();
  const socket = {
    on: (name, callback) => listeners.set(name, callback),
    off: name => listeners.delete(name)
  };
  const owner = {
    appClient: { rpcClient: { socket } },
    rpc: async () => ({ success: true, requestId: "request-1", generation: 7, lane: "interactive" })
  };
  const client = new TransientSurfaceClient(owner);
  const handle = await client.open({ component: "launcher" });
  let interaction = null;
  handle.onInteraction(event => { interaction = event; });
  listeners.get("transient-surface-interaction")({ requestId: "request-1", generation: 7, action: "next" });
  assert.equal(interaction.action, "next");
  listeners.get("transient-surface-result")({ requestId: "request-1", generation: 6, reason: "stale" });
  assert.equal(client.handles.size, 1);
  listeners.get("transient-surface-result")({ requestId: "request-1", generation: 7, reason: "escape" });
  assert.equal((await handle.closed).reason, "escape");
  assert.equal(client.handles.size, 0);
});

test("the shared host remains one cached WebView and browser menus contain no native GTK UI", () => {
  const desktop = read("../desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  const overlay = read("../desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  const browserNative = read("../../shell/src/browser.rs");
  assert.equal((desktop.match(/id:\s*"system_overlay"/g) || []).length, 1);
  assert.match(overlay, /isHostedAppComponent\(spec\.type, "shell:system_overlay"\)/);
  assert.match(overlay, /createOverlayComponent/);
  assert.match(overlay, /browser_panel:\s*\{ type: "OsBrowserTransientPanel"/);
  assert.match(overlay, /transient-surface-open/);
  assert.match(overlay, /DesktopWindowRpc\.registerTransientSurfaceHost/);
  assert.match(read("../desktop-shell/src/client/components/overlays/OsContextMenu.js"), /max-height:\s*min\(70vh, 620px\)/);
  assert.match(read("../desktop-shell/src/client/components/overlays/OsContextMenu.js"), /data-menu-type="app-shell-menu"/);
  assert.match(read("../desktop-shell/src/client/components/overlays/OsContextMenu.js"), /white-space:\s*nowrap/);
  assert.doesNotMatch(browserNative, /Popover|append_native_menu_item|show_native_menu/);
  assert.match(browserNative, /connect_context_menu/);
  assert.match(browserNative, /"browser:context-menu"/);
});

test("trusted app WebViews share the no-selection and no-native-menu policy", () => {
  const bridge = read("../../shell/src/bridge.rs");
  assert.match(bridge, /pub fn configure_app_webview/);
  assert.match(bridge, /user-select: none !important/);
  assert.match(bridge, /\[contenteditable="true"\]/);
  assert.match(bridge, /connect_context_menu\(\|_, _, _\| true\)/);
  for (const file of ["desktop.rs", "login.rs", "lock.rs", "overlay.rs", "supervisor.rs"]) {
    assert.match(read(`../../shell/src/${file}`), /configure_app_webview/, file);
  }
});

test("application shell routes its menu through the shared transient API", () => {
  const shell = read("src/client/components/app-shell/OsAppShellBase.js");
  assert.match(shell, /new TransientSurfaceClient\(this\)/);
  assert.match(shell, /component:\s*"app_shell_menu"/);
  assert.match(shell, /coordinateSpace:\s*"window"/);
});

test("no legacy overlay invocation or delivery API remains", () => {
  const source = [
    sourceTree("src"),
    read("../user-session-server/src/session/main.js"),
    read("../../../../scripts/automate-app-screenshots.py"),
    read("../../../../scripts/capture-region-screenshots.py"),
    read("../../../../scripts/capture-dynamic-region-screenshots.py")
  ].join("\n");
  for (const legacy of [
    "DesktopWindowRpc.openOverlay", "toggle-overlay-window", "request-overlay-registration",
    "register-overlay-socket", "desktop-show-context-menu", "keyring-prompt-open"
  ]) assert.doesNotMatch(source, new RegExp(legacy.replaceAll(".", "\\.")), legacy);
  assert.doesNotMatch(source, /register-transient-surface-host/);
  assert.doesNotMatch(read("src/server/services/DesktopWindowService.js"), /\bopenOverlay\s*\(/);
  assert.doesNotMatch(read("src/server/rpc/DesktopWindowRpc.js"), /async\s+openOverlay\s*\(/);
});

// Live 2026-12-06: a desktop dialog (logout/restart) with no app window open or focused
// failed with TRANSIENT_SOURCE_WINDOW_NOT_FOUND and fell back to a native, unautomatable dialog.
test("a centered dialog opens with no window to anchor to; an anchored popup still needs one", async () => {
  const { service, emitted } = serviceFixture();
  service.listCompositorWindows = async () => [];
  const opened = await service.openTransientSurface({ component: "dialog", lane: "modal", requestId: "d1", placement: "center",
    source: { appId: "org.appmage.System", coordinateSpace: "window" }, anchor: { x: 0, y: 0, width: 0, height: 0 } });
  assert.equal(opened.success, true);
  assert.ok(emitted.some((e) => e.name === "transient-surface-open" && e.payload.requestId === "d1"));
  await assert.rejects(service.openTransientSurface({ component: "context_menu", requestId: "m1",
    source: { appId: "org.appmage.System", coordinateSpace: "window" }, anchor: { x: 1, y: 1 } }), /TRANSIENT_SOURCE_WINDOW_NOT_FOUND/);
});

// Live 2026-12-06: a modal dialog's deadline was only checked when the window list
// changed, so with no window activity a timed-out dialog stayed active and later dialogs queued
// behind it without ever showing.
test("a modal dialog closes at its deadline and the next queued one is shown", async () => {
  const { service, emitted } = serviceFixture();
  service.transientModalQueue = [];
  service.resolveTransientAnchor = async () => ({ x: 0, y: 0 });
  await service.openTransientSurface({ component: "dialog", lane: "modal", requestId: "first", placement: "center", deadlineMs: 1000 });
  const queued = await service.openTransientSurface({ component: "dialog", lane: "modal", requestId: "second", placement: "center", deadlineMs: 30000 });
  assert.equal(queued.queued, true);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(emitted.some((e) => e.name === "transient-surface-result" && e.payload.requestId === "first" && e.payload.reason === "timeout"));
  assert.equal(service.activeTransientByLane.get("modal")?.requestId, "second");
  assert.ok(emitted.some((e) => e.name === "transient-surface-open" && e.payload.requestId === "second"));
  await service.closeTransientSurface({ requestId: "second", generation: service.activeTransientByLane.get("modal").generation });
});

test("a dialog with no host to show it is not kept as open, so the next one is shown", async () => {
  const { service, emitted } = serviceFixture();
  service.transientModalQueue = [];
  service.resolveTransientAnchor = async () => ({ x: 0, y: 0 });
  const host = service.transientTarget();
  service.transientTarget = () => null;
  service.awaitTransientTarget = async () => null;
  await assert.rejects(service.openTransientSurface({ component: "dialog", lane: "modal", requestId: "unseen", placement: "center", deadlineMs: 60000 }), /TRANSIENT_HOST_UNAVAILABLE/);
  assert.equal(service.activeTransientByLane.size, 0);
  service.transientTarget = () => host;
  const next = await service.openTransientSurface({ component: "dialog", lane: "modal", requestId: "seen", placement: "center", deadlineMs: 60000 });
  assert.equal(next.queued, undefined);
  assert.ok(emitted.some((e) => e.name === "transient-surface-open" && e.payload.requestId === "seen"));
  await service.closeTransientSurface({ requestId: "seen", generation: next.generation });
});

test("login bubbles retain on-demand keyboard through the service and overlay", async () => {
  const { service, emitted } = serviceFixture();
  const behavior = { keyboard: "on-demand", dismissOnOutsideClick: true };
  await service.openTransientSurface({
    component: "browser_panel", lane: "interactive", props: { kind: "login-decision" }, behavior,
    source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window" },
    anchor: { x: 12, y: 8, width: 32, height: 32 }
  });
  assert.deepEqual(emitted.find(e => e.name === "transient-surface-open").payload.behavior, behavior);
  assert.match(read("src/server/rpc/DesktopWindowRpc.js"), /keyboard: z.enum\(\[[^\]]*"on-demand"/u);
  assert.match(read("../desktop-shell/src/client/components/overlays/OsSystemOverlay.js"), /keyboardMode: request\?\.behavior\?\.keyboard/u);
});

test("a surface that ended while its page was reconnecting is closed for the page too", async () => {
  const answers = { "DesktopWindowRpc.openTransientSurface": { success: true, requestId: "r1", generation: 4 }, "DesktopWindowRpc.updateTransientSurface": { success: false, stale: true } };
  const client = new TransientSurfaceClient({ rpc: async method => answers[method] });
  const handle = await client.open({ component: "browser_panel" });
  assert.deepEqual(await handle.update({ props: {} }), { success: false, stale: true });
  assert.equal((await handle.closed).reason, "stale");
  assert.equal(client.handles.size, 0);
});

test("closing a surface ends it for the page even when its result never arrives", async () => {
  const client = new TransientSurfaceClient({ rpc: async method => method.endsWith("openTransientSurface") ? { success: true, requestId: "r2", generation: 5 } : { success: true } });
  const handle = await client.open({ component: "browser_panel" });
  await handle.update({ props: {} });
  assert.equal(client.handles.size, 1, "an update ends nothing");
  await handle.close("toggle");
  assert.deepEqual(await handle.closed, { requestId: "r2", generation: 5, reason: "toggle" });
});
