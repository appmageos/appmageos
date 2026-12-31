// Window mode said "No active window found" whenever Capture was pressed. The tool read its
// windows from the server's cached workspace state, which is refreshed on workspace events only, so a window
// opened since then was missing; the list loads asynchronously and a capture pressed before it arrived failed at
// once; the default target was the last listed window, not the one in use; minimized windows counted; and there
// was no hover highlight. These drive the real tool through the real command contract.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

function fakeElement(extra = {}) {
  const listeners = {};
  return {
    dataset: {}, style: {}, disabled: false, isConnected: true, checked: false, listeners,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    setAttribute() {}, getAttribute() { return null; },
    async fire(type, init = {}) { for (const fn of listeners[type] || []) fn({ type, preventDefault() {}, stopPropagation() {}, ...init }); await new Promise((r) => setTimeout(r, 400)); },
    ...extra
  };
}

function withWindow(fn) {
  return async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    globalThis.window = { innerWidth: 1920, innerHeight: 1080, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
    globalThis.screen = { width: 1920, height: 1080 };
    try { await fn(); } finally { globalThis.window = previous.window; globalThis.screen = previous.screen; }
  };
}

// Files (bottom), Settings (focused, middle), Calculator (minimized, top).
const WINDOWS = [
  { id: 11, appId: "com.appmage.shell.desktop", title: "Files", x: 100, y: 100, width: 800, height: 600 },
  { id: 22, appId: "com.appmage.shell.desktop", title: "Settings", x: 600, y: 200, width: 700, height: 500 },
  { id: 33, appId: "com.appmage.shell.desktop", title: "Calculator", x: 1300, y: 300, width: 400, height: 500 }
];
const live = (w, extra) => ({ ...w, mapped: true, toplevel: true, output: "Virtual-1", workspace: { x: 1, y: 0 }, minimized: false, activated: false, ...extra });
const VIEWS = [live(WINDOWS[0]), live(WINDOWS[1], { activated: true }), live(WINDOWS[2], { minimized: true }),
  // another workspace and a non-toplevel surface are never targets
  live({ id: 44, appId: "com.appmage.shell.desktop", title: "Mail", x: 0, y: 0, width: 500, height: 500 }, { workspace: { x: 0, y: 0 } }),
  live({ id: 55, appId: "com.appmage.shell.desktop", title: "popup", x: 0, y: 0, width: 50, height: 50 }, { toplevel: false })];
const TARGET = { current: true, output: "Virtual-1", workspaceX: 1, workspaceY: 0 };

function setup({ listDelayMs = 0, stateWindows = WINDOWS } = {}) {
  const calls = [];
  const overlay = createScreenshotTool({ rpcClient: { call: async (method, params) => {
    calls.push({ method, params });
    if (method === "DesktopWindowRpc.getWorkspaceState") {
      await new Promise((r) => setTimeout(r, listDelayMs));
      return { targets: [{ ...TARGET, windows: stateWindows }] };
    }
    if (method === "DesktopWindowRpc.listCompositorViews") return { views: VIEWS };
    if (method === "SystemRpc.captureScreenshot") return { success: true, filepath: "/home/u/Pictures/Screenshots/a.png", bytes: 10, pixel: { width: 10, height: 10 } };
    if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0" }];
    if (method === "DesktopWindowRpc.openTransientSurface") return { success: true, requestId: "card", generation: 1 };
    return { success: true };
  } } }, {});
  const button = fakeElement();
  const banner = fakeElement({ textContent: "" });
  overlay.root = {
    ...fakeElement(),
    querySelector: (sel) => sel === "#btn-capture" ? button : sel === ".screenshot-error" ? banner : null,
    querySelectorAll: () => []
  };
  overlay.menuWrapper = fakeElement(); overlay.box = fakeElement({ querySelector: () => null }); overlay.dimmer = fakeElement(); overlay.winHighlight = fakeElement(); overlay.flash = fakeElement();
  overlay.model.active = true;
  overlay.model.mode = "window";
  overlay.setupEventListeners();
  return { overlay, calls, button, banner };
}

const captured = (calls) => calls.filter((c) => c.method === "SystemRpc.captureScreenshot");

test("Capture pressed before the window list arrives waits for it and captures", withWindow(async () => {
  const { overlay, calls, button, banner } = setup({ listDelayMs: 150 });
  overlay.refreshAuthoritativeWindows(); // what opening the tool starts
  await button.fire("pointerdown");      // pressed at once, while the list is still loading
  assert.equal(banner.textContent, "", "no 'No active window found'");
  assert.equal(captured(calls).length, 1, "it captured");
  assert.equal(captured(calls)[0].params.type, "window");
}));

test("the default target is the window that was focused, not the last listed one", withWindow(async () => {
  const { overlay } = setup();
  await overlay.refreshAuthoritativeWindows();
  assert.equal(overlay.selectedWindow.id, 22);
}));

test("minimized windows are never a target", withWindow(async () => {
  const { overlay } = setup();
  await overlay.refreshAuthoritativeWindows();
  assert.deepEqual(overlay.authoritativeWindows.map((w) => w.id), [11, 22]);
  assert.equal(overlay.windowAtPoint(1400, 400), null, "the minimized Calculator's area is empty");
}));

test("hovering highlights the window under the pointer; clicking it captures that window", withWindow(async () => {
  const { overlay, calls } = setup();
  await overlay.refreshAuthoritativeWindows();
  overlay.onPointerMove({ clientX: 150, clientY: 150, target: {} }); // over Files only
  assert.equal(overlay.hoverWindow?.id, 11, "Files is highlighted");
  assert.equal(overlay.winHighlight.style.left, "100px");
  overlay.onPointerDown({ clientX: 150, clientY: 150, target: {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(overlay.selectedWindow.id, 11);
  assert.equal(captured(calls).length, 1, "the click captured");
  assert.equal(captured(calls)[0].params.region?.windowId ?? captured(calls)[0].params.windowId, 11);
}));

test("a window opened after the cached workspace state was taken is still found (the live view list is the source)", withWindow(async () => {
  const { overlay, calls, button, banner } = setup({ stateWindows: [] }); // the stale cache lists nothing
  await overlay.refreshAuthoritativeWindows();
  assert.deepEqual(overlay.authoritativeWindows.map((w) => w.id), [11, 22], "other workspaces, popups and minimized windows are left out");
  await button.fire("pointerdown");
  assert.equal(banner.textContent, "");
  assert.equal(captured(calls).length, 1);
}));

test("a click on the highlighted window reaches the tool through the hole in the dimmer", withWindow(async () => {
  const { overlay, calls } = setup();
  overlay.updateUI();
  assert.equal(overlay.root.dataset.mode, "window", "the root takes clicks in this mode");
  await overlay.refreshAuthoritativeWindows();
  overlay.setupEventListeners(); // drawn again: still one capture for one click
  await overlay.root.fire("pointerdown", { clientX: 150, clientY: 150, target: overlay.root });
  assert.equal(captured(calls).length, 1);
  assert.equal(captured(calls)[0].params.region.windowId, 11);
  await overlay.root.fire("pointerdown", { clientX: 150, clientY: 150, target: {} });
  assert.equal(captured(calls).length, 1, "a click on something inside the root, like the toolbar, is not a window");
}));

test("opening the tool again starts from the window in use, not from the one chosen before", withWindow(async () => {
  const { overlay } = setup();
  await overlay.refreshAuthoritativeWindows();
  overlay.selectWindowById(11);
  overlay.deactivate();
  overlay.renderContent = () => {};
  overlay.activate();
  await overlay.refreshAuthoritativeWindows();
  assert.equal(overlay.selectedWindow.id, 22);
}));
