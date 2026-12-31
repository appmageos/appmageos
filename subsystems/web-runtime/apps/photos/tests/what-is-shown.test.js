// What the window does and says is what is there: no change without a picture, no undo step for nothing, the
// colour under the pointer, text that can be read, one way to zoom, and an export that knows the open file.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";
import { normalizedRect } from "../src/client/PhotoEditorModel.js";

const FILE = "/home/u/Pictures/a.png", white = plain(255, 255, 255, 255);
const files = (width = 40, height = 20, color = white) => ({ [FILE]: pictureFile(width, height, color) });
/** Puts the picture in the window at its own size, corner on corner. */
const still = (app) => { app.zoomMode = "custom"; app.zoom = 1; app.pan = { x: 0, y: 0 }; };
const painting = async (screen, tool) => { await screen.run("photos.workspace.set", { workspace: "paint" }); await screen.run("photos.tool.set", { tool }); still(screen.app); };

test("without a picture nothing can be adjusted, turned or cleared, and the empty tab stays unchanged", async () => {
  const screen = await photosApp();
  try {
    for (const [id, input] of [["photos.adjustment.set", { property: "blur", value: 5 }], ["photos.adjustments.reset", { document: screen.doc() }], ["photos.transform", { kind: "flipX" }], ["photos.paint.clear", { document: screen.doc() }]])
      await assert.rejects(screen.run(id, input), { code: "CONTROL_NOT_ACTIONABLE" }, id);
    assert.deepEqual([screen.app.currentTab.dirty, screen.app.history.canUndo], [false, false]);
  } finally { screen.close(); }
});

test("a command that changes nothing leaves the picture saved and adds no undo step", async () => {
  const screen = await photosApp({ files: files(), open: FILE });
  try {
    await screen.run("photos.adjustments.reset", { document: screen.doc() });
    await screen.run("photos.adjustment.set", { property: "brightness", value: 100 });
    assert.equal((await screen.run("photos.paint.clear", { document: screen.doc() })).result.cleared, false);
    await assert.rejects(screen.run("photos.transform", { kind: "rotation" }), { code: "INVALID_COMMAND_INPUT" });
    await painting(screen, "eraser");
    await screen.drag([2, 2], [20, 10]);
    assert.deepEqual([screen.app.currentTab.dirty, screen.app.history.canUndo], [false, false]);
  } finally { screen.close(); }
});

test("an adjustment made just before a turn or a crop is its own undo step, in its own order", async () => {
  const screen = await photosApp({ files: files(), open: FILE });
  const { app, run } = screen;
  try {
    await run("photos.adjustment.set", { property: "brightness", value: 150 });
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await run("photos.undo");
    assert.deepEqual([app.rotation, app.adjustments.brightness], [0, 150]);
    await run("photos.crop.select", { x: 0, y: 0, width: 10, height: 10 });
    await run("photos.crop.apply");
    await run("photos.undo");
    assert.deepEqual([app.documentSize().width, app.adjustments.brightness], [40, 150]);
    await run("photos.undo");
    assert.equal(app.adjustments.brightness, 100);
  } finally { screen.close(); }
});

test("an area dragged from beside the picture is only what it covers", () => {
  const bounds = { width: 100, height: 80 };
  assert.deepEqual(normalizedRect({ x: -50, y: -20 }, { x: 50, y: 30 }, bounds), { x: 0, y: 0, width: 50, height: 30 });
  assert.deepEqual(normalizedRect({ x: 150, y: 90 }, { x: 60, y: 30 }, bounds), { x: 60, y: 30, width: 40, height: 50 });
});

test("Pick color takes the colour under the pointer on a turned picture, and none beside it", async () => {
  // Left half red, right half blue; a quarter turn to the right brings red to the top.
  const screen = await photosApp({ files: files(40, 20, (x) => (x < 20 ? [255, 0, 0, 255] : [0, 0, 255, 255])), open: FILE });
  const { app, run } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await painting(screen, "eyedropper");
    for (const [point, color] of [[[10, 5], "#ff0000"], [[10, 35], "#0000ff"], [[35, 35], "#0000ff"]]) {
      await screen.drag(point, point);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(app.primaryColor, color, String(point));
    }
  } finally { screen.close(); }
});

test("a click with the brush leaves a dot, as one undo step", async () => {
  const screen = await photosApp({ files: files(), open: FILE });
  const { app, run } = screen;
  try {
    await run("photos.brush.set", { primaryColor: "#ff0000", strokeWidth: 6 });
    await painting(screen, "brush");
    for (const [type, fns] of [...app.stage.listeners].filter(([name]) => ["pointerdown", "pointerup"].includes(name))) for (const fn of fns) await fn({ clientX: 10, clientY: 10, pointerId: 1, button: 0, type });
    assert.deepEqual(app.flattenCanvas().pixel(10, 10), [255, 0, 0, 255]);
    assert.equal(app.history.undoEntries.length, 1);
    assert.equal(app.isPainted(), true);
  } finally { screen.close(); }
});

test("added text has the size of the brush and stands upright on a turned picture", async () => {
  const screen = await photosApp({ files: files(200, 100), open: FILE });
  const { app, run } = screen;
  try {
    app.promptDialog = async () => "Hello";
    await run("photos.brush.set", { primaryColor: "#ff0000", strokeWidth: 10 });
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await painting(screen, "text");
    const fonts = [];
    const { getContext } = Object.getPrototypeOf(app.createCanvas(1, 1));
    app.ensurePaintCanvas();
    const context = getContext.call(app.paintCanvas), fill = context.fillText;
    context.fillText = function fillText(...how) { fonts.push(this.font); return fill.apply(this, how); };
    await app.addText(app.sourcePoint({ x: 5, y: 60 }));
    assert.match(fonts[0], /^30px [^(]+$/u, "a canvas ignores a font with a CSS variable in it");
    const shown = app.flattenCanvas(), red = [];
    for (let y = 0; y < shown.height; y += 1) for (let x = 0; x < shown.width; x += 1) if (shown.pixel(x, y)[1] === 0) red.push([x, y]);
    const span = (i) => Math.max(...red.map((p) => p[i])) - Math.min(...red.map((p) => p[i])) + 1;
    assert.ok(span(0) > 80 && span(1) < 30, `the line runs from left to right: ${span(0)}x${span(1)}`);
  } finally { screen.close(); }
});

test("the zoom buttons and the Assistant zoom about the middle, as the keys do", async () => {
  const screen = await photosApp({ files: files(400, 200), open: FILE });
  const { app, run } = screen;
  try {
    app.viewport = { width: 200, height: 100, ratio: 1 };
    still(app);
    const middle = () => { const { scale, x, y } = app.currentTransform(); return [(100 - x) / scale, (50 - y) / scale].map(Math.round); };
    assert.deepEqual(middle(), [100, 50]);
    await run("photos.zoom.set", { mode: "custom", factor: 2 });
    assert.deepEqual(middle(), [100, 50]);
    await run("photos.zoom.set", app.zoomStep(1.2));
    assert.deepEqual(middle(), [100, 50]);
  } finally { screen.close(); }
});

test("an export over the open file is a save: the next save sees no foreign change", async () => {
  const screen = await photosApp({ files: files(), open: FILE });
  const { app, run } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await assert.rejects(run("photos.export", { filePath: FILE }), { code: "FILE_EXISTS" });
    await run("photos.export", { filePath: FILE, replace: true, document: screen.doc() });
    assert.equal(app.currentTab.dirty, false);
    assert.equal(app.model.getState().isDirty, false);
    await run("photos.transform", { kind: "flipX" });
    await run("photos.save");
    assert.equal(app.currentTab.dirty, false);
  } finally { screen.close(); }
});

test("choosing a crop can be given up before anything is marked", async () => {
  const screen = await photosApp({ files: files(), open: FILE });
  try {
    await screen.run("photos.crop.select");
    await screen.run("photos.selection.cancel");
    assert.equal(screen.app.model.cropping, false);
  } finally { screen.close(); }
});
