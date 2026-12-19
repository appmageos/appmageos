import test from "node:test";
import assert from "node:assert/strict";
import { syncToastRegions } from "../src/client/components/overlays/ToastRegionSync.js";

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
