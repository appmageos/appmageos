// Every shell surface that converts between a page's CSS pixels and the compositor's logical pixels, at every
// display scale the person can set ("everything must work at whatever scale"), and on two
// outputs of different scales. One rule (CoordinateSpace.js, desktop-shell-integration-architecture.md
// "Coordinate spaces"): a page measures its own CSS pixels per logical pixel (k) and converts with CoordinateSpace.
//
// WebKitGTK picks a page's CSS pixel itself on a fractionally scaled output (2026-12-16 at 125%: k = 1814/1536 on
// the overlay and panels, 1 in the Browser's own process), so each output scale is checked with several k.
import test from "node:test";
import assert from "node:assert/strict";
import {
  cssRectToLogical, logicalRectToCss, edgeSurfaceCssPerLogical, edgeSurfaceOrigin, measureCssPerLogical, validCssPerLogical
} from "../src/client/CoordinateSpace.js";
import { mirrorRect } from "../src/client/components/overlays/PreviewMirrorRect.js";
import { toLogicalRegion } from "../src/client/components/overlays/OverlayInteractionRegionManager.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsWindowPreview } from "../src/client/components/overlays/OsWindowPreview.js";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";
import { PanelMenuBar } from "../src/client/components/panel/PanelMenuBar.js";
import { targetInOverlay } from "../src/client/components/overlays/tourStage.js";
import { tourTargetScreenRect } from "../src/client/components/panel/tourHighlight.js";
import { windowAnchorInHost } from "../../system-ui-server/src/server/desktop/TransientAnchorSpace.js";

// A 1920x1080 panel at each scale the Display settings offer: its logical size is what Wayfire reports.
const SCALES = [1, 1.25, 1.5, 1.75, 2].map(scale => ({ scale, width: Math.round(1920 / scale), height: Math.round(1080 / scale) }));
// CSS pixels per logical pixel a page may get: 1:1, the 125% overlay as measured, and others either side.
const KS = [1, 1814 / 1536, 1.25, 1.5, 0.8, 2];
const ROWS = SCALES.flatMap(output => KS.map(k => ({ ...output, k, label: `scale ${output.scale}, k ${k.toFixed(3)}` })));
const PANEL = 48; // logical
const near = (a, b, tolerance, label) => assert.ok(Math.abs(a - b) <= tolerance, `${label}: ${a} vs ${b}`);

/** A page box at a logical position, in that page's CSS pixels (deliberately fractional). */
const pageBox = ({ k }, logical, origin = { x: 0, y: 0 }) => ({
  x: (logical.x - origin.x) * k + 0.37, y: (logical.y - origin.y) * k + 0.61, width: logical.width * k - 0.5, height: logical.height * k - 0.3
});
const exact = ({ k }, box, origin = { x: 0, y: 0 }) => ({
  left: origin.x + box.x / k, top: origin.y + box.y / k, right: origin.x + (box.x + box.width) / k, bottom: origin.y + (box.y + box.height) / k
});

test("validation: a measured ratio is used only when it is a real one", () => {
  for (const bad of [0, -1, NaN, Infinity, 17, "x", null, undefined]) assert.equal(validCssPerLogical(bad), 1, String(bad));
  for (const row of ROWS) {
    assert.equal(validCssPerLogical(row.k), row.k, row.label);
    near(measureCssPerLogical(row.width * row.k, row.width), row.k, 1e-9, row.label);
  }
});

test("compositor mirrors (workspace overview, dock previews) stay inside their box at every scale", () => {
  const origin = { x: 0, y: PANEL };
  for (const row of ROWS) {
    const box = pageBox(row, { x: 200, y: 160, width: 300, height: 190 }, origin);
    const r = mirrorRect(box, origin, row.k);
    const e = exact(row, box, origin);
    assert.ok(r.x >= e.left - 1e-6 && r.y >= e.top - 1e-6, `${row.label}: top-left inside`);
    assert.ok(r.x + r.width <= e.right + 1e-6 && r.y + r.height <= e.bottom + 1e-6, `${row.label}: bottom-right inside`);
    assert.ok(r.width >= e.right - e.left - 2 && r.height >= e.bottom - e.top - 2, `${row.label}: fills its box`);
  }
});

test("overlay input regions (tour card ×, avatar, previews, toasts) cover their whole box at every scale", () => {
  for (const row of ROWS) {
    const box = pageBox(row, { x: 700, y: 300, width: 360, height: 220 });
    const r = toLogicalRegion(box, row.k);
    const e = exact(row, box);
    assert.ok(r.x <= e.left && r.y <= e.top, `${row.label}: top-left covered`);
    assert.ok(r.x + r.width >= e.right && r.y + r.height >= e.bottom, `${row.label}: bottom-right covered`);
    assert.ok(r.width <= e.right - e.left + 2, `${row.label}: no wider than its box`);
    // The × in the card's top-right corner (the 2026-12-17 report): its centre is inside the region.
    const close = { x: e.right - 16 / row.k, y: e.top + 16 / row.k };
    assert.ok(close.x >= r.x && close.x < r.x + r.width && close.y >= r.y && close.y < r.y + r.height, `${row.label}: × clickable`);
  }
});

test("a logical box placed on a page and read back is the same box (tour arrows, Spark, previews)", () => {
  const origin = { x: 0, y: PANEL };
  for (const row of ROWS) {
    const logical = { x: 120, y: 300, width: 410, height: 260 };
    const css = logicalRectToCss(logical, { origin, cssPerLogical: row.k });
    assert.deepEqual(cssRectToLogical(css, { origin, cssPerLogical: row.k }), logical, row.label);
    // The tour's own reading (tourStage.targetInOverlay) agrees with the shared one.
    const tour = targetInOverlay(logical, { insets: { top: PANEL, left: 0 }, cssPerLogical: row.k });
    for (const key of ["x", "y", "width", "height"]) near(tour[key], css[key], 1e-9, `${row.label} ${key}`);
  }
});

const panelView = (row, edge, thickness = PANEL) => {
  const vertical = edge === "left" || edge === "right";
  return {
    innerWidth: (vertical ? thickness : row.width) * row.k,
    innerHeight: (vertical ? row.height : thickness) * row.k,
    screen: { width: row.width, height: row.height }
  };
};

test("panel and dock surfaces measure their CSS pixel along their edge and know where they sit, every edge", () => {
  for (const row of ROWS) {
    for (const edge of ["top", "bottom", "left", "right"]) {
      const view = panelView(row, edge);
      const k = edgeSurfaceCssPerLogical({ edge, view });
      near(k, row.k, 1e-9, `${row.label} ${edge}`);
      const o = edgeSurfaceOrigin({ edge, view, cssPerLogical: k });
      const want = { top: { x: 0, y: 0 }, left: { x: 0, y: 0 }, bottom: { x: 0, y: row.height - PANEL }, right: { x: row.width - PANEL, y: 0 } }[edge];
      near(o.x, want.x, 1e-6, `${row.label} ${edge} x`);
      near(o.y, want.y, 1e-6, `${row.label} ${edge} y`);
    }
  }
});

test("the dock's window-preview anchor is its icon's box on the output in logical pixels", async () => {
  for (const row of ROWS) {
    const view = panelView(row, "bottom");
    const icon = { x: 700, y: row.height - PANEL + 4, width: 40, height: 40 }; // logical
    const css = { left: icon.x * row.k, top: (icon.y - (row.height - PANEL)) * row.k, width: icon.width * row.k, height: icon.height * row.k };
    const prior = globalThis.window;
    globalThis.window = view;
    let sent = null;
    try {
      const dock = Object.assign(Object.create(OsDesktopDock.prototype), {
        panelContext: { position: "bottom", panelId: "bottom" }, log: { debug() {} },
        rpc: async (method, input) => { if (method === "DesktopWindowRpc.openTransientSurface") sent = input; return {}; }
      });
      await dock.showHoverPreviews({ getBoundingClientRect: () => css }, [], { id: "org.appmage.Files" });
    } finally { globalThis.window = prior; }
    for (const key of ["x", "y", "width", "height"]) near(sent.anchor[key], icon[key], 0.5, `${row.label} ${key}`);
  }
});

test("the dock's preview card is placed next to that icon on the overlay page", () => {
  for (const row of ROWS) {
    const origin = { x: 0, y: PANEL };
    const icon = { x: 700, y: row.height - PANEL + 4, width: 40, height: 40 };
    const style = {};
    const card = { width: 320 * row.k, height: 200 * row.k };
    const prior = globalThis.window;
    globalThis.window = { innerWidth: row.width * row.k, innerHeight: (row.height - 2 * PANEL) * row.k };
    try {
      const preview = Object.assign(Object.create(OsWindowPreview.prototype), {
        request: { resolvedAnchor: icon, props: { edge: "bottom" } },
        readViewportGeometry: () => ({ insets: { top: PANEL, bottom: PANEL, left: 0, right: 0 } }),
        readViewportScale: () => ({ cssPerLogical: row.k }),
        element: { getBoundingClientRect: () => ({ left: 0, top: 0, ...card }), style, dataset: {} },
        registerRegion() {}
      });
      preview.place();
    } finally { globalThis.window = prior; }
    const left = parseFloat(style.left) / row.k;
    const top = parseFloat(style.insetBlockStart) / row.k + origin.y;
    near(left + 160, icon.x + icon.width / 2, 1, `${row.label}: centred over the icon`);
    // 10 CSS px above the icon, kept 8 CSS px inside the overlay (which ends at the bottom panel).
    near(top + 200, Math.min(icon.y - 10 / row.k, row.height - PANEL - 8 / row.k), 1.5, `${row.label}: just above the icon`);
  }
});

test("panel menus: the menu's reported rectangle and the panel's pointer path share logical pixels", () => {
  for (const row of ROWS) {
    const names = ["window", "requestAnimationFrame", "setTimeout"];
    const prior = Object.fromEntries(names.map(name => [name, globalThis[name]]));
    const sent = [];
    const card = { getBoundingClientRect: () => ({ left: 100 * row.k, top: 20 * row.k, width: 400 * row.k, height: 200 * row.k }) };
    Object.assign(globalThis, {
      window: { innerWidth: row.width * row.k, innerHeight: (row.height - PANEL) * row.k, devicePixelRatio: 2, screen: { width: row.width, height: row.height } },
      requestAnimationFrame: callback => { callback(); return 1; },
      setTimeout: () => 0
    });
    try {
      const overlay = Object.create(OsSystemOverlay.prototype);
      const request = { requestId: "m", generation: 1, component: "tasks", owner: { kind: "panel-applet", panelId: "top", appletId: "tasks" } };
      Object.assign(overlay, {
        _componentDisposed: false, activeTransient: request, containers: { tasks: card },
        _compositorTarget: { logicalWidth: row.width, logicalHeight: row.height, workarea: { x: 0, y: PANEL, width: row.width, height: row.height - PANEL } },
        log: { debug() {} }, rpc: async (method, payload) => { sent.push({ method, payload }); }
      });
      overlay.reportMenuGeometry(request);
    } finally { Object.assign(globalThis, prior); }
    const report = sent.find(item => item.method === "DesktopWindowRpc.reportTransientGeometry")?.payload;
    assert.deepEqual(report.rect, { x: 100, y: PANEL + 20, width: 400, height: 200 }, row.label);
    assert.deepEqual(report.screen, { width: row.width, height: row.height }, row.label);

    const bar = new PanelMenuBar({ panelId: "top", readEdge: () => "bottom", readViewport: () => ({ width: row.width * row.k, height: PANEL * row.k }),
      readCssPerLogical: () => row.k, onSwitch() {}, now: () => 1000, setTimer: () => 0, clearTimer() {} });
    bar.open = { requestId: "m", generation: 1, appletId: "tasks", rect: null, screen: { width: row.width, height: row.height } };
    bar.notePointer(300 * row.k, 10 * row.k);
    const { to } = bar.recentPath();
    near(to.x, 300, 1e-6, `${row.label} pointer x`);
    near(to.y, row.height - PANEL + 10, 1e-6, `${row.label} pointer y`);
  }
});

test("the menu bar ignores a ratio that is not a real one (it would collapse the pointer path to 0)", () => {
  for (const bad of [Infinity, 0, -2, NaN]) {
    const bar = new PanelMenuBar({ panelId: "top", readCssPerLogical: () => bad, onSwitch() {} });
    assert.equal(bar.cssPerLogical(), 1, String(bad));
  }
});

test("the tour's panel target reading matches the panel's own geometry at every scale", () => {
  for (const row of ROWS) {
    const view = panelView(row, "top");
    const el = { getBoundingClientRect: () => ({ left: 900 * row.k, top: 6 * row.k, width: 36 * row.k, height: 36 * row.k }) };
    assert.deepEqual(tourTargetScreenRect(el, { edge: "top", view }), { x: 900, y: 6, width: 36, height: 36 }, row.label);
  }
});

test("a window's menu anchor (Browser omnibox, app menus) lands at the same logical place at every scale", () => {
  for (const { scale, width } of SCALES) {
    // Every page on one output shares a device pixel; the Browser is 1:1, the overlay has its own k.
    for (const hostK of KS) {
      const device = Math.ceil(scale); // GTK's buffer scale before the fractional one arrives
      const sourceDpr = device; // the Browser: 1 CSS px = 1 logical px
      const hostScale = { devicePixelRatio: device / hostK, cssPerLogical: hostK };
      const host = windowAnchorInHost({ origin: { x: 10, y: 49 }, insets: { top: PANEL, left: 0 }, rect: { x: 134, y: 46, width: 400, height: 32 }, sourceDpr, hostScale });
      const label = `scale ${scale}, host k ${hostK.toFixed(3)}`;
      near(host.x / hostK, 10 + 134, 1e-6, `${label} x`);
      near(host.y / hostK + PANEL, 49 + 46, 1e-6, `${label} y`);
      near(host.width / hostK, 400, 1e-6, `${label} width`);
      assert.ok(width > 0);
    }
  }
});

// Two outputs: a laptop at 1.0 (eDP-1) and a monitor at 1.5 to its right (HDMI-A-1). The compositor lists both
// outputs' workspaces; each output has a current one. The overlay's geometry is the active output's: the one the
// overview and the dock's previews draw their mirrors on.
const twoOutputs = activeOutput => ({
  activeOutput,
  targets: [
    { output: "HDMI-A-1", current: true, workspaceX: 0, workspaceY: 0, logicalWidth: 1707, logicalHeight: 960, layoutX: 1920, layoutY: 0, scale: 1.5, workarea: { x: 0, y: 0, width: 1707, height: 912 } },
    { output: "HDMI-A-1", current: false, workspaceX: 1, workspaceY: 0, logicalWidth: 1707, logicalHeight: 960, layoutX: 1920, layoutY: 0, scale: 1.5, workarea: { x: 0, y: 0, width: 1707, height: 912 } },
    { output: "eDP-1", current: true, workspaceX: 0, workspaceY: 0, logicalWidth: 1920, logicalHeight: 1080, layoutX: 0, layoutY: 0, scale: 1, workarea: { x: 0, y: 48, width: 1920, height: 1032 } },
    { output: "eDP-1", current: false, workspaceX: 1, workspaceY: 0, logicalWidth: 1920, logicalHeight: 1080, layoutX: 0, layoutY: 0, scale: 1, workarea: { x: 0, y: 48, width: 1920, height: 1032 } }
  ]
});

test("two outputs of different scales: the overlay takes its geometry and CSS pixel from the active output", () => {
  for (const [active, width, top, k] of [["eDP-1", 1920, 48, 1], ["HDMI-A-1", 1707, 0, 1.25]]) {
    const prior = globalThis.window;
    globalThis.window = { innerWidth: width * k, innerHeight: 900, devicePixelRatio: 2, screen: { width: 1920, height: 1080 } };
    try {
      const overlay = Object.assign(Object.create(OsSystemOverlay.prototype), { activeOverlay: null, log: { debug() {} } });
      overlay.noteCompositorState(twoOutputs(active));
      assert.equal(overlay._compositorTarget.output, active);
      assert.deepEqual(overlay.compositorInsets(), { top, left: 0, right: 0, bottom: active === "eDP-1" ? 0 : 48 });
      near(overlay.computeViewportScale().cssPerLogical, k, 1e-9, active);
    } finally { globalThis.window = prior; }
  }
});
