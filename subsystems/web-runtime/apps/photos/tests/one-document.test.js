// docs/usage.md, "A question is about one picture": what a person or the Assistant agreed to lose is the picture as it
// was then. One that was edited, closed or left meanwhile keeps its work.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile } from "./helpers/photos-screen.js";

const DIR = "/home/u/Pictures", A = `${DIR}/a.png`, B = `${DIR}/b.png`;
const halves = pictureFile(8, 4, (x) => (x < 4 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
async function open(options = {}) {
  const screen = await photosApp({ files: { [A]: halves, [B]: halves }, open: A, ...options }), rpc = screen.app.rpc;
  screen.trashed = [];
  screen.app.rpc = async (method, params) => {
    if (method === "FileManagerRpc.getUserDirectories") return { pictures: DIR, trash: "/trash" };
    if (method === "FileManagerRpc.listDirectory") return { files: [A, B].filter((file) => screen.disk.has(file)).map((file) => ({ name: file.split("/").at(-1), path: file, isDir: false, size: 1, mtime: 1 })) };
    if (method === "FileManagerRpc.trashPaths") {
      await screen.whileTrashing?.();
      for (const file of params.paths) { screen.trashed.push(file); screen.disk.delete(file); }
      return { success: true, results: params.paths.map((path) => ({ path, trashed: true, trashName: path.split("/").at(-1) })) };
    }
    return rpc(method, params);
  };
  await screen.run("photos.transform", { kind: "flipX" });
  return screen;
}
const flip = (screen) => screen.app.model.transform("flipY");   // the button, also while a command runs

/** Every command that loses the work of the picture in front, with the document that was looked at. */
const LOSES = [
  ["photos.adjustments.reset", (document) => ({ document })],
  ["photos.paint.clear", (document) => ({ document })],
  ["photos.save", (document) => ({ replace: true, document })],
  ["photos.export", (document) => ({ filePath: B, replace: true, document })],
  ["photos.trash", (document) => ({ filePath: A, discardChanges: true, document })],
  ["photos.tab.close", (document) => ({ tabId: document.tabId, discardChanges: true, document })],
];
for (const [id, input] of LOSES) test(`${id} is for the picture that was looked at, not for what became of it`, async () => {
  const screen = await open(), { app, run, doc } = screen;
  try {
    const tab = app.currentTab, before = doc();
    assert.deepEqual(doc(), before, "reading changes nothing");
    await flip(screen);
    await assert.rejects(run(id, input(before)), { code: "STALE_TARGET" }, "edited");
    const edited = doc();
    tab.title = "other.png";
    await assert.rejects(run(id, input(edited)), { code: "STALE_TARGET" }, "renamed");
    tab.title = "a.png";
    if (id !== "photos.tab.close") {
      const here = doc();
      await app.loadFile(B); await app.editorReady;
      await assert.rejects(run(id, input(here)), { code: "STALE_TARGET" }, "another one in front");
    }
    assert.ok(app.documentTabs.includes(tab));
    assert.equal(tab.dirty, true);
    assert.deepEqual([screen.trashed, Buffer.compare(Buffer.from(screen.disk.get(A)), Buffer.from(halves)), Buffer.compare(Buffer.from(screen.disk.get(B)), Buffer.from(halves))], [[], 0, 0]);
    app.selectTab(tab.id); await app.editorReady;
    await run(id, input(doc()));   // the way that is meant works
  } finally { screen.close(); }
});

test("a picture edited while Delete asks, or while it goes to the Trash, keeps its tab and its changes", async () => {
  let during = () => {};
  const screen = await open({ answer: async () => { await during(); return true; } }), { app, run, doc, alerts, trashed } = screen;
  try {
    const tab = app.currentTab;
    during = () => flip(screen);
    await app.deletePicture();
    assert.match(alerts[0], /was changed or closed while the question was open/u);
    assert.deepEqual([trashed, tab.dirty], [[], true]);
    during = () => {};
    screen.whileTrashing = () => { screen.whileTrashing = null; return flip(screen); };
    const { result } = await run("photos.trash", { filePath: A, discardChanges: true, document: doc() });
    assert.deepEqual([result.keptOpen, app.documentTabs.includes(tab), tab.dirty], [true, true, true]);
  } finally { screen.close(); }
});

test("a picture edited while the next one loads after the Trash keeps its tab and its changes", async () => {
  const screen = await open(), { app, run, doc } = screen;
  try {
    const tab = app.currentTab, beside = app.picturesBeside;
    app.picturesBeside = async function (...from) { app.picturesBeside = beside; await flip(screen); return beside.apply(this, from); };
    const { result } = await run("photos.trash", { filePath: A, discardChanges: true, document: doc() });
    assert.deepEqual([result.keptOpen, app.documentTabs.includes(tab), tab.dirty], [true, true, true]);
  } finally { screen.close(); }
});

test("an edit right after the picture was written counts as unsaved, also for the command that made it", async () => {
  const screen = await open(), { app, run, doc } = screen;
  try {
    const { onSave } = app.model.delegate;
    app.model.delegate.onSave = async (input) => { const saved = await onSave(input); await flip(screen); return saved; };
    const { result } = await run("photos.save", { replace: true, document: doc() });
    assert.equal(result.editedSince, true);
    assert.deepEqual([app.currentTab.dirty, app.model.isDirty], [true, true]);
  } finally { screen.close(); }
});

test("what the answer to a save says is about the saved picture, not the one that came to the front meanwhile", async () => {
  for (const editSaved of [false, true]) {
    const screen = await open(), { app, run, doc } = screen;
    try {
      const saved = app.currentTab;
      await app.loadFile(B); await app.editorReady;
      const other = app.currentTab;
      if (!editSaved) await flip(screen);   // the other picture has the changes
      app.selectTab(saved.id); await app.editorReady;
      const { onSave } = app.model.delegate;
      app.model.delegate.onSave = async (input) => {
        const result = await onSave(input);
        if (editSaved) await flip(screen);
        app.selectTab(other.id); await app.editorReady;
        return result;
      };
      const { result } = await run("photos.save", { replace: true, document: doc() });
      assert.equal(app.currentTab, other);
      assert.deepEqual([result.editedSince === true, saved.dirty, other.dirty, app.model.isDirty], [editSaved, editSaved, !editSaved, !editSaved]);
    } finally { screen.close(); }
  }
});

test("a picture without changes can be painted on, and is unsaved then", async () => {
  const screen = await open(), { app, run, doc } = screen;
  try {
    await run("photos.save", { replace: true, document: doc() });
    assert.equal(app.model.isDirty, false);
    const { result } = await run("photos.paint.add", { kind: "rectangle", points: [{ x: 1, y: 1 }, { x: 6, y: 3 }], color: "#00ff00", strokeWidth: 1 });
    assert.deepEqual([result.changed, app.currentTab.dirty, app.model.isDirty], [true, true, true]);
  } finally { screen.close(); }
});

test("the folder view's Delete asks about the open pictures as they were", async () => {
  let during = null;
  const screen = await open({ answer: async () => { await during?.(); return true; } }), { app, run, alerts, trashed } = screen;
  try {
    const tab = app.currentTab;
    await run("photos.folder.show", { folderPath: DIR });
    app.folder.model.select({ mode: "only", filePaths: [A] });
    during = () => flip(screen);
    await app.folder.trashSelected();
    assert.match(alerts[0], /a\.png/u);
    assert.deepEqual([trashed, app.documentTabs.includes(tab)], [[], true]);
    await assert.rejects(run("photos.folder.trash", { filePaths: [A], discardChanges: true }), { code: "INVALID_COMMAND_INPUT" });
    during = null;
    await app.folder.trashSelected();
    assert.deepEqual([trashed, app.documentTabs.includes(tab)], [[A], false]);
  } finally { screen.close(); }
});

test("a tab that can't be closed stays unsaved, so nothing throws its changes away later", async () => {
  const screen = await open(), { app, run, doc } = screen;
  try {
    const tab = app.currentTab, closeTab = app.closeTab;
    app.closeTab = async () => { throw new Error("no"); };
    await assert.rejects(run("photos.tab.close", { tabId: String(tab.id), discardChanges: true, document: doc() }));
    assert.equal(tab.dirty, true);
    app.closeTab = closeTab;
    await assert.rejects(run("photos.tab.close", { tabId: String(tab.id) }), { code: "UNSAVED_CHANGES" });
  } finally { screen.close(); }
});

test("the Assistant moves a zoomed picture as dragging does, and picks the colour that is shown", async () => {
  const screen = await open(), { app, run } = screen;
  try {
    app.viewport = { width: 100, height: 50 };
    await run("photos.zoom.set", { mode: "custom", factor: 10, center: { x: 2, y: 1 } });
    assert.deepEqual([app.pan, app.zoom], [{ x: 30, y: 15 }, 10]);
    await run("photos.zoom.set", { mode: "custom", center: { x: 8, y: 4 } });
    assert.deepEqual([app.pan, app.zoom], [{ x: -30, y: -15 }, 10], "the size stays");
    await assert.rejects(run("photos.zoom.set", { mode: "custom", center: { x: 9, y: 1 } }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(run("photos.zoom.set", { mode: "fit", center: { x: 1, y: 1 } }), { code: "INVALID_COMMAND_INPUT" });
    await run("photos.adjustment.set", { property: "grayscale", value: 100 });
    const grey = (await run("photos.color.pick", { x: 1, y: 1 })).result.color;
    await run("photos.original.show", { show: true });
    assert.equal((await run("photos.color.pick", { x: 1, y: 1 })).result.color, "#0000ff");
    assert.notEqual(grey, "#0000ff");
  } finally { screen.close(); }
});
