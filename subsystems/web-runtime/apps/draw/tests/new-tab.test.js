// A new tab is an empty drawing. It used to start as a copy of the drawing in front, saved or not.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";

const rect = { type: "rect", x: 5, y: 5, w: 10, h: 10 };

test("New Tab is empty and leaves the drawing in front as it was", async () => {
  const { app } = await drawnApp();
  const first = app.newUntitledTab();
  app.model.addElement(rect);
  const second = app.newUntitledTab();
  assert.equal(app.model.elementCount, 0, "the canvas shown is empty");
  assert.equal(second.dirty, false);
  app.selectTab(first.id);
  assert.equal(app.model.elementCount, 1);
  assert.equal(first.dirty, true);
});

test("draw.document.new gives the Assistant an empty drawing too", async () => {
  const { app } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement(rect);
  await app.applicationContract.execute("draw.document.new", {});
  assert.equal(app.model.elementCount, 0);
  assert.equal(app.model.undoCount, 0, "and Undo does not bring the other drawing in");
});
