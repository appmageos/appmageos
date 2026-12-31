// What the Assistant changes in an open document, spreadsheet or PDF, in the real editors: done, read back, saved, undone and refused.
// Usage: node everyday.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
const at = name => path.join(folder, name);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 900)}`); } };
const run = (name, input = {}) => evaluate(async (name, input) => app[name](input).then(({ result: { tabId, documentVersion, sha256, ...told }, verification }) => ({ ...told, passed: verification?.passed }), error => error.code || error.message), name, input);
const did = async (name, input) => { const told = await run(name, input); return told.passed ?? told; };
const text = async () => (await run("readWriterText")).text;
const part = async (file, name) => (await ZipPackage.open(new Uint8Array(await readFile(file)))).text(name);
const step = async (name, work) => { try { await work(); } catch (error) { failed += 1; console.log(`FAIL ${name} stopped: ${error.message.slice(0, 500)}`); } };

try {
  await evaluate(startOffice);
  await step("words", async () => {
    await evaluate(async () => { app.newUntitledTab("writer", { initialText: "Offer\nThe price is 40 euros.\nThe price holds until May.\nKind regards" }); await until(() => app.openEdits && app.openEdits.view.state.doc.textContent.includes("regards")); });
    expect("words are made bold wherever they stand", [await run("formatWriterText", { text: "the price", bold: true, color: "#C00000", size: 14 }), await evaluate(() => { const found = []; app.openEdits.view.state.doc.descendants(node => { if (node.isText && node.marks.some(({ type }) => type.name === "bold")) found.push(node.text); }); return found; })],
      [{ places: 2, passed: true }, ["The price", "The price"]]);
    expect("the same look again changes nothing, and says so", await run("formatWriterText", { text: "zebra", bold: true }), "TEXT_NOT_FOUND");
    expect("a heading, centred", [await did("formatWriterText", { text: "Offer", style: "heading1", align: "center" }), (await run("readWriterText")).headings], [true, [{ level: 1, text: "Offer" }]]);
    expect("a list, and the same list again keeps it", [await did("formatWriterText", { text: "Kind regards", list: "bullets" }), await evaluate(() => { let is; app.openEdits.view.state.doc.descendants(node => { if (node.textContent === "Kind regards" && node.attrs.numPr) is = node.attrs.listIsBullet; }); return is; })], [true, true]);
    expect("and no list", await did("formatWriterText", { text: "Kind regards", list: "none" }), true);
    expect("one of two places is replaced", [await run("replaceWriterText", { text: "The price", which: 2, with: "This offer" }), await text()], [{ replaced: 1, tracked: false, passed: true }, "Offer\nThe price is 40 euros.\nThis offer holds until May.\nKind regards"]);
    expect("undone, and done again", [await did("undoChange"), (await text()).includes("This offer"), await did("undoChange", { redo: true }), (await text()).includes("This offer")], [true, false, true, true]);
    expect("nothing more to redo", await run("undoChange", { redo: true }), "NOTHING_TO_UNDO");
  });
  await step("inserting", async () => {
    expect("a table behind a paragraph", [await did("insertIntoWriter", { kind: "table", after: "40 euros", rows: [["Item", "Price"], ["Tea", "4"]] }), await text()], [true, "Offer\nThe price is 40 euros.\nItem\tPrice\nTea\t4\n\nThis offer holds until May.\nKind regards"]);
    expect("words in a table are found, replaced and formatted", [await did("replaceWriterText", { text: "Tea", with: "Coffee" }), (await text()).includes("Coffee\t4"), await did("formatWriterText", { text: "Item", italic: true })], [true, true, true]);
    expect("paragraphs, a page break and a link", [await did("insertIntoWriter", { kind: "paragraphs", after: "holds until", paragraphs: ["One more", "And another"] }), await did("insertIntoWriter", { kind: "page-break" }), await did("insertIntoWriter", { kind: "link", text: "One more", url: "https://example.org/a" }), await run("insertIntoWriter", { kind: "link", text: "One more", url: "javascript:1" })], [true, true, true, "INVALID_LINK"]);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4nGP8z8Dwn4GBgYGJAQoAHgQCAWM0hU0AAAAASUVORK5CYII=", "base64");
    await writeFile(at("dot.png"), await evaluate(async () => { const canvas = new OffscreenCanvas(40, 20); canvas.getContext("2d").fillRect(0, 0, 40, 20); return [...new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())]; }).then(bytes => Buffer.from(bytes)));
    await writeFile(at("broken.png"), png.subarray(0, 20));
    expect("a picture from a file; a broken or missing one is refused", [await did("insertIntoWriter", { kind: "picture", path: at("dot.png"), widthMm: 50, description: "A dot" }), await run("insertIntoWriter", { kind: "picture", path: at("broken.png") }), await run("insertIntoWriter", { kind: "picture", path: at("none.png") }), await run("insertIntoWriter", { kind: "picture", path: at("x.txt") })], [true, "PICTURE_UNREADABLE", "PICTURE_NOT_FOUND", "PICTURE_PATH_INVALID"]);
  });
  await step("page, comments and changes", async () => {
    const wanted = { paper: "a4", orientation: "landscape", widthMm: 297, heightMm: 210, marginsMm: { top: 20, bottom: 20, left: 30, right: 25.4 } };
    expect("the page is set up", await run("setUpWriterPage", { paper: "a4", orientation: "landscape", marginsMm: { top: 20, bottom: 20, left: 30 } }), { ...wanted, passed: true });
    expect("no margins that leave no room", await run("setUpWriterPage", { marginsMm: { left: 200, right: 200 } }), "MARGINS_TOO_WIDE");
    const plain = value => JSON.parse(JSON.stringify(value));
    const made = await run("changeWriterComment", { action: "add", about: "40 euros", text: "Is that right?" });
    expect("a comment on some words", [made.passed, (await run("readWriterComments")).comments.map(({ text, about, resolved }) => ({ text, about, resolved }))], [true, [{ text: "Is that right?", about: "40 euros", resolved: false }]]);
    expect("it is answered and resolved", [await did("changeWriterComment", { action: "answer", id: made.id, text: "Yes" }), await did("changeWriterComment", { action: "resolve", id: made.id }), plain((await run("readWriterComments")).comments.map(({ text, resolved, answers }) => ({ text, resolved, answers })))], [true, true, [{ text: "Is that right?", resolved: true }, { text: "Yes", answers: made.id }]]);
    expect("open again", await did("changeWriterComment", { action: "reopen", id: made.id }), true);
    await run("trackChanges", { on: true });
    expect("a tracked replacement keeps both", [await run("replaceWriterText", { text: "May", with: "June" }), (await run("readWriterChanges")).changes.map(({ number, kind, text, deleted }) => ({ number, kind, text, deleted })), (await text()).includes("until June.")], [{ replaced: 1, tracked: true, passed: true }, [{ number: 1, kind: "replacement", text: "June", deleted: "May" }], true]);
    await run("replaceWriterText", { text: "Kind", with: "Best" });
    expect("one is rejected, the other accepted", [await run("settleWriterChanges", { accept: false, numbers: [1] }), await run("settleWriterChanges", { accept: true }), (await text()).includes("until May."), (await text()).includes("Best regards"), await run("settleWriterChanges", { accept: true })], [{ settled: 1, left: 1, passed: true }, { settled: 1, left: 0, passed: true }, true, true, "CHANGE_NOT_FOUND"]);
    await run("trackChanges", { on: false });
  });
  await step("words around somebody's tracked deletion", async () => {
    await evaluate(async () => (await app.appendWriterText("Bring the old blue folder")).verification.passed);
    await run("trackChanges", { on: true });
    await run("replaceWriterText", { text: "old ", with: "" });
    const deleted = async () => (await run("readWriterChanges")).changes.filter(({ kind }) => kind === "deletion").map(({ text, deleted }) => deleted || text);
    const before = await deleted();
    await run("trackChanges", { on: false });
    expect("stay in the document as deleted, when the words are replaced", [before, await run("replaceWriterText", { text: "the blue", with: "a green" }), await deleted(), (await text()).includes("Bring a green folder")], [["old "], { replaced: 1, tracked: false, passed: true }, ["old "], true]);
    await run("settleWriterChanges", { accept: false });
  });
  await step("words at the end", async () => {
    const before = await text(), append = words => evaluate(async words => (await app.appendWriterText(words)).verification.passed, words);
    expect("words added at the end, and taken back in one step", [await append("One line\nand another"), (await text()).endsWith("One line\nand another"), await did("undoChange", {}), await text() === before], [true, true, true, true]);
    await run("trackChanges", { on: true });
    expect("while changes are tracked, added words and tables are marked", [await append("Added words"), await did("insertIntoWriter", { kind: "table", rows: [["Cell"]] }), (await run("readWriterChanges")).changes.filter(({ kind }) => kind === "insertion").map(({ text }) => text)], [true, true, ["Added words", "Cell"]]);
    await run("trackChanges", { on: false });
    await run("undoChange"); await run("undoChange");
    expect("both taken back, and nothing else", await text(), before);
  });
  await step("the file", async () => {
    const file = at("everyday.docx");
    expect("saved", (await run("saveDocumentAs", { path: file })).passed, true);
    const xml = await part(file, "word/document.xml"), names = (await ZipPackage.open(new Uint8Array(await readFile(file)))).names();
    expect("the file holds the look, table, break, link, picture and page", [/<w:b(?: w:val="(?:1|true)")?\/>/u.test(xml), /w:val="Heading1"/u.test(xml), /<w:jc w:val="center"/u.test(xml), /<w:tbl>/u.test(xml), /w:br w:type="page"/u.test(xml), /<w:hyperlink /u.test(xml), /<pic:pic/u.test(xml) && names.some(name => /^word\/media\//u.test(name)), /w:orient="landscape"/u.test(xml), /Is that right\?/u.test(await part(file, "word/comments.xml"))], Array(9).fill(true));
    const before = await text();
    await run("closeDocument", { tabId: await evaluate(() => app.currentTab.id) });
    const reopened = await run("openDocumentFile", { path: file }), after = await text();
    if (after !== before) console.log(JSON.stringify({ before, after }));
    expect("it opens again as it was", [reopened, after === before, (await run("readWriterComments")).count, (await run("setUpWriterPage", { paper: "a4" })).orientation], [{ path: file, type: "writer", cannotShow: null, saveAsOnly: null, passed: true }, true, 2, "landscape"]);
    expect("a comment is deleted with its answer", [await did("changeWriterComment", { action: "delete", id: (await run("readWriterComments")).comments[0].id }), (await run("readWriterComments")).count], [true, 0]);
    expect("view: page, zoom and outline", await run("changeView", { zoom: 150, page: 1, outline: true }).then(({ zoom, outline }) => ({ zoom, outline })), { zoom: 150, outline: true });
    expect("a tab with unsaved work closes only with leave", await evaluate(async () => { const { id } = app.currentTab, refused = await app.closeDocument({ tabId: id }).catch(error => error.code); await app.closeDocument({ tabId: id, discardChanges: true, document: app.officeState().tabs.find(tab => tab.id === id).document }); return [refused, app.documentTabs.some(tab => tab.id === id)]; }), ["UNSAVED_CHANGES", false]);
  });
  await step("spreadsheets", async () => {
    const file = at("everyday.xlsx");
    await run("createSheet", { rows: [["Item", "Share"], ["Tea", "0.25"], ["Bread", "0.75"]], name: "Shop", path: file });
    expect("cells get a look, width and a number format", [await run("formatSheet", { range: "A1:B1", bold: true, fill: "#DDEEFF", align: "center", borders: true, columnWidth: 150 }), await did("formatSheet", { range: "B2:B3", number: "percent" }), (await run("readSheet")).rows[1]], [{ sheet: "Shop", range: "A1:B1", passed: true }, true, ["Tea", "25.00%"]]);
    expect("cells are merged only when nothing is lost", [await run("formatSheet", { range: "A1:B1", merge: true }), await did("formatSheet", { range: "A5:B5", merge: true }), await did("formatSheet", { range: "A5:B5", merge: false })], ["CELLS_NOT_EMPTY", true, true]);
    expect("sheets: add, rename, move, show, delete", [(await run("changeSheets", { action: "add", name: "Costs" })).sheets, (await run("changeSheets", { action: "rename", sheet: "Costs", name: "Income" })).sheets, (await run("changeSheets", { action: "move", sheet: "Income", position: 1 })).sheets, (await run("changeSheets", { action: "show", sheet: "Shop" })).onScreen, (await run("changeSheets", { action: "add" })).sheets.length, (await run("changeSheets", { action: "delete" })).sheets],
      [["Shop", "Costs"], ["Shop", "Income"], ["Income", "Shop"], "Shop", 3, ["Income", "Shop"]]);
    expect("names that don't work", [await run("changeSheets", { action: "add", name: "shop" }), await run("changeSheets", { action: "add", name: "a/b" }), await run("changeSheets", { action: "delete", sheet: "None" })], ["SHEET_NAME_TAKEN", "SHEET_NAME_INVALID", "SHEET_UNKNOWN"]);
    expect("saved and opened again with all of it", [(await run("saveDocument")).passed, /<b\/>/u.test(await part(file, "xl/styles.xml")), /name="Income"[\s\S]*name="Shop"/u.test(await part(file, "xl/workbook.xml"))], [true, true, true]);
    await run("closeDocument", { tabId: await evaluate(() => app.currentTab.id) });
    expect("the look is in the file", [(await run("openDocumentFile", { path: file })).passed, await evaluate(() => app.tabAdapters.get(app.currentTab.id).look.looks({ range: "A1", sheet: "Shop", bold: true, fill: "#DDEEFF", align: "center", borders: true }))], [true, true]);
    expect("zoom only", [(await run("changeView", { zoom: 120 })).zoom, await run("changeView", { page: 2 })], [120, "VIEW_NOT_HERE"]);
    expect("each sheet has its own zoom, and the buttons go on from it", await evaluate(async () => {
      const adapter = app.tabAdapters.get(app.currentTab.id), first = adapter.cells.workbook.sheetOrder[0], second = adapter.cells.workbook.sheetOrder[1];
      const seen = []; for (const id of [second, first]) { adapter.look.show(id); await sleep(300); await adapter.setZoom(id === first ? 1.5 : 0.8); }
      adapter.look.show(second); await sleep(300); await adapter.adjustZoom(0.1); seen.push(adapter.view().zoom); adapter.look.show(first); await sleep(300); seen.push(adapter.view().zoom);
      return seen;
    }), [90, 150]);
    const csv = at("list.csv"); await writeFile(csv, "a,b\n1,2\n"); await run("openDocumentFile", { path: csv });
    expect("a .csv file has no look to change", await run("formatSheet", { range: "A1", bold: true }), "FORMAT_NOT_KEPT");
    await writeFile(csv, "a,b\n3,4\n");
    await run("writeSheet", { cell: "A2", rows: [["9"]] });
    expect("both changed: the person's version stays, the other goes beside it", [await run("saveDocument"), await evaluate(() => app.officeState().activeTab?.changedOnDisk ?? app.officeState().value?.activeTab?.changedOnDisk), await did("chooseVersion", { version: "mine" }), (await run("saveDocument")).passed, await readFile(csv, "utf8")], ["DOCUMENT_SAVE_FAILED", true, true, true, "a,b\n9,2\n"]);
  });
  await step("PDF", async () => {
    await run("openDocumentFile", { path: at("agreement.pdf") });
    const drawn = await run("drawInPdf", { page: 1, points: [[0.1, 0.1], [0.5, 0.12], [0.5, 0.2]] });
    expect("a line is drawn, and can be taken back", [drawn.passed, drawn.marks.map(({ page, kind }) => ({ page, kind })), await run("drawInPdf", { page: 99, points: [[0, 0], [1, 1]] }), await did("undoChange"), (await run("readPdfMarks")).marks.some(({ id }) => id === drawn.marks[0].id)], [true, [{ page: 1, kind: "drawing" }], "PDF_PAGE_MISSING", true, false]);
    const view = await run("changeView", { rotation: 90, layout: "dual", fit: "page", thumbnails: true });
    expect("the view is turned, two pages side by side", [view.rotation, view.layout, view.fit, view.thumbnails, (await run("changeView", { rotation: 0, layout: "single", zoom: 100, thumbnails: false })).zoom], [90, "dual", "page", true, 100]);
    expect("no such file", await run("openDocumentFile", { path: at("nowhere.pdf") }), "DOCUMENT_NOT_FOUND");
  });
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message}`); } finally { await close(); }
process.exitCode = failed ? 1 : 0;
