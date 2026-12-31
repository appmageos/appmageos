// Pictures in a drawing: put in from a file or the clipboard, kept inside the drawing's own file, moved
// and sized like any shape, and in every export. A drawing could only hold shapes and text before.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "@appmage/app-sdk";
import { drawnApp, click } from "./helpers/draw-screen.js";
import { SoftwareCanvas, encodePicture, decodePicture } from "../../system-ui-server/tests/helpers/software-canvas.js";
import { DrawPictures, MAX_DRAWING_CHARS } from "../src/client/DrawPictures.js";

// Files are read over HTTP or the native bridge first; here only the file service exists.
OsAppShellBase.prototype.readDocumentFile = async function read(filePath, encoding = "utf8") { return (await this.rpc("FileManagerRpc.readFile", { filePath, encoding })).content; };

const TEAL = [0, 128, 128, 255];
function picture(width, height, type = "image/png") {
  const canvas = new SoftwareCanvas(width, height), ctx = canvas.getContext("2d");
  ctx.fillStyle = "#008080"; ctx.fillRect(0, 0, width, height);
  return Buffer.from(encodePicture(canvas, type)[0]);
}
/** What the browser's image element does, through ffmpeg. */
DrawPictures.prototype.decode = async (src) => decodePicture(Buffer.from(src.split(",")[1], "base64"));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const png = picture(40, 20);

test("Insert picture puts the file in the middle of the view, selected, as one undo step", { timeout: 60_000 }, async () => {
  const { app, button, alerts } = await drawnApp({ files: { "/home/u/a.png": png }, pick: () => "/home/u/a.png" });
  await click(button("Insert picture"));
  await settle(); await settle();
  assert.deepEqual(alerts, []);
  const [el] = app.model.elements;
  assert.deepEqual([el.type, el.x, el.y, el.w, el.h], ["image", 80, 65, 40, 20]);
  assert.equal(app.model.selectedElementId, el.id);
  assert.equal(app.activeTool, "select");
  await app.pictures.ready(app.model.elements);
  app.redraw();
  assert.deepEqual(app.canvas.pixel(100, 75), TEAL);
  app.model.undo();
  assert.equal(app.model.elementCount, 0);
});

test("a picture lives in the drawing's file: it opens again and is in the exported PNG", { timeout: 60_000 }, async () => {
  const first = await drawnApp({ files: { "/home/u/a.png": png } });
  await first.app.applicationContract.execute("draw.picture.insert", { filePath: "/home/u/a.png", x: 10, y: 10 });
  const second = await drawnApp({ files: { "/home/u/d.excalidraw": first.app.model.serialize() } });
  await second.app.loadFile("/home/u/d.excalidraw");
  assert.equal(second.app.model.elements[0].src, `data:image/png;base64,${png.toString("base64")}`, "kept byte for byte");
  const { bytes } = await second.app.exportBytes("png");
  const out = decodePicture(Buffer.from(bytes)), i = (Math.floor(out.height / 2) * out.width + Math.floor(out.width / 2)) * 4;
  assert.deepEqual([...out.data.subarray(i, i + 4)], TEAL);
});

test("a large picture is scaled down, and a camera's JPEG is painted anew without its details", { timeout: 60_000 }, async () => {
  const { app } = await drawnApp();
  const large = await app.pictures.prepare(picture(2400, 30));
  assert.deepEqual([large.width, large.height], [2000, 25]);
  const jpeg = picture(40, 20, "image/jpeg");
  const made = await app.pictures.prepare(jpeg);
  assert.match(made.src, /^data:image\/jpeg;base64,/u);
});

test("what is no picture, too large or unreadable is told in plain words and changes nothing", { timeout: 60_000 }, async () => {
  const { app, alerts } = await drawnApp({ files: { "/home/u/a.png": "not a picture" }, pick: () => "/home/u/a.png" });
  await app.choosePicture();
  assert.match(alerts[0], /can't show this picture/u);
  const src = `data:image/png;base64,${"A".repeat(MAX_DRAWING_CHARS / 2)}`;
  app.model.addElement({ type: "image", x: 0, y: 0, w: 1, h: 1, src });
  assert.throws(() => app.model.addElement({ type: "image", x: 0, y: 0, w: 1, h: 1, src }), { code: "DRAWING_TOO_LARGE" });
  assert.equal(app.model.elementCount, 1);
  const denied = await drawnApp({ files: { "/home/u/a.png": png }, pick: () => "/home/u/a.png", fail: (method) => (method === "readFile" ? Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }) : null) });
  await denied.app.choosePicture();
  assert.equal(denied.alerts.length, 1);
  assert.doesNotMatch(denied.alerts[0], /EACCES/u);
  assert.equal(denied.app.model.elementCount, 0);
});

test("a file can't make Draw load a picture from an address", async () => {
  const { app } = await drawnApp();
  let asked = 0;
  app.pictures.decode = async () => { asked += 1; return null; };
  app.model.load({ elements: [{ type: "image", x: 0, y: 0, w: 9, h: 9, src: "https://example.org/a.png" }, { type: "image", x: 0, y: 0, w: 9, h: 9, src: "data:image/svg+xml;base64,AAAA" }] });
  app.redraw();
  await app.pictures.ready(app.model.elements);
  assert.equal(asked, 0);
});

test("the Assistant sees a picture without its data", async () => {
  const { app } = await drawnApp({ files: { "/home/u/a.png": png } });
  const { result } = await app.applicationContract.execute("draw.picture.insert", { filePath: "/home/u/a.png" });
  assert.equal(result.element.src, undefined);
  assert.equal(app.model.listElements().elements[0].src, undefined);
  assert.match(app.model.listElements().elements[0].picture, /^image\/png/u);
});

test("Copy and Paste carry a shape to another drawing, and paste a picture or text", { timeout: 60_000 }, async () => {
  let held = {};
  const clipboard = (method, params) => { if (method === "ClipboardRpc.write") { held = { ok: true, kind: "text", text: params.text }; return { ok: true }; } return method === "ClipboardRpc.read" ? held : undefined; };
  const { app, press, alerts } = await drawnApp({ files: { "/home/u/Pictures/Clipboard/c.png": png } });
  const files = app.rpc;
  app.rpc = async (method, params) => clipboard(method, params) ?? files(method, params);
  const { element } = app.model.addElement({ type: "rect", x: 5, y: 5, w: 10, h: 10, fill: "#ff0000" });
  app.model.selectElement({ elementId: element.id });
  await press("Ctrl+c");
  app.newUntitledTab();
  await press("Ctrl+v");
  assert.deepEqual(app.model.elements.map(({ type, x, w, fill }) => [type, x, w, fill]), [["rect", 25, 10, "#ff0000"]]);
  assert.notEqual(app.model.elements[0].id, element.id);
  held = { ok: true, kind: "image", path: "/home/u/Pictures/Clipboard/c.png" };
  await press("Ctrl+v");
  held = { ok: true, kind: "text", text: "Hello" };
  await press("Ctrl+v");
  assert.deepEqual(app.model.elements.map((el) => el.type), ["rect", "image", "text"]);
  held = { ok: true, kind: "empty", text: "" };
  await press("Ctrl+v");
  assert.match(alerts[0], /no shape, picture or text/u);
  // The Assistant's way: the same clipboard, and the same refusal.
  const run = (id, input = {}) => app.applicationContract.execute(id, input);
  await assert.rejects(run("draw.paste"), { code: "NOTHING_TO_PASTE" });
  await assert.rejects(run("draw.element.copy", { elementId: "gone" }));
  assert.equal((await run("draw.element.copy", { elementId: app.model.elements[0].id })).result.copied, true);
  assert.deepEqual((await run("draw.paste")).result.elements.map(({ type, x }) => [type, x]), [["rect", 45]]);
});

test("an Excalidraw file's pictures are converted too", async () => {
  const src = `data:image/png;base64,${png.toString("base64")}`;
  const image = (fileId, more = {}) => ({ id: fileId, type: "image", x: 1, y: 2, width: 30, height: 15, angle: 0, opacity: 100, fileId, ...more });
  const file = JSON.stringify({ type: "excalidraw", version: 2, elements: [image("a"), image("missing"), image("a", { id: "turned", angle: 1 })], files: { a: { dataURL: src } }, appState: {} });
  const { app, alerts } = await drawnApp({ files: { "/home/u/x.excalidraw": file } });
  await app.loadFile("/home/u/x.excalidraw");
  assert.deepEqual(app.model.elements.map(({ type, x, y, w, h }) => [type, x, y, w, h]), [["image", 1, 2, 30, 15]]);
  assert.match(alerts[0], /2 × image/u);
  app.setTool("select");
  assert.equal(app.currentTab.dirty, true, "the copy stays unsaved until it is saved");
});

test("a tab too large for the page's storage does not keep the others from being remembered", async () => {
  const { app } = await drawnApp();
  const before = globalThis.localStorage, stored = new Map();
  globalThis.localStorage = { setItem: (key, value) => { if (value.length > 5_000_000) throw new Error("QuotaExceededError"); stored.set(key, value); }, getItem: () => null };
  try {
    app.documentTabs = [{ id: "a", path: null, title: "big", content: "x".repeat(9_000_000), originalContent: "" }, { id: "b", path: "/home/u/d.excalidraw", title: "d", content: "y".repeat(9_000_000), originalContent: "" }, { id: "c", path: null, title: "small", content: "z", originalContent: "" }];
    app.activeTabId = "b";
    app.persistTabsState();
  } finally { globalThis.localStorage = before; }
  const state = JSON.parse([...stored.values()][0]);
  assert.deepEqual(state.tabs.map((tab) => [tab.title, tab.content]), [["d", undefined], ["small", "z"]]);
  assert.equal(state.activeIndex, 0);
});
