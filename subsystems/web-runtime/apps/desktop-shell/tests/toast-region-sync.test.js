import test from "node:test";
import assert from "node:assert/strict";
import { OsWindowManager, overlayBus } from "@appmage/app-sdk/hosting";
import { syncToastRegions } from "../src/client/components/overlays/ToastRegionSync.js";
import { clearOverlayRegion, registerOverlayRegion } from "../src/client/components/overlays/OverlayInteractionRegionManager.js";

function card({ x = 0, y = 0, w = 100, h = 40, classes = [], hidden = false } = {}) {
  return { dataset: {}, hidden, classList: { contains: c => classes.includes(c) }, getBoundingClientRect: () => ({ x, y, width: w, height: h }) };
}
const container = cards => ({ querySelectorAll: () => cards });
function harness() {
  const registered = new Map();
  return { registered, hooks: { registerRegion: (n, r) => registered.set(n, r), clearRegion: n => registered.delete(n) }, state: { names: new Set(), seq: 0 } };
}

test("every visible toast card registers a rounded-up input rectangle", () => {
  const h = harness();
  syncToastRegions(container([card({ x: 10.4, y: 20.6, w: 99.2, h: 40.1 }), card({ x: 10, y: 80, w: 100, h: 40 })]), h.state, h.hooks);
  assert.equal(h.registered.size, 2);
  assert.deepEqual([...h.registered.values()][0], { x: 10, y: 21, width: 100, height: 41 });
});

test("a card keeps the same region name across syncs", () => {
  const h = harness();
  const a = card();
  syncToastRegions(container([a]), h.state, h.hooks);
  const first = [...h.registered.keys()][0];
  syncToastRegions(container([a]), h.state, h.hooks);
  assert.deepEqual([...h.registered.keys()], [first]);
});

test("dismissed, fading, hidden and zero-size cards release their region", () => {
  const h = harness();
  const a = card(), b = card({ y: 50 }), c = card({ y: 100 }), d = card({ y: 150 });
  syncToastRegions(container([a, b, c, d]), h.state, h.hooks);
  assert.equal(h.registered.size, 4);
  syncToastRegions(container([a, card({ classes: ["dismissing"] }), Object.assign(c, { hidden: true }), card({ w: 0 })]), h.state, h.hooks);
  assert.equal(h.registered.size, 1);
  syncToastRegions(container([]), h.state, h.hooks);
  assert.equal(h.registered.size, 0);
});

test("an empty or missing container clears everything and never throws", () => {
  const h = harness();
  syncToastRegions(container([card()]), h.state, h.hooks);
  syncToastRegions(null, h.state, h.hooks);
  assert.equal(h.registered.size, 0);
});

test("a scrolling list takes the pointer as one, so a card scrolled out of it covers nothing", () => {
  const h = harness();
  const list = card({ x: 5, y: 10, w: 380, h: 600, classes: ["scrolls"] });
  syncToastRegions(container([list, Object.assign(card({ x: 5, y: 700 }), { parentElement: list })]), h.state, h.hooks);
  assert.deepEqual([...h.registered.values()], [{ x: 5, y: 10, width: 380, height: 600 }]);
});

test("measuring the pop-ups changes nothing by itself: a write is a change to watch, and the next measurement would follow for ever", async () => {
  const { OsSystemOverlay } = await import("../src/client/components/overlays/OsSystemOverlay.js");
  let writes = 0, stays = 0, hidden = true;
  const button = { get hidden() { return hidden; }, set hidden(value) { writes += 1; hidden = value; } }; // writing the same value counts for a MutationObserver too
  const host = { lastElementChild: null, classList: { toggle() {} }, scrollHeight: 0, clientHeight: 0, matches: () => false, querySelectorAll: () => ({ length: stays }) };
  const overlay = Object.assign(Object.create(OsSystemOverlay.prototype), { notificationToastHost: host, closeAllToasts: button });
  const measure = () => { writes = 0; overlay._fitToasts(); return [writes, hidden]; };
  assert.deepEqual(measure(), [0, true]);
  stays = 2;
  assert.deepEqual(measure(), [1, false]);
  assert.deepEqual(measure(), [0, false]);
});

test("the last card that goes gives its place back: the window under it takes clicks again", () => {
  const sent = [], before = OsWindowManager.configureWindow, last = () => sent.at(-1)?.inputRegions;
  OsWindowManager.configureWindow = (_id, props) => sent.push(props);
  const hooks = { registerRegion: registerOverlayRegion, clearRegion: clearOverlayRegion }, state = { names: new Set(), seq: 0 };
  try {
    overlayBus().setOpenMenu("");
    const one = card({ x: 1200, y: 10, w: 300, h: 80 }), two = card({ x: 1200, y: 100, w: 300, h: 80 });
    syncToastRegions(container([one, two]), state, hooks);
    assert.equal(last().length, 2);
    syncToastRegions(container([two]), state, hooks);
    assert.equal(last().length, 1);
    syncToastRegions(container([]), state, hooks);
    assert.deepEqual(last(), []);

    // A part that has nothing touches nothing; one that hides without going away gives its place back too.
    sent.length = 0;
    clearOverlayRegion("avatar"); registerOverlayRegion("avatar", null);
    assert.deepEqual(sent, []);
    registerOverlayRegion("avatar", { x: 0, y: 0, width: 10, height: 10 }); registerOverlayRegion("avatar", null);
    assert.deepEqual(last(), []);

    // An open menu has the whole screen and keeps it.
    syncToastRegions(container([one]), state, hooks);
    overlayBus().setOpenMenu("launcher"); sent.length = 0;
    syncToastRegions(container([]), state, hooks);
    assert.deepEqual(sent, []);
  } finally { OsWindowManager.configureWindow = before; overlayBus().setOpenMenu(""); clearOverlayRegion("avatar"); }
});
