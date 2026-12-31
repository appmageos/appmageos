// The same drawing open twice (Draw opens several windows): the second Save used to undo the first
// one without a word. And a tab keeps its undo history while another tab is in front.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";
import { OsAppShellBase } from "@appmage/app-sdk";

OsAppShellBase.prototype.readDocumentFile = async function read(filePath, encoding = "utf8") { return (await this.rpc("FileManagerRpc.readFile", { filePath, encoding })).content; };
const FILE = "/home/u/plan.excalidraw";
const rect = (id) => ({ id, type: "rect", x: 1, y: 2, w: 3, h: 4 });
const document = (...ids) => JSON.stringify({ elements: ids.map(rect) });
const ids = (text) => JSON.parse(text).elements.length;

async function changedElsewhere(options) {
  const opened = await drawnApp({ files: { [FILE]: document("a") }, ...options });
  const tab = await opened.app.loadFile(FILE);
  opened.app.model.addElement(rect("mine"));
  opened.disk.set(FILE, Buffer.from(document("a", "theirs", "also theirs")));
  return { ...opened, tab };
}

test("a file nobody else touched is saved without a question, again and again", async () => {
  const { app, asked, text } = await drawnApp({ files: { [FILE]: document("a") } });
  const tab = await app.loadFile(FILE);
  for (const count of [2, 3]) {
    app.model.addElement(rect("x"));
    assert.equal(await app.saveTab(tab), true);
    assert.equal(ids(text(FILE)), count);
  }
  assert.equal(asked.length, 0);
});

test("Cancel keeps their file and my unsaved drawing", async () => {
  const { app, tab, asked, text } = await changedElsewhere({ answer: () => "cancel" });
  assert.equal(await app.saveTab(tab), false);
  assert.equal(asked.length, 1);
  assert.equal(ids(text(FILE)), 3);
  assert.equal(tab.dirty, true);
});

test("Replace writes mine; Save As keeps both", async () => {
  const replaced = await changedElsewhere({ answer: () => "write" });
  assert.equal(await replaced.app.saveTab(replaced.tab), true);
  assert.equal(ids(replaced.text(FILE)), 2);
  const both = await changedElsewhere({ answer: () => "save-as", pick: () => "/home/u/mine.excalidraw" });
  assert.equal(await both.app.saveTab(both.tab), true);
  assert.equal(ids(both.text(FILE)), 3);
  assert.equal(ids(both.text("/home/u/mine.excalidraw")), 2);
});

test("the Assistant's save is refused rather than answered for the person", async () => {
  const { app, asked, text } = await changedElsewhere({ answer: () => "write" });
  await assert.rejects(app.applicationContract.execute("document.save", { filePath: FILE }), { code: "FILE_CHANGED" });
  assert.equal(asked.length, 0);
  assert.equal(ids(text(FILE)), 3);
});

for (const code of ["ENOSPC", "EACCES"]) test(`a save that fails (${code}) leaves the file and the unsaved drawing`, async () => {
  const { app, text } = await drawnApp({ files: { [FILE]: document("a") }, fail: (method) => (method === "writeFileVerified" ? Object.assign(new Error(code), { code }) : null) });
  const tab = await app.loadFile(FILE);
  app.model.addElement(rect("mine"));
  assert.equal(await app.saveTab(tab), false);
  assert.equal(text(FILE), document("a"));
  assert.equal(tab.dirty, true);
  assert.equal(app.model.elementCount, 2);
});

test("Undo still works after looking at another tab", async () => {
  const { app } = await drawnApp();
  const first = app.newUntitledTab();
  app.model.addElement(rect("a"));
  app.model.addElement(rect("b"));
  const second = app.newUntitledTab();
  assert.equal(app.model.undo().undone, false, "the new tab has no history of its own");
  app.selectTab(first.id);
  app.model.undo();
  assert.equal(app.model.elementCount, 1);
  app.selectTab(second.id);
  app.selectTab(first.id);
  app.model.redo();
  assert.equal(app.model.elementCount, 2);
});
