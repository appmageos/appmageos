import test from "node:test";
import assert from "node:assert/strict";
import { PanelMenuBar, PANEL_MENU_DWELL_MS, headsTowardMenu, nearEdgeCorners } from "../src/client/components/panel/PanelMenuBar.js";

const PANEL_MODULE = process.env.PANEL_MENU_BAR_PANEL_MODULE || "../src/client/components/panel/OsDesktopPanel.js";

/** A clock the test moves by hand; timers fire as it passes them. */
function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: id => timers.delete(id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    }
  };
}

// A 1920x1080 screen with a 40 px top panel; menus open under it.
const SCREEN = { width: 1920, height: 1080 };
const owned = (appletId, component, extra = {}) => ({ requestId: `r-${component}`, generation: 1, lane: "interactive", component,
  owner: { kind: "panel-applet", panelId: "top", appletId }, ...extra });

function menuBar(clock, switches, edge = "top") {
  return new PanelMenuBar({ panelId: "top", readEdge: () => edge, readViewport: () => ({ width: 1920, height: 40 }),
    onSwitch: (component, appletId) => switches.push({ component, appletId }), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
}

/** Moves the pointer in a straight line, one sample every 8 ms (a 125 Hz mouse). */
function move(bar, clock, from, to, ms) {
  const steps = Math.max(1, Math.round(ms / 8));
  for (let i = 1; i <= steps; i++) {
    clock.advance(ms / steps);
    bar.notePointer(from.x + (to.x - from.x) * i / steps, from.y + (to.y - from.y) * i / steps);
  }
}

test("a desktop context menu, a dialog or a shortcut launcher never arm the menu bar", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  for (const record of [
    { requestId: "c", generation: 1, lane: "interactive", component: "context_menu", props: { sourcePanelId: "top" } },
    { requestId: "l", generation: 2, lane: "interactive", component: "launcher" },
    { requestId: "d", generation: 3, lane: "modal", component: "dialog" },
    { ...owned("clock", "calendar"), owner: { kind: "panel-applet", panelId: "other-panel", appletId: "clock" } }
  ]) {
    bar.noteOpen(record);
    assert.equal(bar.armed, false, record.component);
    bar.notePointer(900, 20);
    bar.enterApplet("quicksettings", "quick");
    clock.advance(1000);
  }
  assert.deepEqual(switches, []);
});

test("resting on another applet switches after the dwell, not before", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  bar.noteOpen(owned("clock", "calendar"));
  bar.noteGeometry({ requestId: "r-calendar", generation: 1, rect: { x: 760, y: 48, width: 400, height: 420 }, screen: SCREEN });
  bar.notePointer(1700, 20);
  bar.enterApplet("quicksettings", "quick");
  clock.advance(PANEL_MENU_DWELL_MS - 10);
  assert.deepEqual(switches, []);
  clock.advance(20);
  assert.deepEqual(switches, [{ component: "quick", appletId: "quicksettings" }]);
});

test("a quick pass over an applet does not switch; the applet the pointer stops on does", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  bar.noteOpen(owned("launcher", "launcher"));
  bar.notePointer(20, 20);
  bar.enterApplet("workspaces", "workspaces");
  move(bar, clock, { x: 20, y: 20 }, { x: 120, y: 20 }, 60);
  bar.leaveApplet("workspaces");
  bar.enterApplet("clock", "calendar");
  move(bar, clock, { x: 120, y: 20 }, { x: 900, y: 20 }, 200);
  assert.deepEqual(switches, [{ component: "calendar", appletId: "clock" }], "moving along the panel switches once dwelled, without stopping");
});

test("a diagonal path toward the open menu never switches the applet it crosses (workspace overview case)", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  // The workspaces applet opened its overview; the overview card fills the screen below the panel.
  bar.noteOpen(owned("workspaces", "workspaces"));
  bar.noteGeometry({ requestId: "r-workspaces", generation: 1, rect: { x: 0, y: 40, width: 1920, height: 1040 }, screen: SCREEN });
  bar.notePointer(860, 10);
  // Heading down and right, the pointer crosses the clock applet for 200 ms before it leaves the panel.
  bar.enterApplet("clock", "calendar");
  move(bar, clock, { x: 860, y: 10 }, { x: 960, y: 38 }, 200);
  bar.leavePanel();
  clock.advance(1000);
  assert.deepEqual(switches, []);
});

test("diagonal toward a narrow menu holds; the same pointer at rest switches", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  bar.noteOpen(owned("quicksettings", "quick"));
  bar.noteGeometry({ requestId: "r-quick", generation: 1, rect: { x: 1500, y: 48, width: 400, height: 500 }, screen: SCREEN });
  bar.notePointer(1300, 8);
  bar.enterApplet("clock", "calendar");
  move(bar, clock, { x: 1300, y: 8 }, { x: 1380, y: 24 }, 180);
  assert.deepEqual(switches, [], "on its way to Quick Settings");
  clock.advance(PANEL_MENU_DWELL_MS + 100);
  assert.deepEqual(switches, [{ component: "calendar", appletId: "clock" }], "stopped on the clock: it is the clock they want");
});

test("moving off the panel or into the menu cancels a pending switch", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  bar.noteOpen(owned("clock", "calendar"));
  bar.notePointer(1700, 20);
  bar.enterApplet("quicksettings", "quick");
  clock.advance(50);
  bar.leavePanel();
  clock.advance(1000);
  assert.deepEqual(switches, []);
});

test("the menu bar disarms the moment the applet's menu ends or another surface replaces it", () => {
  const clock = fakeClock(), switches = [], bar = menuBar(clock, switches);
  bar.noteOpen(owned("clock", "calendar"));
  bar.notePointer(1700, 20);
  bar.enterApplet("quicksettings", "quick");
  bar.noteEnded({ requestId: "someone-else" });
  assert.equal(bar.armed, true, "another request ending is not this one");
  bar.noteEnded({ requestId: "r-calendar" });
  assert.equal(bar.armed, false);
  clock.advance(1000);
  bar.noteOpen(owned("clock", "calendar"));
  bar.noteOpen({ requestId: "ctx", generation: 9, lane: "interactive", component: "context_menu" });
  assert.equal(bar.armed, false, "a context menu replacing the panel menu disarms");
  bar.noteOpen(owned("clock", "calendar"));
  bar.noteOpen({ requestId: "pv", generation: 10, lane: "passive", component: "window_preview" });
  assert.equal(bar.armed, true, "a passive hover card beside it does not");
  bar.enterApplet("clock", "calendar");
  clock.advance(1000);
  assert.deepEqual(switches, [], "the applet whose menu is open never re-opens it");
});

test("safe-triangle geometry follows the panel edge", () => {
  const rect = { x: 100, y: 100, width: 200, height: 300 };
  assert.deepEqual(nearEdgeCorners(rect, "left", 0), [{ x: 100, y: 100 }, { x: 100, y: 400 }]);
  assert.deepEqual(nearEdgeCorners(rect, "bottom", 0), [{ x: 100, y: 400 }, { x: 300, y: 400 }]);
  // Left panel: a menu to the right; moving right and slightly down toward it holds, moving down the panel does not.
  assert.equal(headsTowardMenu({ x: 10, y: 120 }, { x: 40, y: 140 }, { edge: "left", rect }), true);
  assert.equal(headsTowardMenu({ x: 10, y: 120 }, { x: 12, y: 200 }, { edge: "left", rect }), false);
  // Bottom panel (menus above it): upward toward the menu holds.
  assert.equal(headsTowardMenu({ x: 150, y: 1060 }, { x: 160, y: 1040 }, { edge: "bottom", rect: { x: 100, y: 500, width: 200, height: 520 } }), true);
  // No geometry yet: more inward than along the panel counts as heading to the menu.
  assert.equal(headsTowardMenu({ x: 0, y: 0 }, { x: 5, y: 20 }, { edge: "top" }), true);
  assert.equal(headsTowardMenu({ x: 0, y: 0 }, { x: 40, y: 5 }, { edge: "top" }), false);
});

test("a bottom panel translates its pointer into screen coordinates", () => {
  const clock = fakeClock(), switches = [], bar = new PanelMenuBar({ panelId: "top", readEdge: () => "bottom",
    readViewport: () => ({ width: 1920, height: 40 }), onSwitch: c => switches.push(c), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  bar.noteOpen(owned("clock", "calendar"));
  bar.noteGeometry({ requestId: "r-calendar", generation: 1, rect: { x: 1500, y: 500, width: 400, height: 532 }, screen: SCREEN });
  assert.deepEqual(bar.panelOrigin(), { x: 0, y: 1040 });
  bar.notePointer(1300, 30);
  bar.enterApplet("quicksettings", "quick");
  move(bar, clock, { x: 1300, y: 30 }, { x: 1400, y: 10 }, 180);
  assert.deepEqual(switches, [], "moving up toward the menu above a bottom panel holds");
});

// --- The panel's own wiring (fails on the code before the menu bar: any open surface armed hover-switching). ---

async function panelFixture() {
  const { OsDesktopPanel } = await import(PANEL_MODULE);
  const prior = globalThis.localStorage;
  globalThis.localStorage = { setItem() {}, getItem() { return null; } };
  const panel = Object.create(OsDesktopPanel.prototype);
  Object.defineProperty(panel, "log", { value: { error() {}, warn() {}, info() {} } });
  const calls = [];
  Object.assign(panel, { panelSettings: { layout: {} }, panelContext: { position: "top" }, panelId: "top", updateAppletHighlights() {},
    rpc: async (method, params) => { calls.push({ method, params }); return { success: true, requestId: "n", generation: 2 }; } });
  return { panel, calls, restore: () => { globalThis.localStorage = prior; } };
}

test("panel: an open desktop context menu does not let the panel's applets pop their menus", async () => {
  const { panel, calls, restore } = await panelFixture();
  try {
    // What the panel's transient-open handler records for a desktop context menu.
    const record = { requestId: "ctx", generation: 1, lane: "interactive", component: "context_menu", props: { sourcePanelId: "top" } };
    panel.isOverlayActive = true; panel.activeOverlayName = record.component;
    if (typeof PanelMenuBar === "function" && panel.setupMenuBar) {
      const clock = fakeClock();
      panel.menuBar = new PanelMenuBar({ panelId: "top", onSwitch: (c, a) => panel.switchShellOverlay(c, a), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
      panel.menuBar.noteOpen(record);
    }
    await panel.switchShellOverlay("calendar");
    assert.deepEqual(calls, [], "the context menu is not a panel menu: nothing opens");
  } finally { restore(); }
});

test("panel: an applet's menu opens carrying its owner, and a switch keeps the owner", async () => {
  const { panel, calls, restore } = await panelFixture();
  try {
    panel.isOverlayActive = false;
    await panel.openShellOverlay("calendar");
    assert.deepEqual(calls[0].params.owner, { kind: "panel-applet", panelId: "top", appletId: "clock" });
    const clock = fakeClock();
    panel.menuBar = new PanelMenuBar({ panelId: "top", onSwitch: (c, a) => panel.switchShellOverlay(c, a), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    panel.menuBar.noteOpen({ requestId: "n", generation: 2, lane: "interactive", component: "calendar", owner: calls[0].params.owner });
    panel.menuBar.notePointer(1700, 20);
    panel.menuBar.enterApplet("quicksettings", "quick");
    clock.advance(PANEL_MENU_DWELL_MS + 1);
    await Promise.resolve();
    assert.equal(calls[1].params.component, "quick");
    assert.deepEqual(calls[1].params.owner, { kind: "panel-applet", panelId: "top", appletId: "quicksettings" });
  } finally { restore(); }
});

// 0.3.0, 2026-12-19: the default timer was setTimeout stored on the instance and called as this.setTimer;
// WebKit refuses a Window method called on another object ("Can only call Window.setTimeout on instances
// of Window"). The defaults must call the globals themselves.
test("the default timers are called as globals, not as the bar's own methods", async () => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const strict = (fn) => function (...args) { if (this !== undefined && this !== globalThis) throw new TypeError("Can only call Window.setTimeout on instances of Window"); return fn(...args); };
  globalThis.setTimeout = strict(realSet); globalThis.clearTimeout = strict(realClear);
  try {
    const bar = new PanelMenuBar({ panelId: "top", readEdge: () => "top", readViewport: () => ({ width: 100, height: 40 }), readCssPerLogical: () => 1, onSwitch() {} });
    assert.doesNotThrow(() => bar.schedule(1));
    assert.doesNotThrow(() => bar.cancelCandidate());
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});
