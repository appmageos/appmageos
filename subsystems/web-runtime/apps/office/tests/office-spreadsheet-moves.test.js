import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { XlsxWorkbook } from "../src/client/components/sheets/XlsxWorkbook.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { elements, decodeXml } from "../src/client/components/sheets/SpreadsheetXml.js";
import { indexBefore, movedFormula, movedIndex, movedPieces } from "../src/client/components/sheets/SheetMoves.js";
import { OFFICE_TEMPLATES } from "../src/client/core/OfficeTemplates.js";
import { moveLines, moveOf } from "./moved-lines.mjs";

const opened = async (name) => {
  const bytes = new Uint8Array(await readFile(new URL(`./fixtures/foreign/${name}`, import.meta.url)));
  const book = await XlsxWorkbook.open(bytes), grid = structuredClone(book.toGrid(name));
  book.adopt(structuredClone(grid));
  return { bytes, book, grid, id: sheet => grid.sheetOrder.find(id => grid.sheets[id].name === sheet) };
};
const saved = async (doc) => {
  const zip = ZipPackage.open(await doc.book.save(doc.grid)), again = await XlsxWorkbook.open(await zip.toBytes());
  return { zip, grid: again.toGrid(), sheet: name => Object.values(again.toGrid().sheets).find(sheet => sheet.name === name), text: async pattern => { for (const name of zip.names()) if (pattern.test(name)) return zip.text(name); return null; } };
};
const formulas = (xml, name) => elements(xml, name).map(item => decodeXml(item.inner));

test("line ends of Windows in a part are one line end, as in every XML reader; a written carriage return stays", () => {
  expect(decodeXml("B1\r\n+B2\r+B3&#13;&#10;")).toBe("B1\n+B2\n+B3\r\n");
});

describe("where references go", () => {
  const own = { own: "s", idOf: name => (name === "S" ? "s" : name.includes(":") ? ["s", "t"] : "t") }, row = (kind, at, count, to) => moveOf("s", "row", kind, at, count, to), after = (formula, move, more) => movedFormula(formula, move, { ...own, ...more });

  test("added, removed and moved rows", () => {
    expect(after("=A3+A4+$B$7+SUM(B2:B10)+B:B+S!$2:$5+T!A9+Rate+LOG10(A9)", row("insert", 3, 2))).toBe("=A3+A6+$B$9+SUM(B2:B12)+B:B+S!$2:$7+T!A9+Rate+LOG10(A11)");
    expect(after("=A3+A4+A6+SUM(B2:B10)+SUM(B4:B5)&\"A9\"", row("remove", 3, 2))).toBe("=A3+#REF!+A4+SUM(B2:B8)+SUM(#REF!)&\"A9\"");
    expect(after("=A2+A3+A7+SUM(B2:B4)", row("move", 1, 1, 6))).toBe("=A6+A2+A7+SUM(B2:B3)");
    expect(after("='S'!A9+S!A9:B12", moveOf("s", "column", "insert", 0, 1))).toBe("='S'!B9+S!B9:C12");
    expect(after("=SUM(B3:B1)", row("insert", 1, 1))).toBe("=SUM(B4:B1)");
  });

  test("a total right under a list takes in a row added between them", () => {
    expect(after("=SUM(B2:B9)", row("insert", 9, 1), { cell: { row: 9, column: 1 } })).toBe("=SUM(B2:B10)");
    expect(after("=SUM(B2:B9)", row("insert", 9, 1), { cell: { row: 12, column: 1 } })).toBe("=SUM(B2:B9)");
    expect(after("=B9*2", row("insert", 9, 1), { cell: { row: 9, column: 1 } })).toBe("=B9*2");
  });

  test("a sum over several sheets is refused only when its cells would shift in one of them", () => {
    expect(() => after("=SUM(S:T!A9)", row("insert", 2, 1))).toThrow();
    expect(after("=SUM(S:T!A2)", row("insert", 5, 1))).toBe("=SUM(S:T!A2)");
  });

  test("every row is found again, and pieces hold the same rows", () => {
    for (const move of [row("insert", 3, 2), row("move", 1, 2, 7), row("move", 6, 3, 2)]) {
      for (let index = 0; index < 14; index += 1) expect(indexBefore(move, movedIndex(move, index))).toBe(index);
      const rows = movedPieces(move, 2, 8).flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, step) => from + step));
      if (move.kind === "move") expect(rows).toEqual([2, 3, 4, 5, 6, 7, 8].map(index => movedIndex(move, index)).sort((a, b) => a - b));
    }
  });
});

describe("rows and columns in a workbook with everything that points at cells", () => {
  test("a row added in the middle of the list", async () => {
    const doc = await opened("pointing.xlsx");
    moveLines(doc, moveOf(doc.id("Sales"), "row", "insert", 4, 1));
    const { zip, sheet, text } = await saved(doc), sales = sheet("Sales").cellData, notes = sheet("Year's notes").cellData;
    expect(sales[10][1].f).toBe("=SUM(B2:B10)");
    expect(sales[5][3].f).toBe("=B6-C6");
    expect(sales[4][3].f).toBe("=B5-C5");   // the new row goes on with the column's formula
    expect(sales[5][4].f).toBe("=D6/D$11");
    expect(sales[1][7].f).toBe("=$B$6+B$6+$B6+B6");
    expect(sales[2][7].f).toBe("=VLOOKUP(\"Month 4\",$A$2:$D$10,4,FALSE)&\" A5\"");
    expect(notes[0][1].f).toBe("=Sales!D11+Sales!$B$6+SUM(Sales!B4:B7)");
    expect(sheet("Table").cellData[2][3].f).toContain("Sales!$B$6");
    const book = await zip.text("xl/workbook.xml"), first = await zip.text("xl/worksheets/sheet1.xml");
    expect(formulas(book, "definedName")).toEqual(expect.arrayContaining(["Sales!$B$2:$B$10", "Sales!$C$2/150", "Sales!$A$1:$F$11", "Sales!$1:$1", "Table!$B$2"]));
    expect(elements(first, "conditionalFormatting").map(item => item.attrs.sqref || formulas(item.inner, "sqref")[0])).toEqual(["B2:D10", "C2:C10", "D2:D10", "D2:D10"]);
    expect(formulas(first, "formula")).toEqual(["$B2>B$11/9", "$B$6"]);
    expect(elements(first, "cfvo").map(item => item.attrs.val).filter(Boolean)).toContain("$B$10");
    expect(elements(first, "dataValidation").map(item => item.attrs.sqref)).toEqual(["A2:A10", "C2:C10"]);
    expect(elements(first, "hyperlink").map(item => item.attrs.ref)).toEqual(["A7", "A12"]);
    expect(elements(first, "sparkline").map(item => [formulas(item.inner, "f")[0], formulas(item.inner, "sqref")[0]]).sort()).toEqual([["Sales!B6:D6", "G6"], ["Sales!B9:D9", "G9"]]);
    expect(elements(first, "brk").map(item => item.attrs.id)).toEqual(["6", "10"]);
    expect(elements(first, "row").find(item => item.attrs.r === "8").attrs.ht).toBe("30");
    expect(elements(first, "mergeCell")[0].attrs.ref).toBe("A13:C14");
    expect(elements(await zip.text("xl/worksheets/sheet2.xml"), "hyperlink")[0].attrs.location).toBe("Sales!B9");
    expect(elements(await text(/comments1\.xml$/), "comment").map(item => item.attrs.ref)).toEqual(["B6", "C9"]);
    expect(formulas(await text(/vmlDrawing1\.vml$/), "Row")).toEqual(["5", "8"]);
    const charts = (await Promise.all(zip.names().filter(name => /charts\/chart/u.test(name)).map(name => zip.text(name)))).flatMap(xml => formulas(xml, "f"));
    expect(charts.sort()).toEqual(["Sales!$A$2:$A$10", "Sales!$A$6", "Sales!$B$1", "Sales!$B$2:$B$10", "Sales!$B$6:$D$6", "Sales!$D$2:$D$10"]);
    expect(zip.has("xl/calcChain.xml")).toBe(false);
  });

  test("a deleted row takes its comment and link along, and what used it alone says so", async () => {
    const doc = await opened("pointing.xlsx");
    moveLines(doc, moveOf(doc.id("Sales"), "row", "remove", 4, 2));
    const { zip, sheet, text } = await saved(doc);
    expect(sheet("Sales").cellData[7][1].f).toBe("=SUM(B2:B7)");
    expect(sheet("Sales").cellData[1][7].f).toBe("=#REF!+#REF!+#REF!+#REF!");
    expect(sheet("Year's notes").cellData[0][1].f).toBe("=Sales!D8+Sales!#REF!+SUM(Sales!B4:B4)");
    const first = await zip.text("xl/worksheets/sheet1.xml");
    expect(elements(first, "hyperlink").map(item => item.attrs.ref)).toEqual(["A9"]);
    expect(elements(first, "sparkline").length).toBe(1);
    expect(elements(await text(/comments1\.xml$/), "comment").map(item => item.attrs.ref)).toEqual(["C6"]);
    expect(formulas(await text(/vmlDrawing1\.vml$/), "Row")).toEqual(["5"]);
  });

  test("a series whose numbers were deleted goes; a deleted name stays as its text", async () => {
    const chart = async (axis, at) => { const doc = await opened("pointing.xlsx"); moveLines(doc, moveOf(doc.id("Sales"), axis, "remove", at, 1)); return (await saved(doc)).text(/charts\/chart2\.xml$/); };
    const income = await chart("column", 1), headings = await chart("row", 0);
    expect(elements(income, "ser").length).toBe(1);
    expect(income).not.toContain("#REF!");
    expect(elements(headings, "ser").length).toBe(2);
    expect(headings).not.toContain("#REF!");
  });

  test("a row right under a rule or check gets it too, as it gets the look of the row above", async () => {
    const doc = await opened("pointing.xlsx");
    moveLines(doc, moveOf(doc.id("Sales"), "row", "insert", 9, 1));
    const { zip, sheet } = await saved(doc), first = await zip.text("xl/worksheets/sheet1.xml");
    expect(elements(first, "dataValidation").map(item => item.attrs.sqref)).toEqual(["A2:A10", "C2:C10"]);
    expect(elements(first, "conditionalFormatting")[0].attrs.sqref).toBe("B2:D10");
    expect(sheet("Sales").cellData[10][1].f).toBe("=SUM(B2:B10)");
    expect(sheet("Sales").cellData[9][3].f).toBe("=B10-C10");
  });

  test("columns: widths, rules and formulas go along; tables and array formulas are not torn", async () => {
    const doc = await opened("pointing.xlsx"), id = doc.id("Sales");
    moveLines(doc, moveOf(id, "column", "insert", 1, 1));
    const { zip, sheet } = await saved(doc), first = await zip.text("xl/worksheets/sheet1.xml");
    expect(sheet("Sales").cellData[1][4].f).toBe("=C2-D2");
    expect(elements(first, "col").map(item => [item.attrs.min, item.attrs.max])).toEqual([["3", "5"]]);
    expect(formulas(first, "formula")).toEqual(["$C2>C$10/9", "$C$5"]);
    const refusal = move => { try { moveLines(doc, move); return null; } catch (error) { return error.reason; } };
    expect(refusal(moveOf(id, "row", "insert", 2, 1))).toBe("array");
    expect(refusal(moveOf(doc.id("Table"), "column", "insert", 2, 1))).toBe("table");
    expect(refusal(moveOf(doc.id("Table"), "row", "remove", 1, 1))).toBe("table");
    expect(refusal(moveOf(doc.id("Table"), "row", "insert", 3, 1))).toBe(null);
    const table = await (await saved(doc)).text(/tables\/table1\.xml$/);
    expect(elements(table, "autoFilter")[0].attrs.ref).toBe("B2:D7");
    expect(table).toContain("ref=\"B2:D8\"");
    expect(formulas(table, "calculatedColumnFormula")[0]).toContain("Sales!$C$5");
  });

  test("undo after a save gives the file back as it was", async () => {
    const doc = await opened("pointing.xlsx"), before = await saved(doc), change = moveLines(doc, moveOf(doc.id("Sales"), "row", "remove", 4, 1));
    await doc.book.save(doc.grid);
    change.undo();
    const after = await saved(doc);
    for (const name of before.zip.names()) if (name !== "xl/calcChain.xml") expect([name, await after.zip.text(name)]).toEqual([name, await before.zip.text(name)]);
  });

  test("a row moved with shared formulas in the file", async () => {
    const doc = await opened("shared-formulas.xlsx");
    moveLines(doc, moveOf(doc.id("Data"), "row", "move", 3, 1, 2));
    const { sheet } = await saved(doc);
    expect([0, 1, 2, 3].map(row => [sheet("Data").cellData[row][0].v, sheet("Data").cellData[row][1].f])).toEqual([[1, "=A1*2"], [2, "=A2*2"], [4, "=A3*2"], [3, "=A4*2"]]);
  });
});

describe("Office's own templates take another row", () => {
  const t = (text) => text;
  const made = (name) => { const { sheet } = OFFICE_TEMPLATES[name].make({ t, locale: "en" }); return { grid: { sheetOrder: ["sheet-1"], sheets: { "sheet-1": { id: "sheet-1", mergeData: [], ...sheet } } } }; };
  const f = (doc, row, column) => doc.grid.sheets["sheet-1"].cellData[row]?.[column]?.f;

  test("a budget entry, in the middle and as the last one", () => {
    for (const at of [7, 12]) {
      const doc = made("budget");
      moveLines(doc, moveOf("sheet-1", "row", "insert", at, 1));
      expect(f(doc, 13, 1)).toBe("=SUM(B7:B13)");
      expect(f(doc, at, 3)).toBe(`=C${at + 1}-B${at + 1}`);
      expect(f(doc, 15, 1)).toBe("=B4-B14");
    }
  });

  test("an invoice line, in the middle and as the last one", () => {
    for (const at of [12, 18]) {
      const doc = made("invoice");
      moveLines(doc, moveOf("sheet-1", "row", "insert", at, 1));
      expect(f(doc, 19, 3)).toBe("=SUM(D11:D19)");
      expect(f(doc, at, 3)).toBe(`=B${at + 1}*C${at + 1}`);
      expect(f(doc, 22, 3)).toBe("=D20+D22");
    }
  });
});
