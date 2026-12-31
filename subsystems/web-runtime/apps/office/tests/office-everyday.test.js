// What people do every day in Office, through the Assistant: each command runs through the shared executor with its own
// check. The editors behind it are the real ones in tests/browser/editors/everyday.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfficeFixture } from "./office-fixture.mjs";
import { foreignTabs, ownTabs } from "./own-tabs.mjs";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { HIGHLIGHTS, PAPER } from "../src/client/components/writer/WriterEdits.js";
import { currencyPattern, regionCurrency } from "../src/client/components/sheets/Currency.js";
import { ensureStyle, headingLevel } from "../src/client/components/writer/WriterStyles.js";
import { FORMATS, SheetLook } from "../src/client/components/sheets/SheetLook.js";
import { FORMAT_NAMES, HIGHLIGHT_NAMES, PAPER_NAMES } from "../src/client/components/OsOfficeApp.js";
import { documentReference } from "@appmage/app-sdk";

/** What office.state gives a command to name the open document by. */
const documentNow = app => documentReference(app, app.documentTabs[0]);

const at = place => fileURLToPath(new URL(place, import.meta.url));
/** What needs the person's yes, as the catalogue of the Assistant takes it from the source. */
const losesOf = async id => (await extractComponentCapabilities(at("../src/client/components/OsOfficeApp.js"), at("../../../../../"), { packageRoot: at("../src/client/") })).commands.find(command => command.id === id).loses;
const paragraph = (text, styleId) => ({ type: "paragraph", ...(styleId ? { formatting: { styleId } } : {}), content: [{ type: "run", content: [{ type: "text", text }] }] });
const table = rows => ({ type: "table", rows: rows.map(cells => ({ cells: cells.map(text => ({ content: [paragraph(text)] })) })) });
const writer = content => Object.assign(Object.create(WriterEngineAdapter.prototype), { currentDocument: { package: { document: { content } } }, documentVersion: 1, destroy() {} });

/** An open tab with this editor in it. */
function open(app, docType, adapter, more = {}) {
  app.documentTabs = app.tabs = [{ id: "t1", title: "a", docType, dirty: false, ...more }];
  app.activeTabId = "t1";
  adapter.destroy ||= () => {};
  app.tabAdapters.set("t1", adapter);
  app.activeWriterAdapter = () => (docType === "writer" ? adapter : null);
  return adapter;
}
/** An editor whose `part` notes what it was asked, and changes the document. */
function noted(app, docType, part, answers) {
  const asked = [], adapter = { documentVersion: 1, ready: true, editorView: () => ({}), pdfDoc: docType === "pdf" ? {} : undefined };
  adapter[part] = new Proxy({}, { get: (_, name) => (input) => { asked.push([name, input]); adapter.documentVersion += 1; app.currentTab.dirty = true; return answers?.[name] ?? {}; } });
  if (docType === "sheets") adapter.tables = { adapter };
  return { adapter: open(app, docType, adapter), asked };
}

test("the words of a table are read and found; what a tracked change deleted is not text any more", async t => {
  const app = createOfficeFixture(t), content = [paragraph("Offer", "Heading1"), table([["Item", "Price"], ["Tea", "4"]]), { type: "paragraph", content: [{ type: "deletion", content: [{ type: "run", content: [{ type: "text", text: "old" }] }] }, { type: "insertion", content: [{ type: "run", content: [{ type: "text", text: "new" }] }] }] }];
  const adapter = open(app, "writer", writer(content));
  const { result, verification } = await app.readWriterText({});
  assert.equal(verification.passed, true);
  assert.equal(result.text, "Offer\nItem\tPrice\nTea\t4\nnew");
  assert.deepEqual(result.headings, [{ level: 1, text: "Offer" }]);
  assert.equal(adapter.findText("Tea").matches, 1);
  assert.equal(adapter.findText("old").matches, 0);
  assert.match(adapter.plainText({ whole: true }), /old/u, "a file saved as text keeps what it held");
});

test("a long document is read to its end, part by part", async t => {
  const app = createOfficeFixture(t), long = Array.from({ length: 900 }, (_, index) => `Line ${index} of a long text`);
  open(app, "writer", writer(long.map(text => paragraph(text))));
  let text = "", from = 0, parts = 0;
  do { const { result } = await app.readWriterText({ from }); text += result.text; from = result.nextFrom; parts += 1; } while (from);
  assert.equal(text, long.join("\n"));
  assert.ok(parts > 1);
});

test("office.state lists the tabs and tells what the bar above the document says", t => {
  const app = createOfficeFixture(t);
  open(app, "writer", writer([paragraph("x")]), { path: "/home/a/a.docx", dirty: true, recovered: "crash", saveAsOnly: "permission" });
  app._conflicts.add("t1");
  const state = app.officeState(), { activeTab } = state.value ?? state;
  assert.deepEqual((state.value ?? state).tabs, [{ id: "t1", title: "a", type: "writer", path: "/home/a/a.docx", dirty: true, document: documentNow(app) }]);
  assert.deepEqual([activeTab.changedOnDisk, activeTab.recoveredWork, activeTab.saveAsOnly], [true, "crash", "permission"]);
});

test("a save that wrote the file is not called failed because somebody typed meanwhile", async t => {
  const app = createOfficeFixture(t);
  open(app, "writer", { documentVersion: 1 }, { path: "/home/a/a.docx", dirty: true });
  app._saveTab = async tab => { tab.writes = 1; return false; };
  await assert.rejects(app.saveDocument({}), { code: "DOCUMENT_CHANGED_WHILE_SAVING" });
  app._saveTab = async () => false;
  await assert.rejects(app.saveDocument({}), { code: "DOCUMENT_SAVE_FAILED" });
});

test("office.document.open opens a file that is there, and tells when Office can't show it", async t => {
  const app = createOfficeFixture(t), opened = [];
  app.homeFolder = async () => "/home/a";
  app.documentFiles.info = async file => (file.includes("none") ? null : {});
  app.loadFile = async file => { opened.push(file); open(app, "writer", { editorView: () => ({}) }, { path: file, ...(file.endsWith(".odt") ? { unopened: "DOCUMENT_UNSUPPORTED" } : {}) }); };
  const { result, verification } = await app.openDocumentFile({ path: "~/a.docx" });
  assert.deepEqual([verification.passed, result.path, result.type, result.cannotShow], [true, "/home/a/a.docx", "writer", null]);
  assert.equal((await app.openDocumentFile({ path: "/home/a/b.odt" })).result.cannotShow, "DOCUMENT_UNSUPPORTED");
  await assert.rejects(app.openDocumentFile({ path: "/home/a/none.docx" }), { code: "DOCUMENT_NOT_FOUND" });
  await assert.rejects(app.openDocumentFile({ path: "a.docx" }), { code: "DOCUMENT_PATH_INVALID" });
  await assert.rejects(app.openDocumentFile({ path: "/home/a/../b.docx" }), { code: "DOCUMENT_PATH_INVALID" });
  assert.deepEqual(opened, ["/home/a/a.docx", "/home/a/b.odt"]);
});

test("office.document.undo says when there was nothing to undo", async t => {
  const app = createOfficeFixture(t), adapter = open(app, "sheets", { ready: true, documentVersion: 1, undo() { adapter.documentVersion += 1; }, redo() {} });
  assert.equal((await app.undoChange({})).verification.passed, true);
  await assert.rejects(app.undoChange({ redo: true }), { code: "NOTHING_TO_UNDO" });
});

test("office.document.choose-version keeps the unsaved work, or loads the file only with the person's yes", async t => {
  const app = createOfficeFixture(t);
  assert.deepEqual(await losesOf("office.document.choose-version"), { version: "file" });
  open(app, "sheets", { ready: true }, { path: "/home/a/a.xlsx", dirty: true });
  await assert.rejects(app.chooseVersion({ version: "mine" }), "only when the file changed");
  app._conflicts.add("t1"); app._pendingDisk = { t1: "b3RoZXI=" };
  assert.equal((await app.chooseVersion({ version: "mine" })).verification.passed, true);
  assert.deepEqual([app.currentTab.keepOther, app.currentTab.dirty], [true, true]);
  app._conflicts.add("t1"); app.mountEditor = () => {}; app._renderTabStrip = () => {}; app.recovery.forget = async () => {};
  const document = documentNow(app);
  await assert.rejects(app.chooseVersion({ version: "file" }), { code: "INVALID_COMMAND_INPUT" });
  app.markTabDirty(app.currentTab, true);
  await assert.rejects(app.chooseVersion({ version: "file", document }), { code: "STALE_TARGET" }, "something was typed after the question");
  assert.equal(app.currentTab.dirty, true);
  assert.equal((await app.chooseVersion({ version: "file", document: documentNow(app) })).verification.passed, true);
  assert.deepEqual([app.currentTab.content, app.currentTab.dirty], ["b3RoZXI=", false]);
});

test("office.tab.close never loses unsaved work without leave", async t => {
  const app = createOfficeFixture(t), closed = [];
  assert.deepEqual(await losesOf("office.tab.close"), { discardChanges: true });
  open(app, "writer", {}, { dirty: true });
  app.recovery.giveUp = async () => {};
  app.closeTab = async id => { closed.push([id, app.currentTab.dirty]); app.documentTabs = app.tabs = []; };
  await assert.rejects(app.closeDocument({ tabId: "t1" }), { code: "UNSAVED_CHANGES" });
  await assert.rejects(app.closeDocument({ tabId: "t2" }), { code: "TAB_NOT_FOUND" });
  assert.deepEqual(closed, []);
  await assert.rejects(app.closeDocument({ tabId: "t1", discardChanges: true }), { code: "INVALID_COMMAND_INPUT" });
  const document = documentNow(app);
  app.currentTab.changes = 5;
  await assert.rejects(app.closeDocument({ tabId: "t1", discardChanges: true, document }), { code: "STALE_TARGET" }, "something was typed after the question");
  assert.deepEqual(closed, []);
  // typed while the copy was given up: the tab stays, and so does its copy
  const kept = [];
  app.recovery.keepAgain = async () => { kept.push("again"); };
  app.recovery.giveUp = async () => { app.markTabDirty(app.currentTab, true); };
  await assert.rejects(app.closeDocument({ tabId: "t1", discardChanges: true, document: documentNow(app) }), { code: "STALE_TARGET" });
  assert.deepEqual([closed, kept, app.currentTab.dirty], [[], ["again"], true]);
  app.recovery.giveUp = async () => {};
  assert.equal((await app.closeDocument({ tabId: "t1", discardChanges: true, document: documentNow(app) })).verification.passed, true);
  assert.deepEqual(closed, [["t1", false]]);
});

test("office.document.view changes the view and says what this kind of document has", async t => {
  const app = createOfficeFixture(t), adapter = open(app, "sheets", { ready: true, setView({ zoom }) { adapter.zoom = zoom; }, view: () => ({ zoom: adapter.zoom }) });
  assert.equal((await app.changeView({ zoom: 150 })).result.zoom, 150);
  await assert.rejects(app.changeView({ rotation: 90 }), { code: "VIEW_NOT_HERE" });
});

test("the commands for Writer hand their input to the document and count only when it changed", async t => {
  const app = createOfficeFixture(t), page = { widthMm: 297, orientation: "landscape" };
  const { adapter, asked } = noted(app, "writer", "edits", { comments: [{ id: 1 }], changes: [{ number: 1, kind: "insertion", from: 1, to: 2 }], page, setPage: page });
  for (const [name, input, method] of [["formatWriterText", { text: "a", bold: true }, "format"], ["replaceWriterText", { text: "a", with: "b" }, "replace"], ["changeWriterComment", { action: "add", about: "a", text: "b" }, "comment"], ["settleWriterChanges", { accept: true }, "settleChanges"], ["setUpWriterPage", { paper: "a4" }, "setPage"]]) {
    asked.length = 0;
    const { result, verification } = await app[name](input);
    assert.deepEqual(asked[0], [method, input], name);
    assert.deepEqual([verification.passed, result.tabId], [true, "t1"], name);
  }
  asked.length = 0;
  assert.equal((await app.insertIntoWriter({ kind: "table", rows: [["a"]] })).result.kind, "table");
  assert.deepEqual(asked[0], ["insert", { kind: "table", rows: [["a"]], picture: null }]);
  await assert.rejects(app.insertIntoWriter({ kind: "picture", path: "/etc/passwd" }), { code: "PICTURE_PATH_INVALID" });
  assert.equal((await app.readWriterComments({})).result.count, 1);
  assert.deepEqual((await app.readWriterChanges({})).result.changes, [{ number: 1, kind: "insertion" }]);
  adapter.edits = { format: () => { app.currentTab.dirty = false; return {}; } };
  await assert.rejects(app.formatWriterText({ text: "a", bold: true }), { code: "VERIFICATION_FAILED" });
  await assert.rejects(app.formatWriterText({ size: 0 }), { code: "INVALID_COMMAND_INPUT" });
});

/** A workbook as the look and the sheets need it; the engine notes its commands. */
function workbook(cellData = {}) {
  const sheets = { s1: { id: "s1", name: "Shop", rowCount: 50, columnCount: 10, cellData }, s2: { id: "s2", name: "Costs", rowCount: 50, columnCount: 10, cellData: {} } }, asked = [];
  const adapter = { ready: true, documentVersion: 1, commitPending() {}, t: text => text, asked, commands: { syncExecuteCommand() {} },
    currentWorkbook: { getUnitId: () => "u", getActiveSheet: () => ({ getSheetId: () => "s1", getName: () => "Shop" }), getSnapshot: () => ({ styles: {} }) },
    cells: { workbook: { sheets, sheetOrder: ["s1", "s2"] }, _sheet: name => Object.values(sheets).find(sheet => sheet.name === (name ?? "Shop")) },
    async ask(id, params) { asked.push([id, params]); adapter.documentVersion += 1; adapter.changed?.(params); } };
  adapter.look = new SheetLook(adapter); adapter.tables = { adapter };
  return adapter;
}

test("office.sheets.format styles the cells asked for, and refuses to lose the content of merged cells", async t => {
  const app = createOfficeFixture(t), adapter = open(app, "sheets", workbook({ 0: { 0: { v: "a" }, 1: { v: "b" } } }));
  adapter.changed = ({ value }) => { app.currentTab.dirty = true; if (value) Object.assign(adapter.cells.workbook.sheets.s1.cellData[0][0], value[0][0]); };
  assert.equal((await app.formatSheet({ range: "A1:B2", bold: true, fill: "#FF0000" })).verification.passed, true);
  const [id, { value }] = adapter.asked[0];
  assert.equal(id, "sheet.command.set-range-values");
  assert.deepEqual(value[1][1], { s: { bl: 1, bg: { rgb: "#FF0000" } } });
  adapter.asked.length = 0;
  await assert.rejects(app.formatSheet({ range: "A1:B1", merge: true }), { code: "CELLS_NOT_EMPTY" });
  await assert.rejects(app.formatSheet({ range: "A1:Z999", bold: true }), { code: "CELL_OUTSIDE" });
  await assert.rejects(app.formatSheet({ range: "A1" }), { code: "NOTHING_TO_CHANGE" });
  await assert.rejects(app.formatSheet({ range: "A1", color: "red" }), { code: "COLOR_INVALID" });
  adapter.table = {};
  await assert.rejects(app.formatSheet({ range: "A1", bold: true }), { code: "FORMAT_NOT_KEPT" });
  assert.deepEqual(adapter.asked, []);
});

test("office.sheets.sheet gives sheets only names that every program takes, and never deletes the last one", async t => {
  const app = createOfficeFixture(t), adapter = open(app, "sheets", workbook()), { workbook: book } = adapter.cells;
  adapter.changed = ({ name }) => { app.currentTab.dirty = true; if (name) book.sheets.s2.name = name; };
  assert.deepEqual((await app.changeSheets({ action: "rename", sheet: "Costs", name: "Income" })).result.sheets, ["Shop", "Income"]);
  for (const name of ["a/b", " ", "'x"]) await assert.rejects(app.changeSheets({ action: "add", name }), { code: "SHEET_NAME_INVALID" });
  await assert.rejects(app.changeSheets({ action: "rename", name: "INCOME" }), { code: "SHEET_NAME_TAKEN" });
  await assert.rejects(app.changeSheets({ action: "move", position: 9 }), { code: "SHEET_POSITION" });
  book.sheetOrder = ["s1"];
  await assert.rejects(app.changeSheets({ action: "delete" }), { code: "LAST_SHEET" });
});

test("office.pdf.draw puts the line on the page in front, else on the page given", async t => {
  const app = createOfficeFixture(t), drawn = [];
  open(app, "pdf", { pdfDoc: {}, marks: {}, currentPage: 3, async drawLine(input) { drawn.push({ id: `m${drawn.length}`, kind: "drawing", ...input }); return drawn.at(-1); }, listMarks: async () => drawn });
  const { result, verification } = await app.drawInPdf({ points: [[0, 0], [1, 1]] });
  assert.deepEqual([verification.passed, result.marks[0].page, result.marks[0].kind], [true, 3, "drawing"]);
  await assert.rejects(app.drawInPdf({ points: [[0, 0], [2, 1]] }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(app.drawInPdf({ points: [[0, 0]] }), { code: "POINTS_INVALID" });
});

test("the picture button chooses a file, never asks for an address, and says when a file is no picture", async t => {
  const app = createOfficeFixture(t), told = [], inserted = [];
  app.showFileSelectorDialog = async (mode, endings) => { told.push([mode, endings.includes(".png")]); return "/home/a/a.png"; };
  app._alert = async words => told.push(words);
  app._pictureFrom = async () => ({ src: "data:" });
  await app.choosePicture({ insertPicture: picture => inserted.push(picture) });
  assert.deepEqual([told, inserted], [[["open-file", true]], [{ src: "data:" }]]);
  app._pictureFrom = async () => { throw Object.assign(new Error("x"), { code: "PICTURE_UNREADABLE" }); };
  await app.choosePicture({ insertPicture() {} });
  assert.match(told.at(-1), /could not be inserted/u);
});

test("a new document or spreadsheet opens in a tab of its own, and a refused file leaves none behind", async t => {
  const app = createOfficeFixture(t), closed = [];
  app._renderTabStrip = () => {};
  app.newUntitledTab = docType => { const tab = { id: `n-${docType}`, docType }; app.documentTabs = app.tabs = [tab]; app.activeTabId = tab.id; return tab; };
  assert.equal((await app.createWriter({})).verification.passed, true);
  app._editorOf = async () => ({});
  assert.equal((await app.createSheet({ rows: [["a", "1"]] })).verification.passed, true);
  assert.equal(app.currentTab.dirty, true);
  app._saveTab = async () => { throw Object.assign(new Error("x"), { code: "FILE_EXISTS" }); };
  app.closeTab = async id => closed.push(id);
  await assert.rejects(app.createSheet({ path: "/home/a/a.xlsx" }), { code: "FILE_EXISTS" });
  assert.deepEqual(closed, ["n-sheets"]);
});

test("a new spreadsheet whose file was written stays open when somebody typed meanwhile", async t => {
  const app = createOfficeFixture(t), closed = [];
  app._renderTabStrip = () => {};
  app.newUntitledTab = docType => { const tab = { id: "n", docType }; app.documentTabs = app.tabs = [tab]; app.activeTabId = "n"; return tab; };
  app._editorOf = async () => ({}); app.closeTab = async id => closed.push(id);
  app._saveTab = async tab => { tab.writes = 1; tab.dirty = true; return false; };
  await assert.rejects(app.createSheet({ path: "/home/a/a.xlsx" }), { code: "DOCUMENT_CHANGED_WHILE_SAVING" });
  assert.deepEqual([closed, app.currentTab.dirty], [[], true], "what was typed is still there");
});

test("office.document.open-with asks the desktop for the window and tells whether it came up", async t => {
  const app = createOfficeFixture(t), asked = [];
  open(app, "writer", {}, { path: "/home/a/a.docx" });
  app.rpc = async (...call) => { asked.push(call); return { shown: true }; };
  assert.deepEqual((await app.openActiveFileWith({})).result, { path: "/home/a/a.docx", shown: true, starting: false });
  assert.deepEqual(asked, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath: "/home/a/a.docx" }]]);
});

test("cells are read, filled, sorted and filtered through the spreadsheet on screen", async t => {
  const app = createOfficeFixture(t), asked = [], filters = new Map(), note = (name, answer) => input => { asked.push([name, input]); return answer; };
  class Tables { static cellOf(cell) { return { cell }; } }
  const adapter = open(app, "sheets", { ready: true, documentVersion: 1 });
  adapter.cells = { read: note("read", { rows: [["a"]] }), write(input) { app.currentTab.dirty = true; return note("write", { cells: 1 })(input); }, holds: () => holds };
  let holds = true;
  adapter.tables = Object.assign(new Tables(), { adapter, sheetId: "s1", filters, explain: () => null, sort(input) { app.currentTab.dirty = true; return note("sort", { moved: 2 })(input); }, filterValues(input) { filters.set("s1", {}); return note("filter", { shown: 1 })(input); }, showAll: () => filters.clear() });
  assert.deepEqual((await app.readSheet({ range: "A1" })).result.rows, [["a"]]);
  assert.equal((await app.writeSheet({ cell: "A1", rows: [["b"]] })).verification.passed, true);
  assert.equal((await app.sortSheet({ cell: "B2", descending: true })).verification.passed, true);
  assert.equal((await app.filterSheet({ cell: "A2", values: ["b"] })).verification.passed, true);
  assert.equal((await app.showAllSheetRows({})).verification.passed, true);
  assert.deepEqual(asked, [["read", { range: "A1" }], ["write", { cell: "A1", rows: [["b"]] }], ["sort", { cell: { cell: "B2" }, descending: true, headings: null }], ["filter", { cell: "A2", values: ["b"] }]]);
  holds = false;
  await assert.rejects(app.writeSheet({ cell: "A1", rows: [["c"]] }), { code: "VERIFICATION_FAILED" });
});

test("a PDF is searched and read, and marks count only when they are on their page", async t => {
  const app = createOfficeFixture(t), marks = [], put = mark => { marks.push(mark); return mark; };
  const pdf = open(app, "pdf", { pdfDoc: {}, marks: {}, matches: [], async searchWords() { this.matches = [{ page: 1 }]; return this.matches; }, readPages: async () => ({ pages: [{ page: 1, text: "x" }] }), listMarks: async () => [...marks],
    highlightWords: async () => [put({ id: "h", page: 1, kind: "highlight" })], addNote: async ({ text }) => put({ id: "n", page: 1, kind: "note", text }), removeMarks: async ids => ids.map(id => marks.splice(marks.findIndex(mark => mark.id === id), 1)[0]) });
  assert.equal((await app.searchPdf({ text: "x" })).result.count, 1);
  await assert.rejects(app.searchPdf({ text: " " }), { code: "INVALID_SEARCH_QUERY" });
  assert.equal((await app.readPdf({ from: 1 })).result.pages[0].text, "x");
  assert.equal((await app.highlightPdf({ text: "x" })).verification.passed, true);
  assert.equal((await app.notePdf({ text: "look" })).verification.passed, true);
  assert.equal((await app.removePdfMarks({ ids: ["h"] })).verification.passed, true);
  assert.deepEqual(marks.map(({ id }) => id), ["n"]);
  pdf.highlightWords = async () => [{ id: "gone", page: 1, kind: "highlight" }];
  await assert.rejects(app.highlightPdf({ text: "x" }), { code: "VERIFICATION_FAILED" });
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const { COMMAND_JOBS, HUMAN_JOBS, JOBS } = await import("../../../../../scripts/test/office-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  const shared = plan.qualification.checks.find(({ id }) => id === "shared-tabs").jobs;   // tried by the script every app with tabs shares
  assert.deepEqual([...JOBS, ...shared].sort(), jobs);
  const source = await readFile(new URL("../src/client/components/OsOfficeApp.js", import.meta.url), "utf8");
  const commands = [...source.matchAll(/command\(\{\s*id: "([^"]+)"/gu)].map(([, id]) => id).sort();
  assert.deepEqual(Object.keys({ ...COMMAND_JOBS, ...HUMAN_JOBS }).filter(id => id.startsWith("office.")).sort(), commands, "a new command is a new job");
});

test("the live script starts only when nobody uses Office, and its PDF holds the words it looks for", async () => {
  const { startPreflight } = await import("../../../../../scripts/test/office-live-contract.mjs"), { smallPdf } = await import("../../../../../scripts/test/small-pdf.mjs");
  assert.equal(startPreflight({ windows: [], controllers: [] }).safe, true);
  assert.equal(startPreflight({ windows: [{}], controllers: [] }).safe, false);
  assert.equal(startPreflight({ windows: null, controllers: [] }).safe, false);
  const file = smallPdf(["40 euros (net)"]), start = Number(/startxref\n(\d+)/u.exec(file)[1]);
  assert.equal(file.slice(start, start + 4), "xref");
  assert.match(file, /40 euros \\\(net\\\)/u);
});

test("the marker colours, papers and number formats of the commands are those the editors take", () => {
  assert.deepEqual([HIGHLIGHT_NAMES, PAPER_NAMES, FORMAT_NAMES], [[...HIGHLIGHTS], Object.keys(PAPER), [...FORMATS]]);
});

for (const [what, tab, bar] of [["recovered work", { recovered: "crash" }, null], ["a copy that didn't open", {}, { giveUp: async () => { throw new Error("must not be given up"); } }]]) {
  test(`Discard Changes for ${what}: what was typed while the question was open is not lost`, async t => {
    const app = createOfficeFixture(t), told = [], reloaded = [];
    open(app, "writer", {}, { dirty: true, path: "/home/a/a.docx", ...tab, ...(bar ? { copyAside: bar } : {}) });
    app._renderTabStrip = () => {}; app._alert = async words => { told.push(words); }; app._reloadTab = item => reloaded.push(item.id);
    let discard;
    app.changeBar = { show: (_words, buttons) => { discard = buttons.find(({ id }) => id === "discard"); }, hide() {} };
    app._refreshChangeBar();
    app.confirmDialog = async () => { app.markTabDirty(app.documentTabs[0], true); return true; };
    await discard.run();
    assert.deepEqual([reloaded, told.length], [[], 1]);
    if (bar) return assert.equal(app.currentTab.copyAside, bar);
    app.confirmDialog = async () => true;
    await discard.run();
    assert.deepEqual(reloaded, ["t1"]);
  });
}

test("Save As over a file by the Assistant means the document it looked at", async t => {
  const app = createOfficeFixture(t), saved = [];
  open(app, "sheets", { ready: true, canSave: () => true }, { path: "/home/a/a.xlsx", dirty: true });
  app._newFilePath = async asked => asked; app._saveForCommand = async (tab, path) => { saved.push([tab.id, path]); return { tabId: tab.id, path }; }; app.verifySavedDocument = () => ({ passed: true });
  const document = documentNow(app), input = { path: "/home/a/b.xlsx", onConflict: "replace" };
  await assert.rejects(app.saveDocumentAs(input), { code: "INVALID_COMMAND_INPUT" });
  app.documentTabs.push({ id: "t2", title: "b", docType: "sheets", path: "/home/a/c.xlsx" }); app.tabAdapters.set("t2", { ready: true, destroy() {} }); app.activeTabId = "t2";
  await assert.rejects(app.saveDocumentAs({ ...input, document }), { code: "STALE_TARGET" }, "another tab came to the front");
  app.activeTabId = "t1";
  assert.equal((await app.saveDocumentAs({ ...input, document })).verification.passed, true);
  assert.deepEqual(saved, [["t1", "/home/a/b.xlsx"]]);
});

test("an amount is in the currency of the person's region, or in the one that is named", async t => {
  const pattern = tag => currencyPattern(regionCurrency(tag), tag);
  assert.deepEqual([undefined, "en-US", "en-IN", "de-DE", "ja-JP", "en-GB"].map(pattern), ['"$"#,##0.00', '"$"#,##0.00', '"₹"#,##0.00', '#,##0.00 "€"', '"￥"#,##0', '"£"#,##0.00']);
  assert.equal(regionCurrency("en-AQ"), null);
  assert.throws(() => currencyPattern(null, "en-AQ"), { code: "CURRENCY_UNKNOWN" });
  assert.throws(() => currencyPattern("XQQ"), { code: "CURRENCY_UNKNOWN" });
  const app = createOfficeFixture(t), adapter = open(app, "sheets", workbook({ 0: { 0: { v: 5 } } }));
  adapter.changed = ({ value }) => { app.currentTab.dirty = true; if (value) Object.assign(adapter.cells.workbook.sheets.s1.cellData[0][0], value[0][0]); };
  assert.equal((await app.formatSheet({ range: "A1", currency: "eur" })).verification.passed, true);
  assert.equal(adapter.cells.workbook.sheets.s1.cellData[0][0].s.n.pattern, '"€"#,##0.00');
  assert.equal((await app.formatSheet({ range: "A1", number: "currency" })).verification.passed, true);
  assert.equal(adapter.cells.workbook.sheets.s1.cellData[0][0].s.n.pattern, '"$"#,##0.00');
});

test("the live script closes only what it opened, and stops when the account has work of its own in Office", () => {
  const folder = "/home/a/Documents/appmage-live-office-x1", made = new Set(["new"]);
  const own = { id: "o", path: `${folder}/offer.docx`, dirty: true }, fresh = { id: "new", path: null, dirty: true }, empty = { id: "e", path: null, dirty: false };
  const recovered = { id: "r", path: null, dirty: true }, letter = { id: "l", path: "/home/a/Documents/letter.docx", dirty: true }, beside = { id: "b", path: `${folder}2/a.docx`, dirty: false };
  const tabs = [own, fresh, empty, recovered, letter, beside];
  assert.deepEqual(ownTabs(tabs, folder, made), [own, fresh]);
  assert.deepEqual(foreignTabs(tabs, folder, made), [recovered, letter, beside]);
  assert.deepEqual(foreignTabs([empty], folder), []);
});

test("a heading takes the style the document calls so, whatever its id; only a document without one gets ours", () => {
  const own = { styleId: "berschrift1", type: "paragraph", name: "Heading 1" }, normal = { styleId: "Standard", type: "paragraph", name: "Normal", default: true };
  const document = { package: { styles: { styles: [normal, own] } } }, before = document.package.styles;
  assert.equal(ensureStyle(document, "Heading1"), "berschrift1");
  assert.equal(document.package.styles, before, "nothing is added");
  assert.equal(ensureStyle(document, "Heading5"), "Heading5");
  assert.deepEqual(document.package.styles.styles.map(({ styleId }) => styleId), ["Standard", "berschrift1", "Heading5"]);
  assert.notEqual(document.package.styles, before, "the editor remembers what it read by the list itself");
  assert.deepEqual(["berschrift1", "Heading5", "Heading2", "Standard", undefined].map(id => headingLevel(document, id)), [1, 5, 2, 0, 0]);
  const read = writer([paragraph("Angebot", "berschrift1"), paragraph("Text")]);
  read.currentDocument.package.styles = before;
  assert.deepEqual(read.headings(), [{ level: 1, text: "Angebot" }]);
});
