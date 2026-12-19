// The Assistant's pill follows the panel to another edge (reported 2026-12-11: after the desktop style went
// Orion -> Windows the panel moved from the top to the bottom, but the open pill stayed on the old top edge).
// Both panels are 48 px with the orb at the same x, so no size changes and the orb's ResizeObserver never fires.
// The panel tells its applets its new context whenever it applies its settings; the orb takes it and
// publishes a new anchor (ISLAND_ANCHOR_KEY) with the new edge, which the overlay places the pill from.
import test from "node:test";
import assert from "node:assert/strict";
import { ISLAND_ANCHOR_KEY } from "@appmage/app-sdk/voice";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";
import { AgentTriggerApplet } from "../src/client/components/applets/AgentTriggerApplet.js";

function fakeStyle() {
  const props = {};
  return { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; }, props };
}

test("a panel re-applied at the same size on another edge republishes the orb's anchor with the new edge", async () => {
  const prior = { localStorage: globalThis.localStorage, window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame };
  const writes = [];
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); writes.push([k, JSON.parse(v)]); }, removeItem: (k) => store.delete(k) };
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 1536, innerHeight: 816 });
  const classes = new Set();
  globalThis.document = { documentElement: { dataset: {}, classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), contains: (c) => classes.has(c) } } };
  const frames = [];
  globalThis.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
  try {
    const panelEl = { dataset: { panelPosition: "top" }, style: fakeStyle(), offsetHeight: 48, querySelector: () => null };
    const panel = new OsDesktopPanel({ panelId: "main", appClient: {} });
    panel.element = panelEl;
    panel.panelSettings = { panelId: "main", position: "top", height: 48, layout: {} };
    panel.panelContext = { panelId: "main", position: "top", orientation: "horizontal", thickness: 48 };

    const orb = new AgentTriggerApplet({ panel, panelContext: panel.panelContext });
    // Same rectangle on both edges: the overlay's coordinates share the panel's x, and the thickness is 48 either way.
    orb.element = { dataset: {}, style: fakeStyle(), isConnected: true, getBoundingClientRect: () => ({ x: 175, y: 0, width: 40, height: 48 }), closest: () => panelEl };
    panel.applets = new Map([["agenttrigger", orb]]);

    orb._publishAnchor();
    const anchors = () => writes.filter(([k]) => k === ISLAND_ANCHOR_KEY).map(([, v]) => v);
    assert.equal(anchors().at(-1).edge, "top");

    // The desktop style moves the panel to the bottom, same height (what resolveSpecificPanelSettings does).
    panel.panelSettings = { ...panel.panelSettings, position: "bottom" };
    panel.panelContext = { panelId: "main", position: "bottom", orientation: "horizontal", thickness: 48 };
    panel.applyPanelSettings();
    frames.splice(0).forEach((f) => f());

    assert.equal(panelEl.dataset.panelPosition, "bottom");
    assert.equal(anchors().at(-1).edge, "bottom", "the pill is told the orb is on the bottom edge now");
    assert.equal(anchors().at(-1).thickness, 48);
    assert.equal(orb.element.dataset.edge, "bottom");
    assert.equal(orb.panelContext.position, "bottom", "the reused applet holds the panel's current context, not the one it was made with");
  } finally {
    Object.assign(globalThis, { localStorage: prior.localStorage, window: prior.window, document: prior.document, requestAnimationFrame: prior.raf });
  }
});
