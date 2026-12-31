// Cropping: "Select crop" stays in Edit, where Apply crop is, and works on a turned or very large
// picture. It used to go to Paint, Apply crop stayed off after a drag, and a turned picture could not be
// cropped at all, with the reason only in the log.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile } from "./helpers/photos-screen.js";

const FILE = "/home/u/Pictures/a.png", OUT = "/home/u/Pictures/out.png";
/** Left half red, right half blue; the lower quarter of each is green. */
const halves = pictureFile(40, 20, (x, y) => (y >= 15 ? [0, 255, 0, 255] : x < 20 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
const open = async () => {
  const screen = await photosApp({ files: { [FILE]: halves }, open: FILE });
  screen.app.viewport = { width: 40, height: 20, ratio: 1 };
  screen.app.model.setZoom("actual");
  screen.action = (label) => screen.made.find((node) => node.tagName === "BUTTON" && node.innerHTML.includes(label));
  return screen;
};
const click = async (button) => { for (const fn of button.listeners.get("click")) await fn({ type: "click", target: button, preventDefault() {}, stopPropagation() {} }); await new Promise((resolve) => setTimeout(resolve, 20)); };
const size = ({ app }) => app.documentSize();

test("Select crop stays in Edit; after a drag Apply crop can be used, and crops", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, drag, run, action, pixel, toasts } = screen;
  try {
    await click(action("Select crop"));
    assert.equal(app.workspace, "edit");
    assert.equal(app.tool, "brush", "the paint tool is still the one chosen before");
    assert.match(toasts[0], /Apply crop/u);
    assert.equal(action("Apply crop").getAttribute("aria-disabled"), "true");
    const at = app.currentTransform(), on = (x, y) => [at.x + x * at.scale, at.y + y * at.scale];
    await drag(on(20, 0), on(40, 10));
    assert.equal(action("Apply crop").getAttribute("aria-disabled"), "false");
    await click(action("Apply crop"));
    assert.deepEqual(size(screen), { width: 20, height: 10 });
    await run("photos.export", { filePath: OUT });
    assert.deepEqual(pixel(OUT, 1, 1), [0, 0, 255, 255]);
    await run("photos.undo");
    assert.deepEqual(size(screen), { width: 40, height: 20 });
  } finally { screen.close(); }
});

test("a turned picture is cropped as it is shown", { timeout: 60_000 }, async () => {
  const screen = await open(), { run, pixel } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });   // 20 wide, 40 high; green on the left, red above
    await run("photos.crop.select", { x: 0, y: 0, width: 10, height: 20 });
    await run("photos.crop.apply");
    assert.deepEqual(size(screen), { width: 10, height: 20 });
    await run("photos.export", { filePath: OUT });
    assert.deepEqual(pixel(OUT, 1, 5), [0, 255, 0, 255]);
    assert.deepEqual(pixel(OUT, 8, 5), [255, 0, 0, 255]);
    await run("photos.undo");
    assert.deepEqual(size(screen), { width: 20, height: 40 });
  } finally { screen.close(); }
});

test("on a turned picture a flip goes the way its button says", { timeout: 60_000 }, async () => {
  const screen = await open(), { run, pixel } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });   // green on the left, red above blue
    await run("photos.transform", { kind: "flipX" });
    await run("photos.export", { filePath: OUT });
    assert.deepEqual([pixel(OUT, 1, 1), pixel(OUT, 19, 1), pixel(OUT, 1, 39)], [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]]);
    await run("photos.crop.select", { x: 15, y: 0, width: 5, height: 5 });
    await run("photos.crop.apply");
    await run("photos.export", { filePath: OUT, replace: true, document: screen.doc() });
    assert.deepEqual(pixel(OUT, 1, 1), [0, 255, 0, 255]);
  } finally { screen.close(); }
});

test("an area outside the picture is refused, and a click marks nothing", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run, drag } = screen;
  try {
    await assert.rejects(run("photos.crop.select", { x: 30, y: 0, width: 20, height: 5 }), { code: "INVALID_COMMAND_INPUT" });
    await run("photos.crop.select");
    await drag([10, 10], [10, 10]);
    assert.equal(app.selection, null);
  } finally { screen.close(); }
});

test("Enter crops and Escape gives the choice up", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run, press } = screen;
  try {
    await run("photos.crop.select", { x: 0, y: 0, width: 8, height: 8 });
    await press("Escape");
    assert.equal(app.selection, null);
    assert.equal(app.model.cropping, false);
    await run("photos.crop.select", { x: 0, y: 0, width: 8, height: 8 });
    await press("Enter");
    assert.deepEqual(size(screen), { width: 8, height: 8 });
  } finally { screen.close(); }
});

test("a picture too large to paint on can be cropped", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run, drag, alerts } = screen;
  try {
    const real = app.source;
    app.source = { width: 6000, height: 4000 };
    await run("photos.crop.select");
    await drag([5, 5], [20, 15]);
    assert.ok(app.selection);
    assert.deepEqual(alerts, []);
    app.source = real;
  } finally { screen.close(); }
});
