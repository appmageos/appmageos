// Adding, deleting and moving rows and columns in the real grid: what the formulas become, one undo, and what the saved file holds.
// Usage: node lines.mjs <page address> <devtools address> <folder with pointing.xlsx>
import assert from "node:assert/strict";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 700)}`); } };

/** What is not as it was at the start. */
const sinceStart = async () => { const now = await evaluate(() => everything()); return [...start.filter(line => !now.includes(line)).map(line => `- ${line}`), ...now.filter(line => !start.includes(line)).map(line => `+ ${line}`)]; };
let start = [];

/** Runs in the page: short ways to look at and work in the open sheet. */
const tools = async () => {
  const sheet = window.sheet = await until(() => app.tabAdapters.get(app.currentTab.id)?.ready && app.tabAdapters.get(app.currentTab.id));
  await until(() => sheet.canvasWrapper.querySelector("canvas"));
  await sleep(500);
  window.said = [];
  app._alert = async text => { said.push(text); };
  const book = () => sheet.currentWorkbook.getSnapshot();
  window.active = () => sheet.currentWorkbook.getActiveSheet().getSheetId();
  window.cell = (row, column, id = active()) => { const found = book().sheets[id].cellData?.[row]?.[column]; return found?.f ? `${found.f} ${found.v}` : found?.v ?? ""; };
  window.everything = () => Object.values(book().sheets).flatMap(({ id, cellData, mergeData, rowData, rowCount }) => [`${id} rows ${rowCount} merged ${JSON.stringify(mergeData)}`,
    ...Object.entries(cellData).flatMap(([row, line]) => Object.entries(line || {}).filter(([, item]) => item && (item.f || (item.v ?? "") !== "")).map(([column, item]) => `${id} ${row}:${column} ${item.f || ""} ${typeof item.v === "number" ? Math.round(item.v * 1e6) / 1e6 : item.v}`)),
    ...Object.entries(rowData).filter(([, item]) => item?.h && item.h !== 24).map(([row, item]) => `${id} height ${row} ${item.h}`)]);
  window.select = async (startRow, startColumn, endRow = startRow, endColumn = startColumn) => {
    const primary = { actualRow: startRow, actualColumn: startColumn, startRow, endRow: startRow, startColumn, endColumn: startColumn, isMerged: false, isMergedMainCell: false };
    await sheet.commands.executeCommand("sheet.operation.set-selections", { unitId: sheet.currentWorkbook.getUnitId(), subUnitId: active(), selections: [{ range: { startRow, endRow, startColumn, endColumn, rangeType: 0 }, primary, style: null }] });
    await sleep(50);
  };
  window.settle = async () => { await sheet._calculated(); await sleep(400); };
};

try {
  await evaluate(startOffice);
  await copyFile(path.join(folder, "pointing.xlsx"), path.join(folder, "lines.xlsx"));
  await evaluate(async file => { await app.loadFile(file); }, path.join(folder, "lines.xlsx"));
  await evaluate(tools);
  await evaluate(() => sleep(1500));   // the file asks to be calculated when it is opened
  start = await evaluate(() => everything());

  expect("values that the program before left out are there", await evaluate(() => [cell(2, 3, "sheet-3"), cell(6, 2, "sheet-3")]), ["=[[#This Row],One]+Sales!$B$5 401", "=SUBTOTAL(109,[One]) 16"]);
  expect("an array formula over several cells keeps its results, and is marked", await evaluate(() => [cell(1, 9), cell(2, 9), sheet.meaning.kindAt(active(), 1, 9), sheet.meaning.kindAt(active(), 3, 9)]), ["=B2:B4*2 200", 400, "kept", "kept"]);

  // ── a row in the middle ──
  await evaluate(async () => { await select(5, 1); await sheet.insertLines("row"); await settle(); });
  expect("the total takes in the new row", await evaluate(() => cell(10, 1)), "=SUM(B2:B10) 3600");
  expect("fixed, half fixed and loose references", await evaluate(() => cell(1, 7)), "=$B$5+B$5+$B5+B5 1600");
  expect("a formula with names keeps its result", await evaluate(() => cell(3, 7)), "=SUM(Income)*Rate 720");
  expect("ROW() counts again", await evaluate(() => cell(8, 5)), "=ROW() 9");
  await evaluate(async () => { await sheet._writeCell({ row: 5, column: 1, subUnitId: active() }, "1000"); await sheet._writeCell({ row: 5, column: 2, subUnitId: active() }, "1"); await settle(); });
  expect("a number in the new row reaches the total, the name and the row's own formula", await evaluate(() => [cell(10, 1), cell(3, 7), cell(5, 3)]), ["=SUM(B2:B10) 4600", "=SUM(Income)*Rate 920", "=B6-C6 999"]);
  expect("another sheet follows", await evaluate(() => cell(0, 1, "sheet-2")), "=Sales!D11+Sales!$B$5+SUM(Sales!B4:B7) 6119");
  await evaluate(async () => { for (let step = 0; step < 3; step += 1) await sheet.undo(); await settle(); });
  expect("undo, one step for each change", await sinceStart(), []);
  await evaluate(async () => { await sheet.redo(); await settle(); });
  expect("redo", await evaluate(() => cell(10, 1)), "=SUM(B2:B10) 3600");
  await evaluate(async () => { await sheet.undo(); await settle(); });

  // ── deleting ──
  await evaluate(async () => { await select(4, 0); await sheet.removeLines("row"); await settle(); });
  expect("deleted cells give #REF!, sums shrink", await evaluate(() => [cell(1, 7), cell(8, 1), cell(3, 7)]), ["=#REF!+#REF!+#REF!+#REF! #REF!", "=SUM(B2:B8) 3200", "=SUM(Income)*Rate 640"]);
  await evaluate(() => app.saveActiveFile());
  await evaluate(async () => { await sheet.undo(); await settle(); });
  expect("undo after saving", await sinceStart(), []);
  expect("Save again", await evaluate(() => app.saveActiveFile()), true);
  const zip = ZipPackage.open(new Uint8Array(await readFile(path.join(folder, "lines.xlsx")))), old = ZipPackage.open(new Uint8Array(await readFile(path.join(folder, "pointing.xlsx"))));
  const comments = zip.names().find(name => /comments1/.test(name));
  expect("the comment of the deleted row is back in the file", await zip.text(comments), await old.text(comments));

  // ── columns, merged cells, moving ──
  await evaluate(async () => { await select(0, 2); await sheet.insertLines("column"); await settle(); });
  expect("columns", await evaluate(() => [cell(1, 4), cell(0, 8), sheet.currentWorkbook.getSnapshot().sheets[active()].mergeData.length]), ["=B2-D2 70", "=SUM(B:B)+SUM($2:$2) 9202.027777777777", 1]);
  await evaluate(async () => { await sheet.undo(); await settle(); });
  const change = input => evaluate(async input => { try { const { action, count } = await app._inTables(tables => tables.adapter.lines.change(input)); await settle(); return { action, count }; } catch (error) { return error.message; } }, input);
  expect("a move from the Assistant", await change({ action: "move", lines: "9", before: "6" }), { action: "move", count: 1 });
  expect("the moved row's formulas and what used it", await evaluate(() => [cell(5, 0), cell(5, 3), cell(9, 1)]), ["Month 8", "=B6-C6 560", "=SUM(B2:B9) 3600"]);
  await evaluate(async () => { await sheet.undo(); await settle(); });
  expect("undo of the move", await sinceStart(), []);
  expect("a place inside an array formula is refused, in words", [await change({ action: "insert", lines: "3" }), await evaluate(() => said), await sinceStart()], ["The array formula in {cell} covers cells on both sides of this place, so it can't be split. Nothing was changed.", [], []]);
  await evaluate(async () => { await select(2, 0); await sheet.insertLines("row"); });
  expect("and the person is told", [await evaluate(() => said.length), await sinceStart()], [1, []]);

  // ── the templates ──
  for (const [kind, at, column, value, total] of [["invoice", 18, 1, ["2", "50"], [19, 3]], ["budget", 12, 1, ["70", "90"], [13, 1]]]) {
    const result = await evaluate(async (kind, at, column, value, [row, across], tools) => {
      app.newUntitledTab("sheets", { template: kind });
      await (0, eval)(`(${tools})`)();
      await select(at, 0); await sheet.insertLines("row");
      for (const [index, text] of value.entries()) await sheet._writeCell({ row: at, column: column + index, subUnitId: active() }, text);
      await settle();
      return [cell(row, across), cell(at, 3), said];
    }, kind, at, column, value, total, String(tools));
    expect(`${kind}: a last line of its own counts`, result, kind === "invoice" ? ["=SUM(D11:D19) 100", "=B19*C19 100", []] : ["=SUM(B7:B13) 70", "=C13-B13 20", []]);
  }
} finally {
  await close();
}
process.exitCode = failed ? 1 : 0;
