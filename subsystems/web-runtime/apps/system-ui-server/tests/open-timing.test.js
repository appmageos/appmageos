// Pages record their own open timings for the speed budget (core/OpenTiming.js).
import test from "node:test";
import assert from "node:assert/strict";
import { timeSurfaceOpen, watchPageTimings, openTimings, layoutShift } from "../src/client/core/OpenTiming.js";

function fakeWindow() {
  const listeners = {};
  const timers = [];
  return {
    requestAnimationFrame: (cb) => setTimeout(cb, 1),
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    timers,
    performance: { timeOrigin: Date.now() - 500, getEntriesByType: () => [{ name: "first-contentful-paint", startTime: 120 }] },
    location: { pathname: "/files" },
    document: { visibilityState: "visible", addEventListener: (type, cb) => { listeners[type] = cb; } },
    listeners
  };
}

test("a surface open is timed from the server's request to its first drawn frame", async () => {
  const win = fakeWindow();
  const requestedAt = Date.now() - 40;
  const entry = await timeSurfaceOpen("launcher", { requestedAt, requestId: "r1" }, win).painted();
  assert.equal(entry.kind, "surface");
  assert.equal(entry.requestId, "r1");
  assert.ok(entry.ms >= 40 && entry.ms < 1000);
  assert.equal(openTimings(win).at(-1), entry);
});

test("a surface that moves or resizes after its first frame records how far", async () => {
  const win = fakeWindow();
  let rect = { x: 10, y: 10, width: 300, height: 200 };
  const element = { getBoundingClientRect: () => rect };
  const entry = await timeSurfaceOpen("quick", { requestedAt: Date.now() }, win).painted({ element });
  assert.deepEqual(entry.box, { x: 10, y: 10, width: 300, height: 200 });
  rect = { x: 10, y: 10, width: 300, height: 420 };
  win.timers.at(-1).cb();
  assert.equal(entry.shiftPx, 220);
  assert.equal(layoutShift({ x: 0, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 1, height: 1 }), 0);
});

test("a page records its load and each later show", async () => {
  const win = fakeWindow();
  let ready;
  watchPageTimings({ onReady: (cb) => { ready = cb; } }, win);
  watchPageTimings({ onReady: () => assert.fail("installed twice") }, win);
  await ready();
  const page = openTimings(win).at(-1);
  assert.equal(page.kind, "page");
  assert.equal(page.name, "/files");
  assert.equal(page.firstPaintAt, page.navStart + 120);
  assert.ok(page.paintedAt >= page.readyAt);
  await win.listeners.visibilitychange();
  assert.equal(openTimings(win).at(-1).kind, "show");
});

test("the list keeps only the latest 64 timings", async () => {
  const win = fakeWindow();
  for (let i = 0; i < 70; i++) await timeSurfaceOpen(`s${i}`, {}, win).painted();
  assert.equal(openTimings(win).length, 64);
  assert.equal(openTimings(win)[0].name, "s6");
});

test("opening a shell component again does not rewrite its unchanged stylesheet (a whole-page restyle)", async () => {
  const { DesktopComponentBase } = await import("../src/client/components/DesktopComponentBase.js");
  let writes = 0;
  const style = { id: "Panel-style", _text: "" };
  Object.defineProperty(style, "textContent", { get() { return this._text; }, set(v) { writes += 1; this._text = v; } });
  const saved = globalThis.document;
  globalThis.document = { createElement: () => style, getElementById: () => (style.added ? style : null), head: { append: () => { style.added = true; } } };
  try {
    class Panel extends Object {}
    const owner = Object.assign(Object.create(DesktopComponentBase.prototype), { constructor: Panel });
    Panel.styles = ".a{color:red}";
    owner.applyStyles();
    owner.applyStyles();
    owner.applyStyles();
    assert.equal(writes, 1);
    Panel.styles = ".a{color:blue}";
    owner.applyStyles();
    assert.equal(writes, 2, "a real change is still written");
  } finally {
    globalThis.document = saved;
  }
});
