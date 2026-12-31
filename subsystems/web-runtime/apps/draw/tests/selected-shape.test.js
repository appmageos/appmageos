// The selected shape can be deleted, copied, resized and restyled, and every drag shows the drawing
// as it will be. Before, a shape could only be moved, and nothing showed until the pointer was let go.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp, click } from "./helpers/draw-screen.js";

const rect = { type: "rect", x: 20, y: 20, w: 40, h: 30, color: "#ff0000", fill: "#ff0000", width: 2 };
const RED = [255, 0, 0, 255];
const box = ({ x, y, w, h }) => [x, y, w, h].map(Math.round);
async function withRect(shape = rect) {
  const screen = await drawnApp();
  const { element } = screen.app.model.addElement(shape);
  screen.app.setTool("select");
  screen.app.model.selectElement({ elementId: element.id });
  return { ...screen, model: screen.app.model, id: element.id, seen: (x, y) => screen.app.canvas.pixel(x, y), shape: () => screen.app.model.elements.find((e) => e.id === element.id) };
}

for (const key of ["Delete", "Backspace"]) test(`${key} deletes the selected shape as one undo step`, async () => {
  const { model, press } = await withRect();
  await press(key);
  assert.equal(model.elementCount, 0);
  model.undo();
  assert.deepEqual(box(model.elements[0]), [20, 20, 40, 30]);
});

test("Delete without a selection does nothing", async () => {
  const { model, press } = await withRect();
  model.selectElement({ elementId: null });
  await press("Delete");
  assert.equal(model.elementCount, 1);
});

test("the toolbar's Delete and Duplicate are off without a selected shape", async () => {
  const { app, button, model, id } = await withRect();
  assert.equal(button("Duplicate shape (Ctrl+D)").disabled, false);
  await click(button("Duplicate shape (Ctrl+D)"));
  assert.equal(model.elementCount, 2);
  assert.notEqual(model.selectedElementId, id, "the copy is selected");
  assert.deepEqual(box(model.selectedElement), [40, 40, 40, 30]);
  await click(button("Delete shape (Delete)"));
  assert.deepEqual(model.elements.map((e) => e.id), [id]);
  assert.equal(button("Delete shape (Delete)").disabled, true);
  app.setTool("rect");
  assert.equal(button("Duplicate shape (Ctrl+D)").disabled, true);
});

test("dragging a shape shows it on its way, and is one undo step", async () => {
  const { model, pointer, seen, shape } = await withRect();
  assert.deepEqual(seen(40, 35), RED);
  await pointer("down", 40, 35);
  await pointer("move", 120, 85);
  assert.deepEqual(seen(120, 85), RED, "the shape follows the pointer");
  assert.notDeepEqual(seen(40, 35), RED, "and has left its old place");
  assert.deepEqual(box(shape()), [20, 20, 40, 30], "nothing is changed before letting go");
  const steps = model.undoCount;
  await pointer("up", 120, 85);
  assert.deepEqual(box(shape()), [100, 70, 40, 30]);
  assert.equal(model.undoCount, steps + 1);
});

test("a cancelled drag puts the shape back", async () => {
  const { pointer, seen, shape } = await withRect();
  await pointer("down", 40, 35);
  await pointer("move", 120, 85);
  await pointer("cancel", 120, 85);
  assert.deepEqual(box(shape()), [20, 20, 40, 30]);
  assert.deepEqual(seen(40, 35), RED);
});

test("dragging a corner resizes: the opposite corner stays, and the new size shows at once", async () => {
  const { pointer, drag, seen, shape } = await withRect();
  await pointer("down", 63, 53);
  await pointer("move", 123, 103);
  assert.deepEqual(seen(110, 90), RED);
  await pointer("up", 123, 103);
  assert.deepEqual(box(shape()), [20, 20, 100, 80]);
  await drag([17, 17], [37, 27]);
  assert.deepEqual(box(shape()), [40, 30, 80, 70]);
});

test("a circle and a text keep their proportions, and no shape vanishes", async () => {
  const circle = await withRect({ type: "circle", x: 60, y: 60, r: 20, width: 2 });
  await circle.drag([83, 83], [103, 83]);
  assert.equal(Math.round(circle.shape().r), 30);
  assert.equal(Math.round(circle.shape().x - circle.shape().r), 40);
  const text = await withRect({ type: "text", x: 20, y: 40, text: "abcd", size: 20 });
  text.model.resizeElement({ elementId: text.id, x: 20, y: 20, w: 104, h: 400 });
  assert.equal(Math.round(text.shape().size), 40);
  const small = await withRect();
  await small.drag([63, 53], [0, 0]);
  assert.deepEqual(box(small.shape()), [20, 20, 4, 4]);
});

test("a style chosen while a shape is selected restyles it; the next shape keeps its own", async () => {
  const { app, model, shape } = await withRect();
  const before = model.strokeColor;
  assert.equal(app.strokePicker.value, "#ff0000", "the toolbar shows the selected shape's colour");
  app.strokePicker.value = "#00ff00";
  for (const type of ["input", "change"]) await click({ listeners: new Map([["click", app.strokePicker.listeners.get(type)]]), value: "#00ff00" });
  assert.equal(shape().color, "#00ff00");
  assert.equal(model.strokeColor, before);
  model.undo();
  assert.equal(shape().color, "#ff0000", "one undo step");
  model.selectElement({ elementId: null });
  assert.equal(app.strokePicker.value, before);
});

test("a freehand line shows whole while it is drawn", async () => {
  const { app, pointer, seen } = await withRect();
  app.setTool("brush");
  app.model.setStyle({ strokeColor: "#00ff00", strokeWidth: 4 });
  await pointer("down", 100, 100);
  for (const x of [120, 140, 160]) await pointer("move", x, 100);
  for (const x of [110, 130, 150]) assert.deepEqual(seen(x, 100), [0, 255, 0, 255]);
});

test("the Assistant's commands do the same by exact ID, and check it", async () => {
  const { app, model, id, shape } = await withRect();
  const run = (command, input) => app.applicationContract.execute(command, input);
  await run("draw.element.resize", { elementId: id, x: 0, y: 0, w: 80, h: 60 });
  assert.deepEqual(box(shape()), [0, 0, 80, 60]);
  await run("draw.style.set", { elementId: id, strokeWidth: 9 });
  assert.equal(shape().width, 9);
  const copy = (await run("draw.element.duplicate", { elementId: id })).result.element.id;
  await run("draw.element.delete", { elementId: copy });
  assert.deepEqual(model.elements.map((e) => e.id), [id]);
  await assert.rejects(run("draw.element.delete", { elementId: copy }), { code: "TARGET_NOT_FOUND" });
});
