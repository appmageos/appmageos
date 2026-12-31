// Spec: docs/usage.md "After a crash".
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile } from "./helpers/photos-screen.js";
import { draftStore } from "../../system-ui-server/tests/helpers/draft-store.js";

const A = "/home/u/Pictures/a.png";
const red = pictureFile(12, 8, (x) => (x < 3 ? [0, 0, 255, 255] : [255, 0, 0, 255]));
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

async function crashAndReturn(edit, files = { [A]: red }) {
  const store = draftStore(), before = await photosApp({ files, open: A, drafts: store.window("w1") });
  await edit(before);
  await wait();
  const wanted = before.app.flattenCanvas();
  before.close();
  store.crash("w1");
  const after = await photosApp({ files: { [A]: red }, drafts: store.window("w2"), answer: () => "replace" });
  await after.app.editorReady;
  return { store, after, wanted };
}

test("turns, adjustments, paint and a crop are back after a crash; the photo itself is untouched", { timeout: 60_000 }, async () => {
  const { store, after, wanted } = await crashAndReturn(async ({ app, run }) => {
    app.model.setSelection({ x: 1, y: 1, width: 8, height: 6 });
    await run("photos.crop.apply");
    app.ensurePaintCanvas();
    app.paintCtx.fillStyle = "#00ff00"; app.paintCtx.fillRect(4, 2, 2, 2); app.markDirty();
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await run("photos.adjustment.set", { property: "brightness", value: 60 });
  });
  const tab = after.app.currentTab, shown = after.app.flattenCanvas();
  assert.deepEqual([tab.path, tab.dirty, after.app.documentTabs.length], [A, true, 1]);
  assert.deepEqual([shown.width, shown.height], [6, 8]);
  assert.deepEqual([...shown.data], [...wanted.data]);
  assert.ok(after.disk.get(A).equals(Buffer.from(red)));
  await after.app.saveActiveFile(); await wait();
  assert.equal(store.map.size, 0);
  after.close();
});

test("an edit after a save comes back once, not on top of itself", { timeout: 60_000 }, async () => {
  const { after, wanted } = await crashAndReturn(async ({ doc, run }) => {
    await run("photos.adjustment.set", { property: "brightness", value: 60 });
    await run("photos.save", { replace: true, document: doc() });
    await run("photos.transform", { kind: "flipX" });
  });
  assert.deepEqual([...after.app.flattenCanvas().data], [...wanted.data]);
  after.close();
});
