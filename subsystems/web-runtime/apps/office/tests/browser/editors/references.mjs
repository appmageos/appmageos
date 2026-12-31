// Formulas with formatted tables, newer functions and another workbook, calculated anew by the real engine, and what the saved file holds.
// Usage: node references.mjs <page address> <devtools address> <folder with references.xlsx>
import assert from "node:assert/strict";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 900)}`); } };

const tools = async () => {
  const sheet = window.sheet = await until(() => app.tabAdapters.get(app.currentTab.id)?.ready && app.tabAdapters.get(app.currentTab.id));
  await until(() => sheet.canvasWrapper.querySelector("canvas"));
  await sleep(500);
  window.said = [];
  app._alert = async text => { said.push(text); };
  window.ids = Object.fromEntries(Object.values(sheet.currentWorkbook.getSnapshot().sheets).map(({ id, name }) => [name, id]));
  window.values = name => { const { cellData } = sheet.currentWorkbook.getSnapshot().sheets[ids[name]]; return Object.fromEntries(Object.entries(cellData).flatMap(([row, line]) => Object.entries(line).filter(([, cell]) => cell?.f).map(([column, cell]) => [`${"ABCDEFGHIJ"[column]}${Number(row) + 1}`, cell.v]))); };
  window.write = (name, row, column, text) => sheet._writeCell({ row, column, subUnitId: ids[name] }, text);
  window.settle = async () => { await sheet._calculated(); await sleep(400); };
  window.markAt = (row, column) => sheet.currentWorkbook.getActiveSheet().getCell(row, column)?.markers?.tr ? sheet.meaning.kindAt(sheet.currentWorkbook.getActiveSheet().getSheetId(), row, column) : null;
};

try {
  await evaluate(startOffice);
  await copyFile(path.join(folder, "references.xlsx"), path.join(folder, "calculated.xlsx"));
  await evaluate(async file => { await app.loadFile(file); }, path.join(folder, "calculated.xlsx"));
  await evaluate(tools);
  const file = await evaluate(() => ({ data: values("Year's data"), use: values("Use") }));

  await evaluate(async () => { sheet.commands.syncExecuteCommand("formula.mutation.set-formula-calculation-start", { commands: [], dirtyRanges: [], forceCalculation: true, dirtyNameMap: {}, dirtyDefinedNameMap: {}, dirtyUnitFeatureMap: {}, dirtyUnitOtherFormulaMap: {}, clearDependencyTreeCache: {} }, { onlyLocal: true }); await sleep(1500); });
  expect("everything calculated anew is what the other program had", await evaluate(() => ({ data: values("Year's data"), use: values("Use") })), file);

  await evaluate(async () => { await write("Year's data", 3, 2, "11"); await settle(); });
  expect("a changed number in the table reaches its row, its total and other sheets", await evaluate(() => [values("Year's data").E4, values("Year's data").E7, ...["A1", "A2", "A7", "A13", "A15", "A17", "A22"].map(cell => values("Use")[cell])]),
    [110, 240, 240, 16, 241, 90, "much", 480, "b"]);
  expect("what can't be calculated keeps its value", await evaluate(() => [values("Use").A18, values("Use").A19]), [555, 777]);
  await evaluate(async () => { await sheet.commands.executeCommand("sheet.operation.set-worksheet-active", { unitId: sheet.currentWorkbook.getUnitId(), subUnitId: ids.Use }); await sleep(300); });
  expect("and is marked, with what is worked out from it", await evaluate(() => [16, 17, 18, 19, 20, 21].map(row => markAt(row, 0))), [null, "kept", "kept", "dependent", "dependent", null]);
  expect("its reason is beside the formula", await evaluate(async () => {
    const primary = { actualRow: 17, actualColumn: 0, startRow: 17, endRow: 17, startColumn: 0, endColumn: 0, isMerged: false, isMergedMainCell: false };
    await sheet.commands.executeCommand("sheet.operation.set-selections", { unitId: sheet.currentWorkbook.getUnitId(), subUnitId: ids.Use, selections: [{ range: { startRow: 17, endRow: 17, startColumn: 0, endColumn: 0, rangeType: 0 }, primary, style: null }] });
    await sleep(200);
    return sheet.ribbonBar.formulaNote.textContent;
  }), "Office can't calculate this formula. It shows the last value in the file, which may be out of date.");

  await evaluate(async () => { await write("Use", 0, 5, "=SUM(Orders[Count])*2"); await write("Use", 1, 5, "=SUMM(A1)"); await write("Use", 2, 5, "=WEBSERVICE(\"x\")"); await write("Use", 3, 5, "=XLOOKUP(\"b\",Orders[Item],Orders[Count])"); await settle(); });
  expect("typed formulas", await evaluate(() => [values("Use").F1, values("Use").F2, values("Use").F3 ?? null, values("Use").F4, markAt(1, 5), markAt(2, 5)]), [32, "#NAME?", null, 2, null, "empty"]);
  await evaluate(async () => { await sheet.commands.executeCommand("sheet.operation.set-worksheet-active", { unitId: sheet.currentWorkbook.getUnitId(), subUnitId: ids["Year's data"] }); await sheet.lines.change({ action: "insert", lines: "5" }); await write("Year's data", 4, 2, "100"); await settle(); });
  expect("a row added in the table counts at once", await evaluate(() => [values("Use").A2, values("Use").A4, values("Use").F1]), [116, 4, 232]);

  expect("saved", await evaluate(() => app.saveActiveFile()), true);
  const zip = ZipPackage.open(new Uint8Array(await readFile(path.join(folder, "calculated.xlsx")))), xml = (await zip.text("xl/worksheets/sheet2.xml")).replaceAll("&quot;", "\"");
  expect("newer functions keep the mark other programs need", [xml.includes("_xlfn.STDEV.S(Orders[Count])"), xml.includes("<f>_xlfn.XLOOKUP(\"b\",Orders[Item],Orders[Count])</f>"), xml.includes("SUM('[1]Other'!$A$1:$A$3)+A1</f><v>555</v>")], [true, true, true]);
} finally {
  await close();
}
process.exitCode = failed ? 1 : 0;
