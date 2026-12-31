// Spec: docs/usage.md "Formats". Every written file is decoded by another program (ffmpeg).
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";
import { pictureKind } from "../../system-ui-server/tests/helpers/software-canvas.js";
import { adjustPixels } from "../src/client/PhotoEditorModel.js";
import { sniffType } from "../src/client/PhotoFormats.js";

const A = "/home/u/Pictures/a.png", OUT = "/home/u/Pictures/out";
// Red on the left, half-clear green on the right.
const two = pictureFile(16, 8, (x) => (x < 8 ? [200, 0, 0, 255] : [0, 200, 0, 128]));
const near = (actual, expected, room, words) => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) <= room), `${words}: ${actual} is not ${expected}`);

for (const [ending, kind, room, right] of [[".png", "png", 2, [0, 100, 0, 128]], [".webp", "webp", 2, [0, 100, 0, 128]], [".bmp", "bmp", 2, [127, 177, 127, 255]], [".jpg", "jpeg", 12, [127, 177, 127, 255]], [".jpeg", "jpeg", 12, [127, 177, 127, 255]]]) {
  test(`an export named ${ending} is a real file of that kind, with the edited pixels`, { timeout: 60_000 }, async () => {
    const screen = await photosApp({ files: { [A]: two }, open: A, pick: () => `${OUT}${ending}` });
    await screen.run("photos.adjustment.set", { property: "brightness", value: 50 });
    await screen.app.exportAs();
    assert.deepEqual(screen.alerts, []);
    assert.equal(pictureKind(screen.disk.get(`${OUT}${ending}`)), kind);
    near(screen.pixel(`${OUT}${ending}`, 3, 4), [100, 0, 0, 255], room, ending);
    near(screen.pixel(`${OUT}${ending}`, 12, 4), right, room, ending);
    assert.equal(screen.app.currentTab.dirty, true, "an export is not a save");
    assert.equal(screen.toasts.length, 1);
    screen.close();
  });
}

test("a name Photos can't write is refused and nothing is written", { timeout: 60_000 }, async () => {
  for (const ending of [".gif", ".svg", ".avif", ""]) {
    const screen = await photosApp({ files: { [A]: two }, open: A, pick: () => `${OUT}${ending}` });
    await screen.app.exportAs();
    assert.match(screen.alerts[0], /can't write this kind/u);
    await assert.rejects(screen.run("photos.export", { filePath: `${OUT}${ending}` }), { code: "FORMAT_NOT_WRITABLE" });
    assert.equal(screen.disk.size, 1);
    screen.close();
  }
});

test("an engine that hands back another kind of picture is caught", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: two }, open: A });
  const create = screen.app.createCanvas;
  screen.app.createCanvas = (w, h) => { const canvas = create(w, h), real = canvas.toBlob; canvas.toBlob = (done) => real.call(canvas, done, "image/png"); return canvas; };
  await screen.run("photos.transform", { kind: "flipX" });
  await assert.rejects(screen.run("photos.export", { filePath: `${OUT}.webp` }), { code: "FORMAT_NOT_WRITABLE" });
  assert.equal(screen.disk.size, 1);
  screen.close();
});

test("an edited GIF is offered as a new file and stays as it is", { timeout: 60_000 }, async () => {
  const gif = Buffer.from("GIF89a and its moving pictures"), path = "/home/u/Pictures/moving.gif";
  const screen = await photosApp({ files: { [path]: gif }, answer: () => "save-as", pick: (_mode, options) => `/home/u/Pictures/${options.suggestedName}` });
  screen.app.decodePicture = async () => screen.app.createCanvas(4, 4);
  await screen.app.loadFile(path); await screen.app.editorReady;
  await screen.run("photos.transform", { kind: "flipX" });
  await screen.app.saveActiveFile();
  assert.ok(screen.disk.get(path).equals(gif));
  assert.equal(pictureKind(screen.disk.get("/home/u/Pictures/moving.png")), "png");
  screen.close();
});

test("the export command without a place makes a new file in Pictures and never replaces one", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: two, "/home/u/Pictures/a-edited.png": "mine" }, open: A });
  const { result } = await screen.run("photos.export");
  assert.equal(result.filePath, "/home/u/Pictures/a-edited (2).png");
  assert.equal(screen.disk.get("/home/u/Pictures/a-edited.png").toString(), "mine");
  screen.close();
});

test("adjustments change the pixels as the CSS filters do", { timeout: 60_000 }, () => {
  const one = (adjustments, rgba) => { const image = { width: 1, height: 1, data: new Uint8ClampedArray(rgba) }; adjustPixels(image, adjustments); return [...image.data]; };
  near(one({ grayscale: 100 }, [255, 0, 0, 255]), [54, 54, 54, 255], 1, "grayscale");
  near(one({ contrast: 200 }, [100, 128, 200, 255]), [73, 129, 255, 255], 1, "contrast");
  near(one({ sepia: 100 }, [100, 100, 100, 255]), [135, 120, 94, 255], 1, "sepia");
  near(one({ hue: 180 }, [255, 0, 0, 255]), [0, 109, 109, 255], 1, "hue");
  near(one({ saturation: 0 }, [0, 255, 0, 255]), [182, 182, 182, 255], 1, "saturation");
  const flat = { width: 9, height: 9, data: new Uint8ClampedArray(9 * 9 * 4).fill(200) };
  adjustPixels(flat, { blur: 4 });
  assert.ok(flat.data.every((v) => Math.abs(v - 200) <= 3), "a blur leaves an even picture and its borders alone");
  const edge = { width: 20, height: 1, data: new Uint8ClampedArray(80).map((_, i) => (i % 4 === 3 || i >= 40 ? 255 : 0)) };
  adjustPixels(edge, { blur: 3 });
  assert.ok(edge.data[36] > 60 && edge.data[36] < 140, "an edge becomes soft");
});

test("the bytes say what a picture is, whatever it is called", { timeout: 60_000 }, () => {
  assert.equal(sniffType(pictureFile(2, 2, plain(1, 2, 3, 255), "image/jpeg")), "image/jpeg");
  assert.equal(sniffType(new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="x">')), "image/svg+xml");
  assert.equal(sniffType(new TextEncoder().encode("hello")), null);
});
