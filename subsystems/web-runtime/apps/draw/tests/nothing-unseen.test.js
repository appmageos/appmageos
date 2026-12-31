// Nothing is added to a drawing that nobody can see: a click without a drag, a shape without its sizes, a
// colour that is none. Each was there, unseen, and an undo step.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";

const rect = { type: "rect", x: 10, y: 10, w: 40, h: 30, color: "#ff0000" };
const run = (app, id, input = {}) => app.applicationContract.execute(id, input);

test("a click without a drag adds nothing, for every shape", async () => {
  const { app, pointer, drag } = await drawnApp();
  app.newUntitledTab();
  for (const tool of ["rect", "circle", "line", "arrow", "triangle"]) {
    app.setTool(tool);
    await pointer("down", 30, 30); await pointer("up", 30, 30);
    assert.deepEqual([app.model.elementCount, app.model.undoCount], [0, 0], tool);
  }
  app.setTool("rect");
  await drag([30, 30], [60, 50]);
  assert.equal(app.model.elementCount, 1);
  app.setTool("brush");
  await pointer("down", 100, 100); await pointer("up", 100, 100);
  assert.equal(app.model.elementCount, 2, "a dot of the brush is drawn");
});

test("a shape that could not be seen and a colour that is none are refused, and nothing changes", async () => {
  const { app } = await drawnApp();
  app.newUntitledTab();
  const { element } = app.model.addElement(rect), steps = app.model.undoCount;
  for (const wrong of [{ type: "rect", x: 1, y: 1 }, { type: "circle", x: 1, y: 1 }, { type: "circle", x: 1, y: 1, r: 0 }, { type: "line", x1: 0, y1: 0 }, { type: "triangle", x1: 0, y1: 0, x2: 1, y2: 1 },
    { type: "path" }, { type: "path", points: [] }, { type: "text", x: 1, y: 1 }, { type: "text", x: 1, y: 1, text: "  " }, { ...rect, color: "reddish" }, { ...rect, fill: "url(x)" }])
    await assert.rejects(run(app, "draw.element.add", { element: wrong }), { code: "INVALID_COMMAND_INPUT" }, JSON.stringify(wrong));
  await assert.rejects(run(app, "draw.style.set", { strokeColor: "reddish" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(run(app, "draw.style.set", { elementId: element.id, fillColor: "none" }), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual([app.model.elementCount, app.model.undoCount], [1, steps]);
});
