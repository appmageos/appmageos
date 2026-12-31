// Two fingers move the view and a pinch zooms, as everywhere else. Every scroll used to zoom, and the
// keys the zoom buttons name did nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";

async function screen() {
  const it = await drawnApp();
  const wheel = (event) => { for (const fn of it.app.canvasArea.listeners.get("wheel")) fn({ deltaX: 0, deltaY: 0, deltaMode: 0, clientX: 100, clientY: 75, preventDefault() {}, ...event }); };
  const view = () => [Math.round(it.app.model.panX), Math.round(it.app.model.panY), it.app.model.zoom];
  return { ...it, wheel, view };
}

test("two fingers move the view in both directions and do not zoom", async () => {
  const { wheel, view } = await screen();
  wheel({ deltaX: 12, deltaY: 30 });
  assert.deepEqual(view(), [-12, -30, 1]);
  wheel({ deltaY: 1, deltaMode: 1 });
  assert.deepEqual(view(), [-12, -46, 1], "a wheel that counts lines moves by a line");
  wheel({ deltaY: 50, shiftKey: true });
  assert.deepEqual(view(), [-62, -46, 1]);
});

test("a pinch zooms, and what is under the pointer stays there", async () => {
  const { app, wheel } = await screen();
  app.model.setPan({ panX: 20, panY: 10 });
  const under = () => app._ctxPos({ clientX: 150, clientY: 40 });
  const before = under();
  for (let i = 0; i < 10; i += 1) wheel({ ctrlKey: true, deltaY: -3, clientX: 150, clientY: 40 });
  assert.ok(app.model.zoom > 1.2);
  assert.ok(Math.abs(under().x - before.x) < 0.01 && Math.abs(under().y - before.y) < 0.01);
  for (let i = 0; i < 100; i += 1) wheel({ ctrlKey: true, deltaY: 200 });
  assert.equal(app.model.zoom, 0.2);
});

test("Ctrl+Shift+Z does an undone step again; + and - zoom", async () => {
  const { app, press } = await screen();
  app.model.addElement({ type: "rect", x: 0, y: 0, w: 5, h: 5 });
  await press("Ctrl+z");
  assert.equal(app.model.elementCount, 0);
  await press("Ctrl+Shift+z");
  assert.equal(app.model.elementCount, 1);
  await press("Shift++");
  assert.equal(app.model.zoom, 1.1);
  await press("-");
  assert.equal(app.model.zoom, 1);
});
