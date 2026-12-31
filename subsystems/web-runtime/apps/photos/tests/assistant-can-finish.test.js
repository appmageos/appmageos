// What a person does in Photos with the pointer, a dialog or a tab, the Assistant does with a command, and it is
// told what the window shows.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";

const at = (name) => `/home/u/Pictures/${name}`, white = plain(255, 255, 255, 255), RED = [255, 0, 0, 255], WHITE = [255, 255, 255, 255];
const files = () => ({ [at("a.png")]: pictureFile(40, 20, white), [at("b.png")]: pictureFile(30, 30, plain(0, 0, 255, 255)), [at("broken.png")]: Buffer.from("no picture") });
async function start(options = {}) {
  const screen = await photosApp({ files: files(), open: at("a.png"), ...options }), { rpc } = screen.app;
  screen.app.rpc = async (method, params) => (method === "FileManagerRpc.listDirectory"
    ? { files: [...screen.disk.keys()].filter((file) => file.startsWith(`${params.directoryPath}/`)).map((file) => ({ name: file.split("/").at(-1), path: file, isDir: false })) }
    : rpc(method, params));
  return screen;
}
const picture = (screen) => screen.app.applicationContract.read("photos.state").value;

test("the Assistant paints every kind on a turned picture, where the picture shows it, each as one undo step", async () => {
  const screen = await start(), { app, run } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });   // 20 wide, 40 high now
    const add = async (input) => (await run("photos.paint.add", { color: "#ff0000", strokeWidth: 2, ...input })).result.changed;
    const pixel = (x, y) => app.flattenCanvas().pixel(x, y), steps = () => app.history.undoEntries.length, before = steps();
    assert.equal(await add({ kind: "line", points: [{ x: 2, y: 5 }, { x: 17, y: 5 }] }), true);
    assert.deepEqual([pixel(10, 5), pixel(10, 12)], [RED, WHITE]);
    assert.equal(await add({ kind: "rectangle", points: [{ x: 4, y: 30 }, { x: 15, y: 20 }] }), true);
    assert.deepEqual([pixel(4, 25), pixel(10, 25)], [RED, WHITE]);
    assert.equal(await add({ kind: "fill", points: [{ x: 10, y: 25 }], color: "#00ff00" }), true);
    assert.deepEqual([pixel(10, 25), pixel(10, 12)], [[0, 255, 0, 255], WHITE]);
    assert.equal(await add({ kind: "ellipse", points: [{ x: 4, y: 10 }, { x: 14, y: 16 }] }), true);
    assert.equal(await add({ kind: "brush", points: [{ x: 10, y: 36 }], strokeWidth: 4 }), true);
    assert.deepEqual(pixel(10, 36), RED);
    assert.equal(await add({ kind: "eraser", points: [{ x: 10, y: 36 }], strokeWidth: 8 }), true);
    assert.deepEqual(pixel(10, 36), WHITE);
    assert.equal(await add({ kind: "text", points: [{ x: 2, y: 38 }], text: "Hi" }), true);
    assert.equal(steps() - before, 7);
    assert.deepEqual([app.primaryColor, app.strokeWidth], ["#2563eb", 8], "the person's brush stays as it was");
    assert.equal(await add({ kind: "eraser", points: [{ x: 1, y: 1 }] }), false);
    assert.equal(steps() - before, 7);
    for (let step = 0; step < 7; step += 1) await run("photos.undo");
    assert.equal(app.isPainted(), false);
  } finally { screen.close(); }
});

test("a paint order that can't be done is refused and paints nothing", async () => {
  const screen = await start(), { app, run } = screen;
  try {
    const inside = { x: 1, y: 1 };
    for (const wrong of [{ kind: "line", points: [inside] }, { kind: "brush", points: [] }, { kind: "text", points: [inside] }, { kind: "text", points: [inside], text: "  " }, { kind: "fill", points: [inside], text: "x" },
      { kind: "brush", points: [{ x: 40, y: 1 }] }, { kind: "brush", points: [inside], color: "red" }])
      await assert.rejects(run("photos.paint.add", wrong), { code: "INVALID_COMMAND_INPUT" }, JSON.stringify(wrong));
    assert.deepEqual([app.currentTab.dirty, app.history.canUndo], [false, false]);
    app.canPaint = () => false;
    await assert.rejects(run("photos.paint.add", { kind: "brush", points: [inside] }), { code: "PICTURE_TOO_LARGE" });
  } finally { screen.close(); }
  const empty = await photosApp();
  try { await assert.rejects(empty.run("photos.paint.add", { kind: "brush", points: [{ x: 1, y: 1 }] }), { code: "CONTROL_NOT_ACTIONABLE" }); } finally { empty.close(); }
});

test("a colour is picked by its place, and beside the picture there is none", async () => {
  const screen = await start({ open: at("b.png") });
  try {
    assert.equal((await screen.run("photos.color.pick", { x: 29, y: 29 })).result.color, "#0000ff");
    assert.equal(screen.app.primaryColor, "#0000ff");
    await assert.rejects(screen.run("photos.color.pick", { x: 30, y: 0 }), { code: "INVALID_COMMAND_INPUT" });
  } finally { screen.close(); }
});

test("a picture is opened in its tab and closed again; unsaved changes are not lost by it", async () => {
  const screen = await start(), { app, run } = screen;
  const tabs = () => app.applicationContract.read("photos.tabs").value;
  try {
    const { result } = await run("photos.open", { filePath: at("b.png") });
    assert.equal(result.shown, true);
    assert.deepEqual([tabs().tabs.map((tab) => tab.title), tabs().activeTabId], [["a.png", "b.png"], result.tabId]);
    assert.equal((await run("photos.open", { filePath: at("b.png") })).result.tabId, result.tabId, "open already: the same tab");
    await run("photos.transform", { kind: "flipX" });
    await assert.rejects(run("photos.tab.close", { tabId: result.tabId }), { code: "UNSAVED_CHANGES" });
    assert.equal(tabs().tabs[1].dirty, true);
    await run("photos.tab.close", { tabId: result.tabId, discardChanges: true, document: screen.doc() });
    assert.deepEqual(tabs().tabs.map((tab) => tab.title), ["a.png"]);
    assert.equal(screen.asked.length, 0);
    await assert.rejects(run("photos.tab.close", { tabId: "gone" }), { code: "TARGET_NOT_FOUND" });
    await assert.rejects(run("photos.open", { filePath: at("none.png") }), { code: "DOCUMENT_READ_FAILED" });
    await assert.rejects(run("photos.open", { filePath: "b.png" }), { code: "INVALID_PATH" });
  } finally { screen.close(); }
});

test("a file that is no picture is said to be none, by every way of opening it", async () => {
  const screen = await start({ open: at("b.png") }), { app, run } = screen;
  try {
    assert.equal((await run("photos.picture.step", { direction: "next" })).result.shown, false);
    assert.deepEqual([picture(screen).unreadable, picture(screen).name, picture(screen).position, picture(screen).folderTotal], [true, "broken.png", 3, 3]);
    assert.equal((await run("photos.picture.step", { direction: "next" })).result.shown, true);
    assert.equal(picture(screen).unreadable, false);
    assert.equal((await run("photos.open", { filePath: at("broken.png") })).result.shown, false);
    app.folder.model.pictures = [{ path: at("broken.png"), name: "broken.png" }]; app.folder.model.open = true;
    assert.equal((await run("photos.folder.open", { filePath: at("broken.png") })).result.shown, false);
  } finally { screen.close(); }
});

test("the state says what the window shows: file, format, size as turned, the marked area and the comparison", async () => {
  const screen = await start(), { app, run } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await run("photos.crop.select", { x: 3, y: 5, width: 10, height: 12 });
    await run("photos.original.show", { show: true });
    const { filePath, name, format, shown, areaShown, choosingArea, showingOriginal } = picture(screen);
    assert.deepEqual({ filePath, name, format, shown, areaShown, choosingArea, showingOriginal }, { filePath: at("a.png"), name: "a.png", format: "PNG", shown: { width: 20, height: 40 },
      areaShown: { x: 3, y: 5, width: 10, height: 12 }, choosingArea: true, showingOriginal: true });
    assert.equal(app.beforeBadge.hidden, false);
    await run("photos.open", { filePath: at("b.png") });
    assert.deepEqual([app.before, app.beforeBadge.hidden], [false, true], "another picture is shown as it is");
  } finally { screen.close(); }
});

test("every dropped picture is opened, and what is none is named", async () => {
  const screen = await start(), { app } = screen;
  try {
    const file = (name, type, bytes) => ({ name, type, arrayBuffer: async () => bytes });
    const blue = files()[at("b.png")];
    await app.openDropped([file("one.png", "image/png", blue), file("two.png", "", blue), file("notes.txt", "text/plain", Buffer.from("x"))]);
    assert.deepEqual(app.documentTabs.map((tab) => tab.title), ["a.png", "one.png", "two.png"]);
    assert.match(screen.toasts.at(-1), /notes\.txt/u);
  } finally { screen.close(); }
});
