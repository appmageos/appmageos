// Spec: docs/usage.md "After a crash".
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";
import { draftStore } from "../../system-ui-server/tests/helpers/draft-store.js";

const FILE = "/home/u/Documents/plan.excalidraw";
const box = { type: "rectangle", x: 10, y: 10, width: 40, height: 20, strokeColor: "#000000" };
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
async function window(store, windowId, options = {}) {
  const screen = await drawnApp({ ...options, config: { draftDatabase: store.window(windowId), draftDelayMs: 1 } });
  if (options.open) await screen.app.loadFile(options.open);
  else screen.app.newUntitledTab();
  await screen.app._recoverDrafts();
  return screen;
}
const shapes = (screen) => screen.app.model.elementCount;

test("an unsaved drawing is back after a crash, still unsaved, and gone once it is saved", async () => {
  const store = draftStore(), before = await window(store, "w1");
  before.app.model.addElement(box); before.app._onCanvasChange();
  await wait();
  store.crash("w1");
  const after = await window(store, "w2", { pick: () => FILE });
  assert.deepEqual([shapes(after), after.app.currentTab.dirty, after.app.documentTabs.length], [1, true, 1]);
  assert.match(after.toasts.join(), /unsaved work is back/u);
  await after.app.saveActiveFile();
  await wait();
  assert.equal(after.app.currentTab.dirty, false);
  assert.equal(store.map.size, 0);
});

test("unsaved changes to a file come back over the file, which is not touched, also when the app opens with that file", async () => {
  const empty = JSON.stringify({ elements: [] });
  for (const open of [FILE, undefined]) {
    const store = draftStore(), before = await window(store, "w1", { files: { [FILE]: empty }, open: FILE });
    before.app.model.addElement(box); before.app._onCanvasChange();
    await wait();
    store.crash("w1");
    const after = await window(store, "w2", { files: { [FILE]: empty }, open });
    assert.deepEqual([shapes(after), after.app.currentTab.path, after.app.currentTab.dirty, after.app.documentTabs.length], [1, FILE, true, 1]);
    assert.equal(after.text(FILE), empty);
  }
});

test("Don't Save is final, and a second window never takes a living window's drawing", async () => {
  const store = draftStore(), one = await window(store, "w1", { answer: () => "discard" });
  one.app.model.addElement(box); one.app._onCanvasChange();
  await wait();
  const two = await window(store, "w2");
  assert.equal(shapes(two), 0);
  assert.equal(await one.app.unsavedGuard.confirmClose(), true);
  store.crash("w1");
  assert.equal(shapes(await window(store, "w3")), 0);
});

test("when changes can't be kept (disk full) the person is told once per window, in plain words", async () => {
  const store = draftStore(), screen = await window(store, "w1");
  store.database.fail = Object.assign(new Error("QuotaExceededError: disk"), { name: "QuotaExceededError" });
  for (let change = 0; change < 3; change += 1) { screen.app.model.addElement(box); screen.app._onCanvasChange(); await wait(); }
  assert.equal(screen.toasts.length, 1);
  assert.match(screen.toasts[0], /can't be kept safe right now.*Save your work/u);
  assert.doesNotMatch(screen.toasts[0], /Quota/u);
  assert.equal(screen.app.currentTab.dirty, true);
  // It works again: the work is protected again, without another message.
  store.database.fail = null;
  screen.app.model.addElement(box); screen.app._onCanvasChange(); await wait();
  assert.equal(screen.toasts.length, 1);
  store.crash("w1");
  assert.equal(shapes(await window(store, "w2")), 4);
});
