// The panel menu bar's safe triangle compares the open menu's rectangle (reported by the overlay) with the
// panel's pointer path. Both must be logical pixels. Live 2026-12-16 at 125% output scale, WebKitGTK gave the
// overlay and panel surfaces a CSS pixel of 0.847 logical px (innerWidth 1814 on a 1536-logical output), so CSS
// pixels plus logical insets mixed two units.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { PanelMenuBar } from "../src/client/components/panel/PanelMenuBar.js";

const LOGICAL = { width: 1536, height: 864 };
const PANEL = 48; // logical
const CSS_PER_LOGICAL = 1814 / 1536;
const css = value => value * CSS_PER_LOGICAL;

test("the overlay reports an applet menu's card on screen in logical pixels", async () => {
  const names = ["window", "requestAnimationFrame", "setTimeout"];
  const prior = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  const sent = [];
  // The card is at logical (100, 48 + 20), 400 x 200.
  const card = { getBoundingClientRect: () => ({ left: css(100), top: css(20), width: css(400), height: css(200) }) };
  Object.assign(globalThis, {
    window: { innerWidth: 1814, innerHeight: css(LOGICAL.height - PANEL), devicePixelRatio: 1.6933, screen: { width: LOGICAL.width, height: LOGICAL.height } },
    requestAnimationFrame: callback => { callback(); return 1; },
    setTimeout: () => 0
  });
  try {
    const overlay = Object.create(OsSystemOverlay.prototype);
    const request = { requestId: "menu-1", generation: 3, component: "tasks", owner: { kind: "panel-applet", panelId: "top", appletId: "tasks" } };
    Object.assign(overlay, {
      _componentDisposed: false, activeTransient: request, containers: { tasks: card },
      _compositorTarget: { logicalWidth: LOGICAL.width, logicalHeight: LOGICAL.height, workarea: { x: 0, y: PANEL, width: LOGICAL.width, height: LOGICAL.height - PANEL } },
      log: { debug() {} },
      rpc: async (method, payload) => { sent.push({ method, payload }); }
    });
    overlay.reportMenuGeometry(request);
  } finally { Object.assign(globalThis, prior); }
  const report = sent.find(item => item.method === "DesktopWindowRpc.reportTransientGeometry")?.payload;
  assert.ok(report, "geometry was reported");
  assert.deepEqual(report.rect, { x: 100, y: PANEL + 20, width: 400, height: 200 });
  assert.deepEqual(report.screen, LOGICAL);
});

test("the panel's pointer path is in logical pixels, the same unit as the menu's rectangle", () => {
  const bar = new PanelMenuBar({
    panelId: "top", readEdge: () => "bottom",
    readViewport: () => ({ width: 1814, height: css(PANEL) }),
    readCssPerLogical: () => CSS_PER_LOGICAL,
    onSwitch() {}, now: () => 1000, setTimer: () => 0, clearTimer() {}
  });
  bar.open = { requestId: "menu-1", generation: 1, appletId: "tasks", rect: null, screen: LOGICAL };
  bar.notePointer(css(300), css(10));
  const { to } = bar.recentPath();
  assert.ok(Math.abs(to.x - 300) < 1e-6, `x ${to.x}`);
  assert.ok(Math.abs(to.y - (LOGICAL.height - PANEL + 10)) < 1e-6, `y ${to.y}`);
});
