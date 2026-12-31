// The capture ("Snap") button did nothing on a test VM. Its command input carried
// `region: undefined` in full-screen mode (the contract only takes strict JSON) and fractional
// pixel positions from a dragged area on a scaled display (the schema takes whole pixels), so
// the click was refused before any capture, silently. These drive the real button binding
// through the real command contract.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

function fakeElement(extra = {}) {
  const listeners = {};
  return {
    dataset: {}, style: {}, disabled: false, isConnected: true, checked: false,
    listeners,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    setAttribute() {}, getAttribute() { return null; },
    async fire(type) { for (const fn of listeners[type] || []) fn({ type, preventDefault() {}, stopPropagation() {} }); await new Promise((r) => setTimeout(r, 400)); },
    ...extra
  };
}

function withWindow(fn) {
  return async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    globalThis.window = { innerWidth: 1536, innerHeight: 816, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
    globalThis.screen = { width: 1536, height: 816 };
    try { await fn(); } finally { globalThis.window = previous.window; globalThis.screen = previous.screen; }
  };
}

function setup({ windowRegion = null } = {}) {
  const calls = [];
  const overlay = createScreenshotTool({ rpcClient: { call: async (method, params) => {
    calls.push({ method, params });
    if (method === "SystemRpc.captureScreenshot") return { success: true, filepath: "/home/u/Pictures/Screenshots/a.png", bytes: 10, pixel: { width: 10, height: 10 } };
    if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0" }];
    if (method === "DesktopWindowRpc.openTransientSurface") return { success: true, requestId: "card", generation: 1 };
    return { success: true };
  } } }, {});
  const button = fakeElement();
  const banner = fakeElement({ textContent: "" });
  overlay.root = {
    dataset: {}, style: {}, addEventListener() {}, removeEventListener() {}, isConnected: true,
    querySelector: (sel) => sel === "#btn-capture" ? button : sel === ".screenshot-error" ? banner : null,
    querySelectorAll: () => []
  };
  overlay.menuWrapper = fakeElement(); overlay.box = fakeElement({ querySelector: () => null }); overlay.dimmer = fakeElement(); overlay.winHighlight = fakeElement(); overlay.flash = fakeElement();
  overlay.model.active = true;
  overlay.getWindowRegion = () => windowRegion;
  overlay.setupEventListeners();
  return { overlay, calls, button, banner };
}

const captured = (calls) => calls.filter((c) => c.method === "SystemRpc.captureScreenshot");

test("full screen: the button captures (no region in the input)", withWindow(async () => {
  const { overlay, calls, button } = setup();
  overlay.model.mode = "screen";
  await button.fire("pointerdown");
  assert.equal(captured(calls).length, 1, "a click in full-screen mode reaches the capture");
  assert.equal(captured(calls)[0].params.type, "screen");
}));

test("area on a scaled display: fractional positions become whole pixels and it captures", withWindow(async () => {
  const { overlay, calls, button } = setup();
  overlay.model.mode = "selection";
  Object.assign(overlay.selection, { x: 800.4, y: 390.6, width: 200.5, height: 120.25 });
  await button.fire("pointerdown");
  assert.equal(captured(calls).length, 1, "a dragged area on a scaled display still captures");
  const region = captured(calls)[0].params.region;
  for (const k of ["x", "y", "width", "height"]) assert.ok(Number.isInteger(region[k]), `${k} is whole: ${region[k]}`);
}));

test("window mode with no window picked captures or says why, never silent", withWindow(async () => {
  const { overlay, calls, button, banner } = setup({ windowRegion: null });
  overlay.model.mode = "window";
  await button.fire("pointerdown");
  assert.ok(captured(calls).length === 1 || banner.textContent.length > 0, "either a capture or a visible reason");
}));

test("a refused click is shown to the person, never silent", withWindow(async () => {
  const { overlay, button, banner, calls } = setup();
  overlay.model.mode = "screen";
  overlay.applicationContract.busy = true; // the last capture has not settled
  await button.fire("pointerdown");
  assert.equal(captured(calls).length, 0);
  assert.ok(banner.textContent.length > 0, "the error banner says why");
}));

test("whole-pixel regions keep at least 20x20 and the window id", () => {
  const { overlay } = setup();
  const r = overlay.constructor.wholeRegion({ x: 10.2, y: 5.7, width: 3, height: 1.5, windowId: 7 });
  assert.deepEqual(r, { x: 10, y: 6, width: 20, height: 20, windowId: 7 });
  assert.equal(overlay.constructor.wholeRegion(null), null);
});

// Hiding the tool for a capture outlived the capture: after a video the tool opened invisibly.
test("the tool is visible when it opens after a video, a timed photo or a photo by shortcut", withWindow(async () => {
  for (const capture of [
    (overlay) => overlay.triggerCapture({ type: "screen", mediaType: "screencast" }),
    (overlay) => overlay.triggerCapture({ type: "screen", mediaType: "screenshot", delaySeconds: 1 }),
    (overlay) => overlay.runQuick("capture_screen")
  ]) {
    const { overlay, calls } = setup();
    let duringCapture = null;
    const call = overlay.appClient.rpcClient.call;
    overlay.appClient.rpcClient.call = (method, params) => {
      if (/captureScreenshot|startScreencast/u.test(method)) duringCapture = overlay.root.style.visibility;
      return call(method, params);
    };
    overlay.renderContent = () => {};
    overlay.countdown = async () => {};
    await capture(overlay);
    assert.ok(calls.length > 0);
    assert.equal(duringCapture, "hidden", "nothing of the tool is in the capture");
    overlay.activate();
    assert.equal(overlay.root.style.visibility, "visible");
  }
}));
