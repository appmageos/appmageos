// An export is the whole drawing as a real file: the pixels of the written file are decoded and
// checked. It used to be a snapshot of the window: only the part in view, at the current zoom, with
// the grid, on nothing (white pen on a white page), into the Downloads folder without a word.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp, click } from "./helpers/draw-screen.js";
import { decodePicture, pictureKind } from "../../system-ui-server/tests/helpers/software-canvas.js";
import { DEFAULT_BACKGROUND } from "../src/client/DrawingRenderer.js";

const BACKGROUND = [0x12, 0x12, 0x14, 255];
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
const has = (picture, color) => { for (let i = 0; i < picture.data.length; i += 4) if (near([...picture.data.subarray(i, i + 4)], color)) return true; return false; };
const solid = (x, y, color) => ({ type: "rect", x, y, w: 40, h: 40, color, fill: color, width: 2 });

test("the PNG holds everything drawn, in and out of view, on the drawing's background", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement(solid(10, 10, "#ff0000"));
  app.model.addElement(solid(-900, 700, "#00ff00")); // far outside the 200 x 150 window
  app.model.setZoom({ mode: "factor", factor: 0.5 });
  app.model.setPan({ panX: 5000, panY: 5000 });
  const result = await app.exportPng({ filePath: "/home/u/out.png" });
  const bytes = disk.get("/home/u/out.png");
  assert.equal(pictureKind(bytes), "png");
  const picture = decodePicture(bytes);
  // 950 + the pen's width + a margin of 20 on each side: the drawing's own size, not the window's.
  assert.deepEqual([picture.width, picture.height], [992, 772]);
  assert.deepEqual([result.width, result.height], [992, 772]);
  assert.deepEqual(picture.pixel(0, 0), BACKGROUND);
  assert.deepEqual(picture.pixel(951, 41), [255, 0, 0, 255], "the red square is where it was drawn");
  assert.deepEqual(picture.pixel(41, 731), [0, 255, 0, 255], "and the green one, 910 to its left");
  assert.equal(has(picture, [0x33, 0x33, 0x38, 255]), false, "no grid dots");
});

test("the selection frame is not exported", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp();
  app.newUntitledTab();
  const { element } = app.model.addElement(solid(0, 0, "#ff0000"));
  app.model.selectElement({ elementId: element.id });
  await app.exportPng({ filePath: "/home/u/out.png" });
  assert.equal(has(decodePicture(disk.get("/home/u/out.png")), [0x66, 0xaa, 0xff, 255]), false);
});

test("the eraser takes away the drawing, not the background", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement(solid(0, 0, "#ff0000"));
  app.model.addElement({ type: "eraser", points: [{ x: 20, y: -10 }, { x: 20, y: 50 }], width: 10 });
  await app.exportPng({ filePath: "/home/u/out.png" });
  const picture = decodePicture(disk.get("/home/u/out.png"));
  assert.deepEqual(picture.pixel(41, 41), BACKGROUND);
  assert.deepEqual(picture.pixel(26, 41), [255, 0, 0, 255]);
});

test("an arrow keeps its own colour and width when the pen changes afterwards", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement({ type: "arrow", x1: 0, y1: 0, x2: 100, y2: 0, color: "#ff0000", width: 4 });
  app.model.setStyle({ strokeColor: "#0000ff", strokeWidth: 40 });
  await app.exportPng({ filePath: "/home/u/out.png" });
  const picture = decodePicture(disk.get("/home/u/out.png"));
  assert.equal(has(picture, [0, 0, 255, 255]), false, "the head is not painted in the current colour");
  assert.equal(has(picture, [255, 0, 0, 255]), true);
});

test("the background is part of the drawing: one undo step, in the file, in the export", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp();
  const tab = app.newUntitledTab();
  app.model.addElement(solid(0, 0, "#ff0000"));
  await app.applicationContract.execute("draw.background.set", { color: "#ffffff" });
  assert.equal(tab.dirty, true);
  assert.equal(JSON.parse(app.serializeEditorState()).background, "#ffffff");
  await app.exportPng({ filePath: "/home/u/out.png" });
  assert.deepEqual(decodePicture(disk.get("/home/u/out.png")).pixel(0, 0), [255, 255, 255, 255]);
  app.model.undo();
  assert.equal(app.model.background, DEFAULT_BACKGROUND);
  assert.equal(app.model.elementCount, 1);
  await assert.rejects(app.applicationContract.execute("draw.background.set", { color: "url(x)" }), { code: "INVALID_COMMAND_INPUT" });
});

test("the button asks where, writes there and says so", { timeout: 60_000 }, async () => {
  const { app, button, picks, toasts, disk } = await drawnApp({ pick: () => "/home/u/Pictures/plan.png" });
  Object.assign(app.newUntitledTab(), { title: "plan.excalidraw" });
  app.model.addElement(solid(0, 0, "#ff0000"));
  await click(button("Export PNG"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(picks.length, 1);
  assert.equal(picks[0].mode, "save-file");
  assert.equal(picks[0].options.suggestedName, "plan.png");
  assert.equal(picks[0].options.defaultExtension, ".png");
  assert.equal(pictureKind(disk.get("/home/u/Pictures/plan.png")), "png");
  assert.deepEqual(toasts, ["Exported to /home/u/Pictures/plan.png"]);
});

test("Cancel writes nothing and claims nothing; an empty drawing says so", { timeout: 60_000 }, async () => {
  const { app, disk, toasts, alerts, picks } = await drawnApp({ pick: () => null });
  app.newUntitledTab();
  await app.exportAs("png");
  assert.match(alerts[0], /nothing to export/u);
  assert.equal(picks.length, 0);
  app.model.addElement(solid(0, 0, "#ff0000"));
  assert.equal(await app.exportAs("png"), null);
  assert.equal(disk.size, 0);
  assert.equal(toasts.length, 0);
});

for (const [code, words] of [["ENOSPC", /no space left/u], ["EACCES", /permission/u]]) test(`an export that fails (${code}) says why in plain words`, async () => {
  const { app, alerts, toasts } = await drawnApp({ pick: () => "/home/u/a.png", fail: (method) => (method === "writeFileVerified" ? Object.assign(new Error(`${code}: open '/home/u/.a.tmp'`), { code }) : null) });
  app.newUntitledTab();
  app.model.addElement(solid(0, 0, "#ff0000"));
  assert.equal(await app.exportAs("png"), null);
  assert.equal(toasts.length, 0);
  assert.match(alerts[0], words);
  assert.doesNotMatch(alerts[0], /tmp|E[A-Z]{3,}/u);
});

test("the Assistant's export without a path takes a free name and says where; a wrong ending is refused", { timeout: 60_000 }, async () => {
  const { app, disk } = await drawnApp({ files: { "/home/u/Pictures/plan.png": "keep me" } });
  Object.assign(app.newUntitledTab(), { title: "plan.excalidraw" });
  app.model.addElement(solid(0, 0, "#ff0000"));
  const { result } = await app.applicationContract.execute("draw.export.png", {});
  assert.equal(result.filePath, "/home/u/Pictures/plan (2).png");
  assert.equal(disk.get("/home/u/Pictures/plan.png").toString(), "keep me");
  await assert.rejects(app.applicationContract.execute("draw.export.png", { filePath: "/home/u/plan.jpg" }), { code: "INVALID_PATH" });
  const json = await app.applicationContract.execute("draw.export.json", { filePath: "/home/u/copy.excalidraw" });
  assert.equal(json.result.exported, true);
  assert.equal(JSON.parse(disk.get("/home/u/copy.excalidraw").toString()).elements.length, 1);
});

test("a very wide drawing is scaled to fit, and the result says so", { timeout: 60_000 }, async () => {
  const { app } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement({ type: "line", x1: 0, y1: 0, x2: 40000, y2: 0, color: "#ff0000", width: 40 });
  const { bytes, scale, width } = await app.exportBytes("png");
  assert.ok(bytes.length && scale < 1 && width <= 16000);
});

test("Print shows the exported picture, not an empty canvas", { timeout: 60_000 }, async () => {
  const { app } = await drawnApp();
  app.newUntitledTab();
  app.model.addElement(solid(0, 0, "#ff0000"));
  let printed = null;
  app._printPreview = (page) => { printed = page.children[0].src; };
  const saved = { document: globalThis.document, FileReader: globalThis.FileReader };
  globalThis.document = { createElement: () => ({ children: [], append(node) { this.children.push(node); } }) };
  globalThis.FileReader = class { async readAsDataURL(blob) { this.result = `data:;base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`; this.onload(); } };
  try { await app.printDrawing(); } finally { Object.assign(globalThis, saved); }
  assert.deepEqual(decodePicture(Buffer.from(printed.split(",")[1], "base64")).pixel(41, 41), [255, 0, 0, 255]);
});

test("the window title names Draw", { timeout: 60_000 }, async () => {
  const { app } = await drawnApp();
  app.newUntitledTab();
  assert.match(app.shownTitle, /— Draw$/u);
});
