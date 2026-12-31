// What a person can do in Draw's window, the Assistant can do too, to the end: a new drawing gets a name,
// and the print window opens.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";

const rect = { type: "rect", x: 10, y: 10, w: 40, h: 30, color: "#ff0000" };
const run = (app, id, input = {}) => app.applicationContract.execute(id, input);

test("a new drawing is saved under a name; the tab belongs to the file and Save goes on there", async () => {
  const { app, disk, text } = await drawnApp({ files: { "/home/u/taken.excalidraw": "keep me" } });
  const tab = app.newUntitledTab();
  app.model.addElement(rect);
  assert.equal(tab.dirty, true);
  await assert.rejects(run(app, "draw.document.save-as", { filePath: "/home/u/taken.excalidraw" }), { code: "FILE_EXISTS" });
  assert.equal(text("/home/u/taken.excalidraw"), "keep me");
  assert.deepEqual([tab.path, tab.dirty], [null, true]);
  for (const filePath of ["/home/u/plan.png", "plan.excalidraw"]) await assert.rejects(run(app, "draw.document.save-as", { filePath }), { code: "INVALID_PATH" });
  const { result } = await run(app, "draw.document.save-as", { filePath: "/home/u/plan.excalidraw" });
  assert.equal(result.editedDuringSave, false);
  assert.equal(JSON.parse(text("/home/u/plan.excalidraw")).elements.length, 1);
  assert.deepEqual([tab.path, tab.title, tab.dirty], ["/home/u/plan.excalidraw", "plan.excalidraw", false]);
  app.model.addElement({ ...rect, x: 80 });
  await run(app, "document.save", { filePath: "/home/u/plan.excalidraw" });
  assert.equal(JSON.parse(disk.get("/home/u/plan.excalidraw").toString()).elements.length, 2);
});

test("what is drawn while the file is written stays unsaved, and a failed write binds nothing", async () => {
  let during = null, full = true;
  const { app, text } = await drawnApp({ fail: (method) => { if (method !== "writeFileVerified") return null; during?.(); return full ? Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }) : null; } });
  const tab = app.newUntitledTab();
  app.model.addElement(rect);
  await assert.rejects(run(app, "draw.document.save-as", { filePath: "/home/u/a.excalidraw" }), { code: "ENOSPC" });
  assert.deepEqual([tab.path, tab.dirty], [null, true]);
  full = false; during = () => { during = null; app.model.addElement({ ...rect, x: 90 }); };
  assert.equal((await run(app, "draw.document.save-as", { filePath: "/home/u/a.excalidraw" })).result.editedDuringSave, true);
  assert.equal(JSON.parse(text("/home/u/a.excalidraw")).elements.length, 1);
  assert.equal(tab.dirty, true);
});

test("Print is a command: the window opens for a drawing; an empty one says so to both", async () => {
  const { app, alerts, press } = await drawnApp();
  app.newUntitledTab();
  let opened = 0;
  app._printPreview = () => { opened += 1; };
  await assert.rejects(run(app, "draw.print"), { code: "DRAWING_EMPTY" });
  await press("Ctrl+p");
  assert.match(alerts[0], /nothing to print/u);
  assert.equal(opened, 0);
  app.model.addElement(rect);
  const saved = { document: globalThis.document, FileReader: globalThis.FileReader };
  globalThis.document = { createElement: () => ({ append() {} }) };
  globalThis.FileReader = class { readAsDataURL() { this.result = "data:;base64,AA=="; this.onload(); } };
  try {
    assert.equal((await run(app, "draw.print")).result.printWindowOpened, true);
    await press("Ctrl+p");
  } finally { Object.assign(globalThis, saved); }
  assert.equal(opened, 2);
});
