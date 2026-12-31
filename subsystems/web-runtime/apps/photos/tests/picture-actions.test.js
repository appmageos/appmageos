// Copy, print, desktop background, show in Files and delete: Photos had none of them.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";
import { decodePicture } from "../../system-ui-server/tests/helpers/software-canvas.js";

const DIR = "/home/u/Pictures", A = `${DIR}/a.png`, B = `${DIR}/b.png`;
const files = { [A]: pictureFile(6, 4, plain(255, 0, 0, 255)), [B]: pictureFile(8, 4, plain(0, 0, 255, 255)) };
async function open({ files: given = files, reply = () => undefined, ...options } = {}) {
  const screen = await photosApp({ files: given, open: A, ...options }), rpc = screen.app.rpc, asked = [];
  screen.app.rpc = async (method, params) => {
    asked.push([method, params]);
    const own = reply(method, params);
    if (own !== undefined) return own;
    if (method === "FileManagerRpc.listDirectory") return { files: [...screen.disk.keys()].filter((file) => file.startsWith(DIR)).map((file) => ({ name: file.split("/").at(-1), path: file, isDir: false })) };
    if (method === "FileManagerRpc.trashPaths") { for (const file of params.paths) screen.disk.delete(file); return { success: true }; }
    return rpc(method, params);
  };
  screen.sent = (method) => asked.filter(([name]) => name === method).map(([, params]) => params);
  screen.menu = async (label) => { await screen.app.menuModel.find((item) => item.labelKey === label).action(); await new Promise((resolve) => setTimeout(resolve, 20)); };
  return screen;
}
/** The browser's clipboard: takes pictures, or refuses as it does without a key or a click. */
function clipboard(take) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator"), held = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { write: async ([item]) => { if (!take) throw new Error("NotAllowedError"); held.push(new Uint8Array(await item.parts["image/png"].arrayBuffer())); } } } });
  globalThis.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
  return { held, restore() { Object.defineProperty(globalThis, "navigator", before); delete globalThis.ClipboardItem; } };
}

test("Copy takes the picture as it looks now, with its unsaved changes", { timeout: 60_000 }, async () => {
  const screen = await open(), { run, press, toasts } = screen, { held, restore } = clipboard(true);
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await press("Ctrl+c");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { width, height } = decodePicture(Buffer.from(held[0]));
    assert.deepEqual([width, height], [4, 6]);
    assert.deepEqual(toasts, ["Copied"]);
  } finally { restore(); screen.close(); }
});

test("without the browser's clipboard the saved file is copied; an edited picture is not passed off as copied", { timeout: 60_000 }, async () => {
  const screen = await open({ reply: (method) => (method === "ClipboardRpc.write" ? { ok: true } : undefined) }), { run, menu, sent, toasts } = screen, { restore } = clipboard(false);
  try {
    await run("photos.copy");
    assert.deepEqual(sent("ClipboardRpc.write"), [{ imagePath: A }]);
    await run("photos.transform", { kind: "flipX" });
    await menu("Copy");
    assert.equal(sent("ClipboardRpc.write").length, 1);
    assert.deepEqual(toasts, ["The picture could not be copied."]);
  } finally { restore(); screen.close(); }
});

test("Print prints the picture as it looks now", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run } = screen, printed = [];
  try {
    app._printPreview = (page) => printed.push(page.children[0].src);
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await run("photos.print");
    const { width, height } = decodePicture(Buffer.from(printed[0].split(",")[1], "base64"));
    assert.deepEqual([width, height], [4, 6]);
  } finally { screen.close(); }
});

test("the desktop background is the file; unsaved changes are named first", { timeout: 60_000 }, async () => {
  const screen = await open({ reply: (method) => (method === "WallpaperRpc.saveBackgroundSettings" ? { success: true } : undefined) }), { run, menu, sent, toasts } = screen;
  try {
    await menu("Set as desktop background");
    assert.deepEqual(sent("WallpaperRpc.saveBackgroundSettings"), [{ target: "desktop", config: { type: "image", value: A } }]);
    await run("photos.transform", { kind: "flipX" });
    await menu("Set as desktop background");
    assert.equal(sent("WallpaperRpc.saveBackgroundSettings").length, 1);
    assert.equal(toasts.at(-1), "Save the picture first.");
    await menu("Show in Files");
    assert.deepEqual(sent("DesktopAppRegistryRpc.launchApp"), [{ id: "org.appmage.Files", filePath: DIR }]);
  } finally { screen.close(); }
});

test("a system that says no is not reported as done", { timeout: 60_000 }, async () => {
  const screen = await open({ reply: (method) => (["WallpaperRpc.saveBackgroundSettings", "DesktopAppRegistryRpc.launchApp"].includes(method) ? { success: false } : undefined) }), { run, menu, toasts } = screen;
  try {
    await assert.rejects(run("photos.background.set"), { code: "BACKGROUND_FAILED" });
    await assert.rejects(run("photos.show-in-files"), { code: "OPEN_FAILED" });
    await menu("Show in Files");
    assert.deepEqual(toasts, ["Files could not be opened."]);
  } finally { screen.close(); }
});

test("Delete moves the file to the Trash and shows the next picture; the last one leaves an empty tab", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, press, disk, toasts, asked } = screen;
  try {
    await press("Delete"); await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([...disk.keys()], [B]);
    assert.deepEqual(app.documentTabs.map((tab) => tab.path), [B]);
    await press("Delete"); await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(app.documentTabs.map((tab) => tab.path), [null]);
    assert.deepEqual(toasts, ["Moved to the Trash.", "Moved to the Trash."]);
    assert.equal(asked.length, 0);
  } finally { screen.close(); }
});

test("Delete asks when changes would be lost; Cancel and a failure keep everything", { timeout: 60_000 }, async () => {
  let answer = false, works = false;
  const screen = await open({ answer: () => answer, reply: (method) => (method === "FileManagerRpc.trashPaths" && !works ? { success: false } : undefined) }), { app, run, menu, disk, asked, toasts } = screen;
  try {
    await run("photos.transform", { kind: "flipX" });
    await menu("Move to Trash");
    assert.equal(asked.length, 1);
    assert.ok(disk.has(A));
    answer = true;
    await menu("Move to Trash");
    assert.equal(app.currentTab.path, A);
    assert.equal(app.currentTab.dirty, true, "the changes are still there");
    assert.deepEqual(toasts, ["The picture could not be moved to the Trash."]);
    await assert.rejects(run("photos.trash", { filePath: A }), { code: "UNSAVED_CHANGES" });
    await assert.rejects(run("photos.trash", { filePath: B }), { code: "STALE_TARGET" });
    works = true;
    await run("photos.trash", { filePath: A, discardChanges: true, document: screen.doc() });
    assert.ok(!disk.has(A));
  } finally { screen.close(); }
});
