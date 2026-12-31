// Commands of 0.4 that the browser tests of the editors don't run: through the shared executor, with their own check.
import test from "node:test";
import assert from "node:assert/strict";
import { createOfficeFixture } from "./office-fixture.mjs";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { OFFICE_TEMPLATES } from "../src/client/core/OfficeTemplates.js";

function open(app, docType, adapter) {
  app.documentTabs = [{ id: "t1", docType, dirty: false }]; app.tabs = app.documentTabs; app.activeTabId = "t1";
  app.tabAdapters.set("t1", adapter);
  return adapter;
}

test("office.document.new-from-template opens the template asked for, as its own kind of document", async (t) => {
  const app = createOfficeFixture(t), made = [];
  app.newUntitledTab = (docType, options) => { const tab = { id: `new-${made.length}`, docType }; made.push([docType, options]); app.documentTabs = app.tabs = [tab]; app.activeTabId = tab.id; return tab; };
  for (const [template, { docType }] of Object.entries(OFFICE_TEMPLATES)) {
    const answer = await app.createFromTemplate({ template });
    assert.equal(answer.verification.passed, true); assert.equal(answer.result.type, docType);
    assert.deepEqual(made.at(-1), [docType, { template }]);
  }
  await assert.rejects(app.createFromTemplate({ template: "poem" }), { code: "INVALID_COMMAND_INPUT" });
});

test("office.writer.track-changes turns tracking on and off in the editor, and fails when the editor didn't", async (t) => {
  const app = createOfficeFixture(t), adapter = open(app, "writer", Object.create(WriterEngineAdapter.prototype));
  let mode = "editing", works = true;
  adapter.editorApi = { getDocumentMode: () => mode, setDocumentMode: (next) => { if (works) mode = next; } };
  const shown = []; adapter.ribbonBar = { showTracking: (on) => shown.push(on) };
  assert.equal((await app.trackChanges({ on: true })).verification.passed, true); assert.equal(mode, "suggesting");
  assert.equal((await app.trackChanges({ on: false })).verification.passed, true); assert.equal(mode, "editing");
  assert.deepEqual(shown, [true, false], "the button in the toolbar follows");
  works = false;
  await assert.rejects(app.trackChanges({ on: true }), { code: "VERIFICATION_FAILED" });
});

test("office.pdf.marks lists marks with page, words and author, and says when the file is locked", async (t) => {
  const app = createOfficeFixture(t), all = [{ id: "m1", page: 2, kind: "highlight", text: "Total", author: "Anna", quads: [1] }, { id: "m2", page: 3, kind: "note", text: "x".repeat(900) }];
  open(app, "pdf", { marks: {}, lock: "signed", listMarks: async () => all, destroy() {} });
  const { result, verification } = await app.readPdfMarks({});
  assert.equal(verification.passed, true);
  assert.deepEqual([result.count, result.locked, result.marks[0]], [2, "signed", { id: "m1", page: 2, kind: "highlight", text: "Total", author: "Anna" }]);
  assert.equal(result.marks[1].text.length, 500, "a long note is cut");
});

test("office.sheets.rows-and-columns hands the lines to the sheet, and counts only when the document changed", async (t) => {
  const app = createOfficeFixture(t), asked = [];
  const adapter = open(app, "sheets", { ready: true, documentVersion: 1, destroy() {} });
  adapter.lines = { change(input) { asked.push(input); adapter.documentVersion += 1; app.currentTab.dirty = true; return { lines: input.lines }; } };
  adapter.tables = { adapter, explain: (error) => (error.code === "SHEET_LOCKED" ? "The sheet is protected" : "") };
  const move = { action: "move", lines: "5:7", before: "2" };
  assert.equal((await app.changeSheetLines(move)).verification.passed, true); assert.deepEqual(asked, [move]);
  app.currentTab.dirty = false; adapter.lines.change = () => ({});
  await assert.rejects(app.changeSheetLines({ action: "delete", lines: "C" }), { code: "VERIFICATION_FAILED" });
  adapter.lines.change = () => { throw Object.assign(new Error("raw"), { code: "SHEET_LOCKED" }); };
  await assert.rejects(app.changeSheetLines({ action: "delete", lines: "C" }), /The sheet is protected/u);
});

test("office.document.print opens the print window for what is on screen, only when it can be printed", async (t) => {
  const app = createOfficeFixture(t), adapter = open(app, "pdf", { printable: false, destroy() {} }), asked = [];
  app.printActiveDocument = async (options) => { asked.push(options); return true; };
  await assert.rejects(app.printDocument({}), { code: "CONTROL_NOT_ACTIONABLE" }); assert.equal(asked.length, 0);
  adapter.printable = true;
  assert.deepEqual((await app.printDocument({})).result, { printWindowOpened: true });
  assert.deepEqual(asked, [{ throwOnError: true }], "a failure is told, not swallowed");
});

test("office.pdf.present starts, turns and ends the presentation, and says so when none is running", async (t) => {
  const app = createOfficeFixture(t), acts = [];
  const presentation = { on: false, act(action) { acts.push(action); this.on = action !== "stop"; return { page: acts.length, pages: 3, presenting: this.on, wholeScreen: false }; } };
  const adapter = open(app, "pdf", { pdfDoc: null, presentation, destroy() {} });
  await assert.rejects(app.presentPdf({ action: "start" }), { code: "CONTROL_NOT_ACTIONABLE" }, "only with a PDF on screen");
  adapter.pdfDoc = {};
  await assert.rejects(app.presentPdf({ action: "next" }), { code: "NOT_PRESENTING" });
  assert.deepEqual((await app.presentPdf({ action: "start" })).result, { page: 1, pages: 3, presenting: true, wholeScreen: false });
  await app.presentPdf({ action: "next" });
  assert.equal((await app.presentPdf({ action: "stop" })).result.presenting, false);
  assert.deepEqual(acts, ["start", "next", "stop"]);
  await assert.rejects(app.presentPdf({ action: "fly" }), { code: "INVALID_COMMAND_INPUT" });
});
