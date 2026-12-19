// The system overlay is one full-screen layer surface, never pinned to an output, so on a laptop with an
// external monitor it stayed wherever it was first mapped: menus, the overview, the dock's previews, Spark and the
// tour's arrows drew on the wrong output or from the wrong output's geometry. Now the shell tells the page which
// output it is on, the page pins it to the active output while nothing is open on it, and a tour step pins it to
// the panel's output. A laptop at 1.0 (eDP-1) and a monitor at 1.5 to its right (HDMI-A-1).
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay, overlayGeometryOutput } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsWindowPreview } from "../src/client/components/overlays/OsWindowPreview.js";
import { AssistantActionOverlay } from "../src/client/components/overlays/AssistantActionOverlay.js";
import { TourHighlighter, TOUR_TARGET_KEY } from "../src/client/components/panel/tourHighlight.js";
import { registerOverlayRegion, clearOverlayRegion } from "../src/client/components/overlays/OverlayInteractionRegionManager.js";

const target = (output, current, extra = {}) => ({
  output, current, workspaceX: current ? 0 : 1, workspaceY: 0,
  ...(output === "eDP-1"
    ? { logicalWidth: 1920, logicalHeight: 1080, scale: 1, workarea: { x: 0, y: 48, width: 1920, height: 1032 } }
    : { logicalWidth: 1707, logicalHeight: 960, scale: 1.5, layoutX: 1920, workarea: { x: 0, y: 0, width: 1707, height: 912 } }),
  ...extra
});
const TARGETS = [target("HDMI-A-1", true), target("HDMI-A-1", false), target("eDP-1", true), target("eDP-1", false)];
const state = activeOutput => ({ activeOutput, targets: TARGETS });

/** Runs fn with a fake native bridge; returns the configure_window messages for the system overlay. */
function withBridge(fn) {
  const sent = [];
  const prior = globalThis.window;
  const listeners = {};
  globalThis.window = {
    innerWidth: 1920, innerHeight: 1032, devicePixelRatio: 1, screen: { width: 1920, height: 1080 },
    webkit: { messageHandlers: { desktop: { postMessage: raw => sent.push(JSON.parse(raw)) } } },
    addEventListener: (name, cb) => { listeners[name] = cb; },
    dispatchEvent: event => listeners[event.type]?.(event)
  };
  try { fn(globalThis.window); } finally { globalThis.window = prior; }
  return sent.filter(m => m.action === "configure_window" && m.id === "system_overlay").map(m => m.properties);
}

const overlay = () => Object.assign(Object.create(OsSystemOverlay.prototype), { activeOverlay: null, activeTransient: null, log: { debug() {} } });

test("which output's geometry the overlay uses", () => {
  const rows = [
    [TARGETS, "eDP-1", "HDMI-A-1", "eDP-1", "its own output wins over the active one"],
    [TARGETS, null, "eDP-1", "eDP-1", "unknown own output: the active one"],
    [TARGETS, null, "DP-9", "HDMI-A-1", "unknown active output: the first listed"],
    [TARGETS, "DP-9", "eDP-1", "eDP-1", "an own output the compositor no longer lists is ignored"],
    [[], "eDP-1", "eDP-1", undefined, "no targets"]
  ];
  for (const [targets, own, active, want, label] of rows) assert.equal(overlayGeometryOutput(targets, own, active), want, label);
});

test("the overlay follows the active output while nothing is open on it, once per change", () => {
  const view = overlay();
  const sent = withBridge(() => {
    view.noteCompositorState(state("HDMI-A-1"));
    view.noteCompositorState(state("HDMI-A-1")); // the same state again: no second move
    view.activeOverlay = "launcher";
    view.noteCompositorState(state("eDP-1")); // a menu is open: it stays
    view.activeOverlay = null;
    view.followActiveOutput(view._lastCompositorState.activeOutput); // the close path re-follows
  });
  assert.deepEqual(sent.filter(p => p.output), [{ output: "HDMI-A-1" }, { output: "eDP-1" }]);
});

test("the overlay takes its geometry from the output the shell says it is on, and gives its regions back", () => {
  const view = overlay();
  let sent;
  sent = withBridge(win => {
    registerOverlayRegion("avatar", { x: 10, y: 10, width: 100, height: 200 });
    view.bindOverlayOutput();
    view.noteCompositorState(state("HDMI-A-1"));
    win.dispatchEvent({ type: "appmage-overlay-output", detail: { output: "eDP-1" } });
  });
  assert.ok(sent.some(p => p.reportOutput === true), "asks the shell at start");
  assert.equal(view._compositorTarget.output, "eDP-1");
  assert.deepEqual(view.compositorInsets(), { top: 48, left: 0, right: 0, bottom: 0 });
  // The avatar's rectangle is pushed again after the move (the shell starts a remapped surface click-through).
  const pushes = sent.filter(p => Array.isArray(p.inputRegions));
  assert.ok(pushes.length >= 2 && sent.indexOf(pushes.at(-1)) > sent.findIndex(p => p.reportOutput), "a moved surface gets its input region back");
  withBridge(() => clearOverlayRegion("avatar"));
});

test("a tour step pins the overlay to the panel's output and releases it at the end", () => {
  const view = overlay();
  const sent = withBridge(() => {
    view._lastCompositorState = state("HDMI-A-1");
    view._overlayOutput = "HDMI-A-1";
    view.pinOverlayOutput({ outputOf: "panel_top" });
    view.pinOverlayOutput({ outputOf: "panel_top" }); // read again each refresh: one pin
    view.noteCompositorState(state("HDMI-A-1")); // while pinned it does not follow
    view._overlayOutput = "eDP-1"; // the shell moved it to the panel's output
    view.pinOverlayOutput(null);
  });
  assert.deepEqual(sent.filter(p => p.output || p.outputOf), [{ outputOf: "panel_top" }, { output: "HDMI-A-1" }]);
});

test("the panel tells the overlay which panel the tour target is on; the tour pins to it", () => {
  const store = new Map();
  const storage = { setItem: (k, v) => store.set(k, v), getItem: k => store.get(k) ?? null };
  const view = { innerWidth: 1920, innerHeight: 48, screen: { width: 1920, height: 1080 }, addEventListener() {} };
  const highlighter = new TourHighlighter({ getApplets: () => new Map(), getEdge: () => "top", getPanelWindow: () => "panel_top", view, storage, document: {} });
  highlighter._publish({ id: "tour-1" }, { getBoundingClientRect: () => ({ left: 900, top: 6, width: 36, height: 36 }) });
  const published = JSON.parse(store.get(TOUR_TARGET_KEY));
  assert.equal(published.panelWindow, "panel_top");
  assert.deepEqual(published.rect, { x: 900, y: 6, width: 36, height: 36 });

  const pins = [];
  const actions = Object.assign(Object.create(AssistantActionOverlay.prototype), {
    _tour: { id: "tour-1" }, pinOutput: pin => pins.push(pin), readViewport: () => ({ insets: { top: 48 }, cssPerLogical: 1 })
  });
  const prior = globalThis.localStorage;
  globalThis.localStorage = storage;
  try { actions._readTourTarget(); } finally { globalThis.localStorage = prior; }
  assert.deepEqual(pins, [{ outputOf: "panel_top" }]);
});

test("the dock's window preview draws its mirrors on the overlay's output", () => {
  const preview = Object.assign(Object.create(OsWindowPreview.prototype), {
    request: { props: { appId: "org.appmage.Files" } }, windows: [{ appId: "org.appmage.Files", title: "Home" }],
    readOverlayOutput: () => "eDP-1", cleanTitle: title => title
  });
  assert.equal(preview.mirrorTargets()[0].output, "eDP-1");
  preview.readOverlayOutput = () => null;
  assert.equal("output" in preview.mirrorTargets()[0], false, "unknown: the compositor's active output");
});
