// What the Assistant does in spreadsheets and PDFs, in the real editors: made, written, read, searched and saved.
// Usage: node commands.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
const at = name => path.join(folder, name);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 700)}`); } };
/** Runs one command; its result without the ids that change, or the code of the refusal. */
const run = (name, input = {}) => evaluate(async (name, input) => app[name](input).then(({ result: { tabId, documentVersion, sha256, ...told }, verification }) => ({ ...told, passed: verification.passed }), error => error.code), name, input);

try {
  await evaluate(startOffice);
  const file = at("made.xlsx"), rows = [["Item", "Price", "Share"], ["Tea", "4.5", "20%"], ["Bread", "3", ""], ["Total", "=SUM(B2:B3)", ""], ["'007", "TRUE", ""]];
  expect("a spreadsheet is made and saved", await run("createSheet", { rows, name: "Shop", path: file }), { path: file, passed: true });
  const made = await readFile(file), cells = await (await ZipPackage.open(new Uint8Array(made))).text("xl/worksheets/sheet1.xml");
  expect("the saved file holds the total, not only its formula", /<c r="B4"[^>]*><f>SUM\(B2:B3\)<\/f><v>([^<]*)/u.exec(cells)?.[1], "7.5");
  expect("it reads as it is shown, with its formulas", await run("readSheet"), { sheet: "Shop", sheets: ["Shop"], used: "A1:C5", range: "A1:C5", truncated: false, formulas: { B4: "=SUM(B2:B3)" }, passed: true,
    rows: [["Item", "Price", "Share"], ["Tea", "4.5", "20.00%"], ["Bread", "3", ""], ["Total", "7.5", ""], ["007", "TRUE", ""]] });
  const other = at("plain-list.xlsx"), theirs = await readFile(other), sheets = () => evaluate(() => app.documentTabs.filter(tab => tab.docType === "sheets").length);
  expect("a file already there is kept", [await run("createSheet", { rows: [["x"]], path: other }), (await readFile(other)).equals(theirs), await sheets()], ["FILE_EXISTS", true, 1]);
  expect("also one that is open, even with leave to replace it", [await run("createSheet", { rows: [["x"]], path: file, onConflict: "replace" }), (await readFile(file)).equals(made), await sheets()], ["DOCUMENT_OPEN_ELSEWHERE", true, 1]);
  expect("cells are filled in, and what depends on them is new", [await run("writeSheet", { cell: "B2", rows: [["5"], ["6"]] }), await run("readSheet", { range: "B2:B4" })],
    [{ sheet: "Shop", range: "B2:B3", cells: 2, replaced: 2, passed: true }, { sheet: "Shop", sheets: ["Shop"], used: "A1:C5", range: "B2:B4", rows: [["5"], ["6"], ["11"]], formulas: { B4: "=SUM(B2:B3)" }, truncated: false, passed: true }]);
  expect("the file is changed only by saving", [(await readFile(file)).equals(made), await evaluate(() => app.currentTab.dirty)], [true, true]);
  await evaluate(async () => { await app.tabAdapters.get(app.currentTab.id).undo(); await sleep(500); });
  expect("one undo takes the block back", (await run("readSheet", { range: "B2:B4" })).rows, [["4.5"], ["3"], ["7.5"]]);
  expect("outside the sheet, no cell, no such sheet", [await run("writeSheet", { cell: "A5000", rows: [["x"]] }), await run("writeSheet", { cell: "x", rows: [["x"]] }), await run("readSheet", { sheet: "Nowhere" })], ["CELL_OUTSIDE", "CELL_UNKNOWN", "SHEET_UNKNOWN"]);
  const long = Array.from({ length: 900 }, (_, index) => [`Line ${index + 1} of a long list of things`]);
  await run("createSheet", { rows: long });
  const first = await run("readSheet"), next = await run("readSheet", { range: first.next });
  expect("a long table comes in parts", [first.truncated, first.rows.length + next.rows.length, next.rows.at(-1)], [true, 900, long.at(-1)]);

  await evaluate(async file => { await app.loadFile(file); await until(() => app.openPdf?.renderedPages.size && !app.openPdf.pageRenderTasks.size); }, at("agreement.pdf"));
  const read = await run("readPdf", { from: 1 });
  expect("a PDF page is read", [read.passed, read.pages.length, /950 euros a month/u.test(read.pages[0].text.replace(/\s+/gu, " "))], [true, 1, true]);
  const found = await run("searchPdf", { text: "950  EUROS" });
  expect("words are found whatever their case and spaces", [found.passed, found.count, found.places[0].page, /950 euros a month/u.test(found.places[0].around)], [true, 1, 1, true]);
  expect("and marked on the page", await evaluate(() => { const marks = [...document.querySelectorAll(".oof-pdf-match-rect")]; return [marks.length, marks.every(mark => mark.classList.contains("current-match")), app.openPdf.ribbonBar.searchCount.textContent]; }), [1, true, "{current} of {total}"]);
  expect("nothing there, no words, no such page", [(await run("searchPdf", { text: "zebra" })).count, await run("searchPdf", { text: " " }), await run("readPdf", { from: 99 })], [0, "INVALID_SEARCH_QUERY", "PDF_PAGE_MISSING"]);
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message}`); } finally { await close(); }
process.exitCode = failed ? 1 : 0;
