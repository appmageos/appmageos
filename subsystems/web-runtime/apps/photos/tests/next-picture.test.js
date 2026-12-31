// The arrow keys show the next picture of the folder. Going to the next photo used to mean going back
// to Files. Nothing unsaved is lost on the way.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";

const DIR = "/home/u/Pictures", at = (name) => `${DIR}/${name}`;
const picture = (width) => pictureFile(width, 4, plain(0, 0, 255, 255));
const folder = { [at("img2.png")]: picture(2), [at("img10.png")]: picture(10), [at("img1.PNG")]: picture(1), [at("notes.txt")]: "no picture" };
async function open(name, options = {}) {
  const screen = await photosApp({ files: folder, open: at(name), ...options });
  const rpc = screen.app.rpc;
  screen.app.rpc = async (method, params) => (method === "FileManagerRpc.listDirectory"
    ? { files: [...screen.disk.keys()].filter((file) => file.startsWith(`${params.directoryPath}/`)).map((file) => ({ name: file.split("/").at(-1), path: file, isDir: false })) }
    : rpc(method, params));
  screen.shown = () => screen.app.currentTab.title;
  screen.settle = async () => { await screen.app._stepping; await new Promise((resolve) => setTimeout(resolve, 20)); };
  return screen;
}

test("the arrow keys go through the folder in name order and around", { timeout: 60_000 }, async () => {
  const screen = await open("img1.PNG"), { app, press, shown, settle } = screen;
  try {
    const seen = [];
    for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "PageUp"]) { await press(key); await settle(); seen.push([shown(), app.source.width]); }
    assert.deepEqual(seen, [["img2.png", 2], ["img10.png", 10], ["img1.PNG", 1], ["img10.png", 10], ["img2.png", 2]]);
    assert.equal(app.documentTabs.length, 1, "the picture takes the tab's place");
  } finally { screen.close(); }
});

test("a picture with unsaved changes keeps its tab and its changes", { timeout: 60_000 }, async () => {
  const screen = await open("img2.png"), { app, run, shown } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    const { result } = await run("photos.picture.step", { direction: "next" });
    assert.deepEqual(result, { filePath: at("img10.png"), position: 3, total: 3, shown: true });
    assert.deepEqual(app.documentTabs.map((tab) => [tab.title, tab.dirty]), [["img2.png", true], ["img10.png", false]]);
    await run("photos.picture.step", { direction: "previous" });
    assert.equal(shown(), "img2.png");
    assert.equal(app.rotation, 90);
    assert.equal(app.documentTabs.length, 2, "a picture that is open already is shown, not opened again");
  } finally { screen.close(); }
});

test("a deleted picture keeps its place; a failed read leaves the picture and says so", { timeout: 60_000 }, async () => {
  let broken = false;
  const screen = await open("img2.png", { fail: (method) => (broken && method === "readFile" ? new Error("EIO") : null) }), { disk, press, settle, shown, toasts } = screen;
  try {
    disk.delete(at("img2.png"));
    await press("ArrowRight"); await settle();
    assert.equal(shown(), "img10.png");
    broken = true;
    await press("ArrowLeft"); await settle();
    assert.equal(shown(), "img10.png");
    assert.deepEqual(toasts, ["The next picture could not be opened."]);
  } finally { screen.close(); }
});

test("steps asked for while a picture is read add up", { timeout: 60_000 }, async () => {
  const screen = await open("img1.PNG"), { app, shown } = screen;
  try {
    app.step(1); app.step(1);
    await app._stepping;
    assert.equal(shown(), "img10.png");
  } finally { screen.close(); }
});

test("+ and - zoom about the middle; a picture in no folder has no next one", { timeout: 60_000 }, async () => {
  const screen = await open("img10.png"), { app, press } = screen;
  try {
    app.viewport = { width: 100, height: 40, ratio: 1 };
    app.model.setZoom("actual");
    await press("Shift++");
    assert.ok(Math.abs(app.zoom - 1.2) < 1e-9);
    const { x, scale } = app.currentTransform();
    assert.ok(Math.abs(x + (10 * scale) / 2 - 50) < 0.01, "the middle stays in the middle");
    await press("-");
    assert.ok(app.zoom < 1.01);
    app.newUntitledTab();
    await assert.rejects(app.step(1), { code: "NO_FOLDER" });
  } finally { screen.close(); }
});
