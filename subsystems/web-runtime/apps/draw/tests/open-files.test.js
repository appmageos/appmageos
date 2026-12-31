// Draw opens what it can read and refuses the rest. Any JSON used to open as an empty page, and so
// did real Excalidraw files; Save then wrote the empty page over them.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";
import { readDrawing } from "../src/client/DrawingFormat.js";
import { MAX_ELEMENTS } from "../src/client/DrawModel.js";
import { OsAppShellBase } from "@appmage/app-sdk";

const legacy = JSON.stringify({ elements: [{ id: "a", type: "rect", x: 1, y: 2, w: 3, h: 4 }] });
const shape = (type, extra = {}) => ({ id: type, type, x: 100, y: 50, width: 80, height: 40, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", strokeWidth: 2, strokeStyle: "solid", opacity: 100, isDeleted: false, ...extra });
const excalidraw = JSON.stringify({ type: "excalidraw", version: 2, source: "https://excalidraw.com", appState: { viewBackgroundColor: "#ffffff" }, files: {}, elements: [
  shape("rectangle", { backgroundColor: "#ffc9c9" }), shape("diamond"), shape("ellipse"), shape("ellipse", { id: "round", height: 80 }), shape("rectangle", { id: "turned", angle: Math.PI / 2 }),
  shape("arrow", { points: [[0, 0], [30, 0], [30, 40]], endArrowhead: "arrow", startArrowhead: null }), shape("line", { points: [[0, 0], [10, 10]] }),
  shape("freedraw", { points: [[0, 0], [5, 5], [9, 2]] }), shape("text", { text: "two\nlines", fontSize: 20 }), shape("image"), shape("rectangle", { id: "gone", isDeleted: true }),
] });

// readDocumentFile reads over HTTP or the native bridge first; here only the file service exists.
OsAppShellBase.prototype.readDocumentFile = async function read(filePath, encoding = "utf8") { return (await this.rpc("FileManagerRpc.readFile", { filePath, encoding })).content; };

test("our own drawing opens in place, older files without a header too", async () => {
  const { app } = await drawnApp({ files: { "/home/u/old.excalidraw": legacy } });
  const tab = await app.loadFile("/home/u/old.excalidraw");
  assert.equal(tab.path, "/home/u/old.excalidraw");
  assert.equal(tab.dirty, false);
  assert.equal(app.model.elementCount, 1);
  const saved = JSON.parse(app.serializeEditorState());
  assert.equal(saved.type, "appmage-draw");
  assert.equal(readDrawing(JSON.stringify(saved)).kind, "draw");
});

for (const [what, content] of [["an unrelated JSON", '{"name":"my-app","version":"1.0.0"}'], ["JSON with other elements", '{"elements":[{"type":"button"}]}'], ["a list", "[1,2]"], ["broken JSON", '{"elements":[{"type":"rect"'], ["a shape library", '{"type":"excalidrawlib","version":2,"libraryItems":[]}']]) {
  test(`${what} is refused in plain words and stays as it was`, async () => {
    const { app, alerts, text } = await drawnApp({ files: { "/home/u/x.json": content } });
    app.newUntitledTab();
    assert.equal(await app.loadFile("/home/u/x.json"), null);
    assert.equal(app.documentTabs.length, 1, "no empty page for it");
    assert.match(alerts[0], /x\.json” is not a drawing/u);
    await assert.rejects(app.applicationContract.execute("draw.document.open", { path: "/home/u/x.json" }), { code: "DRAWING_UNREADABLE" });
    assert.equal(text("/home/u/x.json"), content);
  });
}

test("a drawing from a newer version says so", async () => {
  const { app, alerts } = await drawnApp({ files: { "/home/u/x.excalidraw": '{"type":"appmage-draw","version":2,"elements":[]}' } });
  await app.loadFile("/home/u/x.excalidraw");
  assert.match(alerts[0], /newer version/u);
});

test("an Excalidraw file opens as an unsaved copy with its shapes; saving never touches the original", async () => {
  const { app, alerts, picks, text } = await drawnApp({ files: { "/home/u/plan.excalidraw": excalidraw }, pick: () => "/home/u/plan copy.excalidraw" });
  const tab = await app.loadFile("/home/u/plan.excalidraw");
  assert.equal(tab.path, null);
  assert.equal(tab.dirty, true);
  assert.equal(app.model.background, "#ffffff");
  assert.deepEqual(app.model.elements.map((e) => e.type), ["rect", "polygon", "polygon", "circle", "polygon", "path", "arrow", "line", "path", "text"]);
  const [rect, diamond, , round, turned, , arrow] = app.model.elements;
  assert.deepEqual([rect.x, rect.y, rect.w, rect.h, rect.fill], [100, 50, 80, 40, "#ffc9c9"]);
  assert.deepEqual(diamond.points[0], { x: 140, y: 50 });
  assert.deepEqual([round.x, round.y, round.r], [140, 90, 40]);
  assert.deepEqual(turned.points.map((p) => [Math.round(p.x), Math.round(p.y)]), [[160, 30], [160, 110], [120, 110], [120, 30]], "turned about its middle");
  assert.deepEqual([arrow.x1, arrow.y1, arrow.x2, arrow.y2], [130, 50, 130, 90]);
  assert.match(alerts[0], /made by Excalidraw.*Not shown in the copy: 1 × image/u);
  assert.equal(await app.saveTab(tab), true);
  assert.equal(picks[0].mode, "save-file", "Save asks where");
  assert.equal(text("/home/u/plan.excalidraw"), excalidraw);
  assert.equal(JSON.parse(text("/home/u/plan copy.excalidraw")).elements.length, 10);
});

test("the Assistant is told it got a copy and what is missing", async () => {
  const { app } = await drawnApp({ files: { "/home/u/plan.excalidraw": excalidraw } });
  const { result } = await app.applicationContract.execute("draw.document.open", { path: "/home/u/plan.excalidraw" });
  assert.equal(result.importedCopy, true);
  assert.deepEqual(result.notShown, { image: 1 });
});

test("a tab whose file is no longer a drawing is not restored as an empty page", async () => {
  const { app } = await drawnApp({ files: { "/home/u/x.json": '{"name":"other"}' } });
  await assert.rejects(app.readDocumentFile("/home/u/x.json"), { code: "DRAWING_UNREADABLE" });
});

test("a drawing with more than a thousand shapes opens and saves whole", async () => {
  const elements = Array.from({ length: 1500 }, (_, i) => ({ id: `e${i}`, type: "rect", x: i, y: 0, w: 5, h: 5 }));
  const { app, text } = await drawnApp({ files: { "/home/u/big.excalidraw": JSON.stringify({ elements }) } });
  const tab = await app.loadFile("/home/u/big.excalidraw");
  assert.equal(app.model.elementCount, 1500);
  app.model.addElement({ type: "rect", x: 0, y: 0, w: 1, h: 1 });
  assert.equal(await app.saveTab(tab), true);
  assert.equal(JSON.parse(text("/home/u/big.excalidraw")).elements.length, 1501);
});

test("a full drawing says so when the person draws on", async () => {
  const { app, alerts } = await drawnApp();
  app.newUntitledTab(JSON.stringify({ elements: Array.from({ length: MAX_ELEMENTS }, (_, i) => ({ id: `e${i}`, type: "rect", x: i, y: 0, w: 5, h: 5 })) }));
  app.model.setTool("rect");
  app.startPoint = { x: 0, y: 0 };
  app._finishDraw({ x: 10, y: 10 });
  assert.equal(app.model.elementCount, MAX_ELEMENTS);
  assert.match(alerts[0], /full/u);
});
