import test from "node:test";
import assert from "node:assert/strict";
import { adjustmentFilter, BoundedPhotoHistory, fitTransform, floodFill, normalizedRect, viewportToDocument } from "../src/client/PhotoEditorModel.js";

test("photo viewport fits, fills and reverses coordinates deterministically", () => {
  assert.deepEqual(fitTransform(1000, 800, 400, 200), { scale: 2.5, x: 0, y: 150 });
  assert.deepEqual(fitTransform(1000, 800, 400, 200, "fill"), { scale: 4, x: -300, y: 0 });
  assert.deepEqual(viewportToDocument({ x: 500, y: 400 }, { scale: 2.5, x: 0, y: 150 }), { x: 200, y: 100 });
});

test("photo selection rectangles normalize and clamp to document bounds", () => {
  assert.deepEqual(normalizedRect({ x: 90, y: 80 }, { x: 10, y: 20 }, { width: 100, height: 100 }), { x: 10, y: 20, width: 80, height: 60 });
  assert.deepEqual(normalizedRect({ x: -10, y: -20 }, { x: 150, y: 120 }, { width: 100, height: 100 }), { x: 0, y: 0, width: 100, height: 100 });
});

test("photo adjustment filters are clamped and deterministic", () => {
  assert.equal(adjustmentFilter({ brightness: 999, contrast: -1, saturation: 125, grayscale: 20, sepia: 5, blur: 30, hue: -90 }), "brightness(200%) contrast(0%) saturate(125%) grayscale(20%) sepia(5%) blur(20px) hue-rotate(-90deg)");
});

test("photo history enforces entry and byte limits without breaking redo", () => {
  let value = 0;
  const history = new BoundedPhotoHistory({ entryLimit: 2, byteLimit: 10 });
  for (let next = 1; next <= 3; next += 1) {
    const previous = value; value = next;
    history.push({ bytes: 6, undo: () => { value = previous; }, redo: () => { value = next; } });
  }
  assert.equal(history.undoEntries.length, 1);
  assert.equal(history.undo(), true); assert.equal(value, 2);
  assert.equal(history.redo(), true); assert.equal(value, 3);
});

test("paint flood fill changes one connected region only", () => {
  const image = { width: 3, height: 1, data: new Uint8ClampedArray([255,0,0,255,255,0,0,255,0,0,255,255]) };
  floodFill(image, 0, 0, [0,255,0,255]);
  assert.deepEqual([...image.data], [0,255,0,255,0,255,0,255,0,0,255,255]);
});

test("Photos avoids interactive full-image serialization and unbounded animation", async () => {
  const source = await import("node:fs/promises").then(fs => fs.readFile(new URL("../src/client/components/OsPhotosApp.js", import.meta.url), "utf8"));
  assert.doesNotMatch(source, /toDataURL/);
  assert.doesNotMatch(source, /setInterval/);
  const formats = await import("node:fs/promises").then(fs => fs.readFile(new URL("../src/client/PhotoFormats.js", import.meta.url), "utf8"));
  assert.doesNotMatch(formats, /toDataURL/);
  assert.match(formats, /toBlob/);
  assert.match(source, /requestAnimationFrame/);
  assert.match(source, /BoundedPhotoHistory/);
  assert.match(source, /canvas\.style\.filter/);
});
