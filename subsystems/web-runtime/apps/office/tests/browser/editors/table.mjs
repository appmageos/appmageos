// Working with a table in the real grid: copied and filled formulas, sorting and filtering, and what the saved file holds.
// Usage: node table.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { send, evaluate, key, close } = await openPage(page, devtools);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 500)}`); } };

/** Runs in the page: a new spreadsheet with these rows, as if typed, and short ways to work in it. */
const newSheet = async rows => {
  const { id } = app.newUntitledTab("sheets");
  const sheet = window.sheet = await until(() => app.tabAdapters.get(id)?.ready && app.tabAdapters.get(id));
  await until(() => sheet.canvasWrapper.querySelector("canvas"));
  await sleep(500);
  const subUnitId = window.subUnitId = sheet.currentWorkbook.getActiveSheet().getSheetId(), unitId = sheet.currentWorkbook.getUnitId();
  for (const [row, line] of rows.entries()) for (const [column, text] of line.entries()) if (text !== "") await sheet._writeCell({ row, column, subUnitId }, text);
  window.shown = (row, column) => { const cell = window.sheet.currentWorkbook.getActiveSheet().getCellRaw(row, column); return cell?.f ? `${cell.f} ${cell.v}` : cell?.v ?? ""; };
  window.select = async (startRow, startColumn, endRow = startRow, endColumn = startColumn) => {
    const primary = { actualRow: startRow, actualColumn: startColumn, startRow, endRow: startRow, startColumn, endColumn: startColumn, isMerged: false, isMergedMainCell: false };
    await sheet.commands.executeCommand("sheet.operation.set-selections", { unitId, subUnitId, selections: [{ range: { startRow, endRow, startColumn, endColumn, rangeType: 0 }, primary, style: null }] });
    await sleep(100);
  };
  sheet.canvasWrapper.querySelector("canvas").focus();
  await sleep(300);
};

try {
  await send("Browser.grantPermissions", { origin: new URL(page).origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  await evaluate(startOffice);

  await evaluate(newSheet, [["1", "=A1*2"], ["2"], ["3"], ["4"]]);
  await evaluate(() => select(0, 1));
  await key("c", { ctrl: true, commands: ["copy"] }); await evaluate(async () => { await sleep(400); await select(1, 1); });
  await key("v", { ctrl: true, commands: ["paste"] });
  expect("Ctrl+C and Ctrl+V: the formula points at its new row", await evaluate(async () => { await sleep(800); return shown(1, 1); }), "=A2*2 4");
  expect("the Paste button does the same", await evaluate(async () => { await select(0, 1); await sheet.copy(); await sleep(400); await select(2, 1); await sheet.paste(); await sleep(800); return shown(2, 1); }), "=A3*2 6");
  expect("filling down", await evaluate(async () => { await select(0, 1, 3, 1); await sheet._run("sheet.command.copy-down"); await sleep(500); return [1, 2, 3].map(row => shown(row, 1)); }), ["=A2*2 4", "=A3*2 6", "=A4*2 8"]);

  // ── sorting ──
  const people = [["Name", "Amount", "Double", "Share"], ["Cara", "30", "=B2*2", "=B2/SUM(B2:B4)"], ["ali", "10", "=B3*2", "=B3/SUM(B2:B4)"], ["Bo", "20", "=B4*2", "=B4/SUM(B2:B4)"], ["Total", "=SUM(B2:B4)"]];
  await evaluate(newSheet, people);
  const column = index => evaluate(async index => { await sleep(400); return [0, 1, 2, 3, 4].map(row => shown(row, index)); }, index);
  const dialogs = () => evaluate(() => { const said = window.said || []; window.said = []; return said; });
  await evaluate(() => { app._alert = async text => { (window.said ||= []).push(text); }; });
  await evaluate(async () => { await select(2, 1); await sheet.sort(true); });
  expect("sorting moves whole rows and leaves headings and the total", await column(0), ["Name", "ali", "Bo", "Cara", "Total"]);
  expect("a formula goes on using its own row", await column(2), ["Double", "=B2*2 20", "=B3*2 40", "=B4*2 60", ""]);
  expect("a formula over all rows stays", (await column(3)).slice(1, 3), ["=B2/SUM(B2:B4) 0.16666666666666666", "=B3/SUM(B2:B4) 0.3333333333333333"]);
  expect("the total stays", (await column(1))[4], "=SUM(B2:B4) 60");
  await evaluate(async () => { await select(1, 0); await sheet.sort(false); });
  expect("text, last first, big and small letters alike", await column(0), ["Name", "Cara", "Bo", "ali", "Total"]);
  await evaluate(async () => { await sheet.undo(); });
  expect("one undo takes the sort back", await column(0), ["Name", "ali", "Bo", "Cara", "Total"]);
  await evaluate(async () => { await sheet._writeCell({ row: 0, column: 6, subUnitId }, "=B3"); await sleep(300); await select(1, 1); await sheet.sort(false); });
  expect("a formula elsewhere that uses one of the rows: refused, nothing moved", [await column(0), (await dialogs()).length], [["Name", "ali", "Bo", "Cara", "Total"], 1]);
  await evaluate(async () => { await sheet._writeCell({ row: 0, column: 6, subUnitId }, ""); });

  // ── filtering ──
  const choose = values => evaluate(async values => {
    app.transients = { open: async request => { window.asked = request.props; return { closed: Promise.resolve(values ? { action: "confirm", payload: { selected: values } } : { action: "cancel" }) }; } };
    await select(2, 0); await sheet.toggleFilter(); await sleep(400);
    return { options: asked.options.map(item => item.label), selected: asked.selected, note: sheet.ribbonBar.filterNote.textContent, hidden: [1, 2, 3, 4].filter(row => sheet.currentWorkbook.getActiveSheet().getRowFiltered(row)) };
  }, values);
  expect("the values of the column are offered, all chosen", await choose(null), { options: ["ali", "Bo", "Cara"], selected: ["=ali", "=bo", "=cara"], note: "", hidden: [] });
  await evaluate(async () => { await sheet._writeCell({ row: 0, column: 9, subUnitId }, "=SUBTOTAL(9,B2:B4)"); await sleep(400); });
  expect("only the chosen rows show", await choose(["=ali", "=cara"]), { options: ["ali", "Bo", "Cara"], selected: ["=ali", "=bo", "=cara"], note: "{shown} of {total} rows shown", hidden: [2] });
  expect("SUBTOTAL counts only the rows that show", (await column(9))[0], "=SUBTOTAL(9,B2:B4) 40");
  expect("the next time the choice is still there", (await choose(null)).selected, ["=ali", "=cara"]);
  const drawn = await evaluate(() => sheet.currentWorkbook.getActiveSheet().getRowVisible(2));
  expect("the hidden row is not drawn", drawn, false);
  await evaluate(async () => { await select(1, 7, 3, 7); await sheet._writeCell({ row: 1, column: 7, subUnitId }, "x"); await select(1, 7, 3, 7); await sheet._run("sheet.command.copy-down"); await sleep(400); });
  expect("filling skips hidden rows", await column(7), ["", "x", "", "x", ""]);
  await evaluate(async () => { await select(1, 1); await sheet.sort(false); });
  expect("nothing was refused", await dialogs(), []);
  expect("sorting moves only the rows that show", await column(0), ["Name", "Cara", "Bo", "ali", "Total"]);

  const read = () => evaluate(async () => {
    const { ZipPackage } = await import("/app-packages/office/src/client/core/ZipPackage.js"), { XlsxWorkbook } = await import("/app-packages/office/src/client/components/sheets/XlsxWorkbook.js");
    const bytes = await sheet.exportBytes(".xlsx"), xml = await ZipPackage.open(bytes).text("xl/worksheets/sheet1.xml"), book = await XlsxWorkbook.open(bytes);
    const filter = book.filterOf(book.sheets[0].id);
    return { filter: xml.match(/<autoFilter.*<\/autoFilter>/u)?.[0] ?? null, hidden: [...xml.matchAll(/<row r="(\d+)"[^>]* hidden="1"/gu)].map(match => Number(match[1])), again: filter && [...filter.hidden] };
  });
  expect("the file holds the filter and the hidden row", await read(), { filter: '<autoFilter ref="A1:D4"><filterColumn colId="0"><filters><filter val="ali"/><filter val="Cara"/></filters></filterColumn></autoFilter>', hidden: [3], again: [2] });
  await evaluate(() => sheet.showAllRows());
  expect("Show all rows", await read(), { filter: null, hidden: [], again: null });
  expect("and SUBTOTAL counts them again", (await column(9))[0], "=SUBTOTAL(9,B2:B4) 60");

  // ── files of other programs ──
  const open = async name => {
    const file = path.join(folder, `table-${name}`);
    await copyFile(new URL(`../../fixtures/foreign/${name}`, import.meta.url), file);
    await evaluate(async file => { await app.loadFile(file); const { id } = app.currentTab; window.sheet = await until(() => app.tabAdapters.get(id)?.ready && app.tabAdapters.get(id)); await sleep(700); window.subUnitId = sheet.currentWorkbook.getActiveSheet().getSheetId(); }, file);
    return file;
  };
  const filtered = await open("filtered.xlsx");
  const visible = () => evaluate(() => [1, 2, 3, 4, 5].filter(row => sheet.currentWorkbook.getActiveSheet().getRowVisible(row)));
  expect("a filter saved by another program is on, and the file is unchanged", [await visible(), await evaluate(() => app.currentTab.dirty)], [[2, 4], false]);
  const sort = await evaluate(() => app.sortSheet({ cell: "B3" }).then(({ result }) => ({ rows: result.rows, moved: result.moved })));
  expect("the Assistant sorts the rows that show", [sort, await column(1)], [{ rows: 2, moved: true }, ["Amount", "30", "5", "20", "10"].map((text, index) => (index ? Number(text) : text))]);
  const wrong = await evaluate(() => app.filterSheet({ cell: "A3", values: ["Rom"] }).then(() => "done", error => error.message));
  expect("an unknown value is refused with the ones that are there", wrong, 'The column A holds: "Rome", "Paris", "Oslo", ""');
  expect("the Assistant filters by a day", [await evaluate(() => app.filterSheet({ cell: "C3", values: ["2026-01-09"] }).then(({ result }) => ({ shown: result.shown, total: result.total }))), await visible()], [{ shown: 1, total: 5 }, [2]]);
  await evaluate(() => app.showAllSheetRows({}));
  await evaluate(() => app.filterSheet({ cell: "C3", values: ["2026-02-07", "2026-01-02"] }));
  expect("saved", await evaluate(() => app.saveActiveFile()), true);
  const table = await open("quoted.csv");
  const before = await readFile(table);
  await evaluate(async () => { await app.filterSheet({ cell: "A2", values: ["00124"] }); });
  expect("filtering a text file only changes the view", await evaluate(() => app.currentTab.dirty), false);
  await evaluate(async () => { await app.showAllSheetRows({}); await app.sortSheet({ cell: "A2", descending: true, headings: true }); await app.saveActiveFile(); });
  const lines = text => text.toString("utf8").replace(/^\ufeff/u, "").match(/(?:"(?:[^"]|"")*"|[^"\r])*?\r\n/gu);
  const [heading, first, second, third] = lines(before);
  expect("a sorted text file holds the same rows in the new order", lines(await readFile(table)), [heading, third.replace("  padded  ", '"  padded  "'), second, first]);
} finally {
  await close();
}
process.exitCode = failed ? 1 : 0;
