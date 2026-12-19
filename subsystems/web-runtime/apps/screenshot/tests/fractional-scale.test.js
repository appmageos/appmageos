// Reported 2026-12-17 ("screenshot buttons are not working"), a fresh install in a VM at 125%: the overlay is laid
// out in WebKitGTK CSS pixels, 1814 x 963 across a 1536 x 864 logical output under a 48 px top panel (1.18 CSS px
// per logical px, measured live). The tool compared CSS sizes with logical ones, so Area capture was refused
// ("the registered panel insets do not match the overlay size"), and Window mode drew its highlight and picked the
// clicked window in the wrong place. The recording frame had the same mix-up.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";
import { CaptureCard } from "../src/client/components/CaptureCard.js";

const LOGICAL = { width: 1536, height: 864, panel: 48 };
const K = 1814 / 1536;
const DISPLAYS = [{ enabled: true, position: "0,0", scale: 1.25 }];

function at125(fn) {
  return async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    globalThis.window = { innerWidth: 1814, innerHeight: Math.round((LOGICAL.height - LOGICAL.panel) * K), dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
    globalThis.screen = { width: LOGICAL.width, height: LOGICAL.height };
    try { await fn(); } finally {
      globalThis.window = previous.window;
      if (previous.screen === undefined) delete globalThis.screen; else globalThis.screen = previous.screen;
    }
  };
}

function tool125() {
  const appClient = { rpcClient: { call: async (method) => (method === "OSConfigurationRpc.getDisplays" ? DISPLAYS : {}) } };
  return createScreenshotTool(appClient, { readViewportGeometry: () => ({ insets: { top: LOGICAL.panel, left: 0, right: 0, bottom: 0 } }) });
}

test("at 125% the Area capture is allowed and its box becomes the same logical rectangle", at125(async () => {
  const tool = tool125();
  const geometry = await tool.resolveGeometry();
  assert.equal(geometry.supported, true, geometry.reason);
  // a box drawn at logical (500, 240) 400 x 300 below the panel is (590.5, 283.4) 472.4 x 354.3 in CSS pixels
  const css = { x: 500 * K, y: 240 * K, width: 400 * K, height: 300 * K };
  const region = await tool.captureRegion("selection", { region: css });
  assert.deepEqual({ x: region.x, y: region.y, width: region.width, height: region.height }, { x: 500, y: 240 + LOGICAL.panel, width: 400, height: 300 });
  tool.destroy();
}));

test("at 125% Window mode highlights and picks the window that is under the pointer", at125(async () => {
  const tool = tool125();
  await tool.resolveGeometry();
  const win = { id: 7, appId: "files", title: "Files", x: 100, y: 148, width: 400, height: 300 };
  tool.authoritativeWindows = [win];
  tool.model.mode = "window";
  tool.winHighlight = { style: {} };
  tool.dimmer = { style: {} };
  tool.positionWindowHighlight(win);
  assert.equal(Math.round(parseFloat(tool.winHighlight.style.left)), Math.round(100 * K));
  assert.equal(Math.round(parseFloat(tool.winHighlight.style.top)), Math.round(100 * K));
  assert.equal(Math.round(parseFloat(tool.winHighlight.style.width)), Math.round(400 * K));
  // the pointer near the window's right edge (logical x 480) is at CSS x 567; in CSS-as-logical it missed
  assert.equal(tool.windowAtPoint(480 * K, 200 * K)?.id, 7);
  assert.equal(tool.windowAtPoint(520 * K, 200 * K), null);
  tool.destroy();
}));

test("a host-measured CSS pixel size wins over the tool's own measurement", at125(async () => {
  const tool = createScreenshotTool({}, { readViewportScale: () => ({ cssPerLogical: 1.5 }) });
  assert.equal(tool.cssPerLogical(), 1.5);
  tool.destroy();
}));

test("at 125% the recording frame sits around the recorded logical area", at125(async () => {
  const card = new CaptureCard({ readViewportGeometry: () => ({ insets: { top: LOGICAL.panel, left: 0, right: 0, bottom: 0 } }) });
  const k = card.cssPerLogical();
  assert.ok(Math.abs(k - K) < 1e-9);
  const r = CaptureCard.frameRect({ x: 100, y: 148, width: 400, height: 300 }, card.origin(), k);
  assert.deepEqual([r.x, r.y, r.width, r.height].map(Math.round), [Math.round(100 * K) - 3, Math.round(100 * K) - 3, Math.round(400 * K) + 6, Math.round(300 * K) + 6]);
}));

// Every scale a person can pick. `k` is the overlay's CSS pixels per logical pixel: WebKitGTK
// usually gives the output scale, but at 125% a test VM measured 1.181, so both are covered.
const SCALES = [
  { scale: 1.0, k: 1.0, logical: [1920, 1080] },
  { scale: 1.25, k: 1.25, logical: [1536, 864] },
  { scale: 1.25, k: 1814 / 1536, logical: [1536, 864] },
  { scale: 1.5, k: 1.5, logical: [1280, 720] },
  { scale: 1.75, k: 1.75, logical: [1463, 823] },
  { scale: 2.0, k: 2.0, logical: [1280, 720] }
];

for (const { scale, k, logical: [W, H] } of SCALES) {
  test(`at ${scale * 100}% (k ${k.toFixed(3)}) Area, Window and the recording frame use logical pixels`, async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    globalThis.window = { innerWidth: Math.round(W * k), innerHeight: Math.round((H - 48) * k), dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
    globalThis.screen = { width: W, height: H };
    try {
      const insets = { top: 48, left: 0, right: 0, bottom: 0 };
      const appClient = { rpcClient: { call: async (method) => (method === "OSConfigurationRpc.getDisplays" ? [{ enabled: true, position: "0,0", scale }] : {}) } };
      const tool = createScreenshotTool(appClient, { readViewportGeometry: () => ({ insets }) });
      const geometry = await tool.resolveGeometry();
      assert.equal(geometry.supported, true, geometry.reason);
      assert.ok(Math.abs(tool.cssPerLogical() - k) < 0.002, `k ${tool.cssPerLogical()} vs ${k}`);
      // Area: a box at logical (200, 100) 320 x 200 below the panel, drawn in CSS pixels
      const region = await tool.captureRegion("selection", { region: { x: 200 * k, y: 100 * k, width: 320 * k, height: 200 * k } });
      for (const [got, want] of [[region.x, 200], [region.y, 148], [region.width, 320], [region.height, 200]]) assert.ok(Math.abs(got - want) <= 1, `${got} vs ${want}`);
      // Window: highlight over the window, the pointer on it picks it, just past it does not
      const win = { id: 3, x: 300, y: 248, width: 500, height: 300 };
      tool.authoritativeWindows = [win];
      tool.model.mode = "window";
      tool.winHighlight = { style: {} };
      tool.dimmer = { style: {} };
      tool.positionWindowHighlight(win);
      // within a CSS pixel (the viewport width is whole pixels, so the measured k rounds)
      assert.ok(Math.abs(parseFloat(tool.winHighlight.style.left) - 300 * k) < 1);
      assert.ok(Math.abs(parseFloat(tool.winHighlight.style.width) - 500 * k) < 1);
      assert.equal(tool.windowAtPoint(790 * k, 300 * k)?.id, 3);
      assert.equal(tool.windowAtPoint(810 * k, 300 * k), null);
      tool.destroy();
      // the recording frame around a logical area
      const card = new CaptureCard({ readViewportGeometry: () => ({ insets }) });
      const r = CaptureCard.frameRect({ x: 300, y: 248, width: 500, height: 300 }, card.origin(), card.cssPerLogical());
      assert.ok(Math.abs(r.x - (300 * k - 3)) < 1 && Math.abs(r.y - (200 * k - 3)) < 1 && Math.abs(r.width - (500 * k + 6)) < 1, JSON.stringify(r));
    } finally {
      globalThis.window = previous.window;
      if (previous.screen === undefined) delete globalThis.screen; else globalThis.screen = previous.screen;
    }
  });
}

// Two monitors (1.0 at 0,0 and 1.5 to its right): the overlay is one layer surface on one output and the shell does
// not report which, so an Area cannot be mapped honestly. It is refused with a message, never captured elsewhere.
test("with two monitors an Area capture is refused, not taken from the wrong place", at125(async () => {
  const appClient = { rpcClient: { call: async (method) => (method === "OSConfigurationRpc.getDisplays"
    ? [{ enabled: true, position: "0,0", scale: 1 }, { enabled: true, position: "1920,0", scale: 1.5 }] : {}) } };
  const tool = createScreenshotTool(appClient, { readViewportGeometry: () => ({ insets: { top: 48, left: 0, right: 0, bottom: 0 } }) });
  await assert.rejects(tool.captureRegion("selection", { region: { x: 10, y: 10, width: 100, height: 100 } }), { code: "GEOMETRY_UNAVAILABLE" });
  tool.destroy();
}));

// The saved PNG is at the outputs' native pixels: grim is never given -s, so it renders at the largest scale of the
// outputs it covers (live, 2026-12-17 at 125%: a 399 x 299 logical area saved as 498 x 373 pixels).
test("a capture is saved at native resolution, never scaled down to logical pixels", async () => {
  const { buildGrimArgs } = await import("../../system-ui-server/src/server/helpers/screenshot-capture.js");
  for (const type of ["screen", "selection", "window"]) {
    const args = buildGrimArgs({ type, region: { x: 1, y: 2, width: 300, height: 200 }, showCursor: false, filePath: "/tmp/x.png" });
    assert.equal(args.includes("-s"), false, args.join(" "));
  }
});
