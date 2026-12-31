// An area or window screenshot with several monitors: it is taken from the monitor the tool opened on.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";
import { CaptureCard } from "../src/client/components/CaptureCard.js";
import { buildGrimArgs } from "../../system-ui-server/src/server/helpers/screenshot-capture.js";
import { recordArguments } from "../../system-ui-server/src/server/helpers/screencast-session.js";
import { ScreenshotTool } from "../src/client/components/ScreenshotTool.js";

const mode = (width, height) => [{ mode: "640x480", current: false }, { mode: `${width}x${height}`, current: true }];
const DESKS = [
  { name: "right of the main one", on: "DP-1", insets: { top: 0, bottom: 0, left: 0, right: 0 }, viewport: [1920, 1080], origin: { x: 1366, y: 0 },
    displays: [{ enabled: true, name: "eDP-1", position: "0,0", scale: 1, modes: mode(1366, 768) }, { enabled: true, name: "DP-1", position: "1366,0", scale: 1, modes: mode(1920, 1080) }] },
  { name: "the main one, with a panel, next to another", on: "eDP-1", insets: { top: 48, bottom: 0, left: 0, right: 0 }, viewport: [1366, 720], origin: { x: 0, y: 48 },
    displays: [{ enabled: true, name: "DP-1", position: "-1920,-200", scale: 1, modes: mode(1920, 1080) }, { enabled: true, name: "eDP-1", position: "0,0", scale: 1, modes: mode(1366, 768) }] },
  { name: "left of and above the main one, scaled", on: "DP-2", insets: { top: 0, bottom: 40, left: 0, right: 0 }, viewport: [1920, 1040], origin: { x: -1920, y: -312 },
    displays: [{ enabled: true, name: "eDP-1", position: "0,0", scale: 1.25, modes: mode(1920, 1080) }, { enabled: true, name: "DP-2", position: "-1920,-312", scale: 2, modes: mode(3840, 2160) }] },
  { name: "upright", on: "HDMI-A-1", insets: { top: 0, bottom: 0, left: 56, right: 0 }, viewport: [1024, 1920], origin: { x: 1366 + 56, y: 0 },
    displays: [{ enabled: true, name: "eDP-1", position: "0,0", scale: 1, modes: mode(1366, 768) }, { enabled: true, name: "HDMI-A-1", position: "1366,0", scale: 1, transform: "90", modes: mode(1920, 1080) }, { enabled: false, name: "DP-9", position: "0,0", modes: [] }] }
];

for (const desk of DESKS) {
  test(`an area is taken where it was drawn: ${desk.name}`, async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    // The page can still have the size of the monitor it was opened on first.
    globalThis.screen = { width: 1366, height: 768 };
    globalThis.window = { innerWidth: desk.viewport[0], innerHeight: desk.viewport[1], addEventListener() {}, removeEventListener() {} };
    try {
      const tool = createScreenshotTool({ rpcClient: { call: async () => desk.displays } }, {
        readViewportGeometry: () => ({ insets: desk.insets }), readViewportScale: () => ({ cssPerLogical: 1 }), readOverlayOutput: () => desk.on
      });
      const region = await tool.captureRegion("selection", { region: { x: 100, y: 50, width: 300, height: 200 } });
      assert.deepEqual(region, { x: desk.origin.x + 100, y: desk.origin.y + 50, width: 300, height: 200 });
    } finally { Object.assign(globalThis, previous); }
  });
}

test("the windows offered are those of the monitor the tool is on", () => {
  const state = { targets: [{ current: true, output: "eDP-1", workspaceX: 0, workspaceY: 0 }, { current: true, output: "DP-1", workspaceX: 1, workspaceY: 0 }] };
  const view = (id, output, x) => [id, { id, output, appId: "a", title: "t", x: 0, y: 0, width: 10, height: 10, workspace: { x, y: 0 } }];
  const views = new Map([view(1, "eDP-1", 0), view(2, "DP-1", 0), view(3, "DP-1", 1)]);
  assert.deepEqual(ScreenshotTool.captureableWindows(state, views, "DP-1").map(w => w.id), [3]);
  assert.deepEqual(ScreenshotTool.captureableWindows(state, views).map(w => w.id), [1]);
});

test("the frame around a recorded area is on the area's monitor, and on no other", () => {
  let on = "DP-1";
  const card = Object.assign(Object.create(CaptureCard.prototype), {
    content: { innerHTML: "" }, setRegion() {}, readOverlayOutput: () => on, readViewportScale: () => ({ cssPerLogical: 1 }),
    readViewportGeometry: () => ({ insets: { left: 0, top: 48 } })
  });
  const frame = { region: { x: 1466, y: 98, width: 300, height: 200 }, origin: { x: 1366, y: 48 }, output: "DP-1" };
  card.showFrame(frame);
  assert.match(card.content.innerHTML, /left:97px;inset-block-start:47px;inline-size:306px;block-size:206px/u);
  on = "eDP-1";
  card.showFrame(frame);
  assert.equal(card.content.innerHTML, "");
});

test("a window on a monitor left of or above the main one is captured, without the part on no screen", async () => {
  const taken = [];
  const previous = { window: globalThis.window, screen: globalThis.screen };
  globalThis.window = { innerWidth: 1366, innerHeight: 768, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  try {
    const tool = createScreenshotTool({ rpcClient: { call: async () => DESKS[1].displays } }, { readOverlayOutput: () => "DP-1" });
    tool.triggerCapture = async (options) => { taken.push(options.region); return { success: true, filepath: "/x.png", bytes: 1, pixel: { width: 1, height: 1 } }; };
    await tool.resolveGeometry();
    tool.model.mode = "window";
    tool.selectedWindow = tool.model.selectedWindow = { id: 7, x: -1930.4, y: -150, width: 810.4, height: 600 };
    await tool.applicationContract.execute("screenshot.capture", tool.captureButtonInput(tool.model.getTarget()));
    assert.deepEqual(taken, [{ x: -1920, y: -150, width: 800, height: 600, windowId: 7 }]);
  } finally { Object.assign(globalThis, previous); }
});

test("the size label tells the saved picture's size in whole real pixels", async () => {
  const previous = { window: globalThis.window, screen: globalThis.screen };
  globalThis.window = { innerWidth: 1814, innerHeight: 1020, addEventListener() {}, removeEventListener() {} };
  try {
    const tool = createScreenshotTool({ rpcClient: { call: async () => [{ enabled: true, name: "eDP-1", position: "0,0", scale: 1.25, modes: mode(1920, 1080) }] } }, {
      readViewportGeometry: () => ({ insets: { left: 0, right: 0, top: 0, bottom: 0 } }), readViewportScale: () => ({ cssPerLogical: 1814 / 1536 })
    });
    const label = { textContent: "" };
    tool.box = { style: {}, querySelector: () => label };
    await tool.resolveGeometry();
    Object.assign(tool.selection, { x: 100, y: 100, width: 377.9453845284879, height: 283.45719292387366 });
    tool.updateBoxPosition();
    assert.equal(label.textContent, "400 × 300");
  } finally { Object.assign(globalThis, previous); }
});

test("Screen is the monitor the tool is on, for a picture and for a recording", async () => {
  for (const mediaType of ["screenshot", "screencast"]) {
    let sent;
    const tool = createScreenshotTool({ rpcClient: { call: async (method, payload) => { sent = payload; return { success: true }; } } }, { readOverlayOutput: () => "DP-1" });
    Object.assign(tool, { settings: { thumbnail: false }, clearError() {}, hideForCapture() {}, playShutterSound() {}, flashScreen() {}, showCard() {}, countdown() {}, finishOverlay() { this.readOverlayOutput = () => null; } });
    tool.model.getTarget = () => ({ requestId: "r", generation: 1 });
    tool.model.validateTarget = () => {};
    await tool.triggerCapture({ type: "screen", mediaType });
    assert.equal(sent.output, "DP-1", mediaType);
  }
  assert.deepEqual(buildGrimArgs({ type: "screen", output: "DP-1", filePath: "/tmp/x.png" }), ["-o", "DP-1", "/tmp/x.png"]);
  assert.deepEqual(recordArguments({ output: "DP-1" }).slice(-2), ["--record-video", "screen:DP-1"]);
});
