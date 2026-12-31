// A toolbar button does one thing once. Every button used to have its own click handler and also be
// bound to its command, so a click ran twice: Undo took back two steps, Clear cleared before it asked.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp, click } from "./helpers/draw-screen.js";

const rect = (x) => ({ type: "rect", x, y: 0, w: 10, h: 10 });

test("Undo and Redo take one step per click", async () => {
  const { app, button } = await drawnApp();
  for (const x of [0, 20, 40]) app.model.addElement(rect(x));
  await click(button("Undo (Ctrl+Z)"));
  assert.equal(app.model.elementCount, 2);
  await click(button("Undo (Ctrl+Z)"));
  assert.equal(app.model.elementCount, 1);
  await click(button("Redo (Ctrl+Y)"));
  assert.equal(app.model.elementCount, 2);
});

test("Zoom moves one step per click", async () => {
  const { app, button } = await drawnApp();
  await click(button("Zoom In (+)"));
  assert.equal(app.model.zoom, 1.1);
  await click(button("Zoom Out (-)"));
  assert.equal(app.model.zoom, 1);
});

test("Clear asks first: Cancel keeps the drawing, Clear empties it as one step back", async () => {
  let answer = false;
  const { app, button, asked } = await drawnApp({ answer: () => answer });
  app.newUntitledTab();
  for (const x of [0, 20]) app.model.addElement(rect(x));
  await click(button("Clear Canvas"));
  assert.equal(asked.length, 1);
  assert.equal(app.model.elementCount, 2, "nothing is cleared without a yes");
  answer = true;
  await click(button("Clear Canvas"));
  assert.equal(asked.length, 2);
  assert.equal(app.model.elementCount, 0);
  app.model.undo();
  assert.equal(app.model.elementCount, 2);
});

test("a tool button selects its tool", async () => {
  const { app, button } = await drawnApp();
  await click(button("Rectangle (R)"));
  assert.equal(app.model.activeTool, "rect");
});

test("no toolbar button carries more than one click action", async () => {
  const { buttons } = await drawnApp();
  assert.ok(buttons.length > 15);
  for (const b of buttons) assert.equal((b.listeners.get("click") || []).length, 1, b.title);
});
