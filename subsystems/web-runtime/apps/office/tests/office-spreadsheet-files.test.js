import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { XlsxWorkbook } from "../src/client/components/sheets/XlsxWorkbook.js";
import { readForeignWorkbook } from "../src/client/components/sheets/ForeignWorkbook.js";
import { DelimitedText } from "../src/client/components/sheets/DelimitedText.js";
import { shiftFormula } from "../src/client/components/sheets/FormulaText.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { decodeText, encodeText, sameBytes } from "../src/client/core/OfficeFormats.js";

const fixture = async (name) => new Uint8Array(await readFile(new URL(`./fixtures/foreign/${name}`, import.meta.url)));
const vendor = {};
new Function("exports", "module", "require", await readFile(new URL("../src/client/vendor/xlsx.full.min.js", import.meta.url), "utf8")).call(globalThis, vendor, { exports: vendor }, undefined);
const XLSX = vendor.read ? vendor : globalThis.XLSX;
const builtinFormats = Object.fromEntries(Object.entries(XLSX.SSF.get_table()).filter(([id]) => Number(id) < 50));

/** The grid as the sheet engine would hold it: its own copy. */
const opened = async (name) => {
  const bytes = await fixture(name);
  const book = await XlsxWorkbook.open(bytes, { builtinFormats });
  const grid = structuredClone(book.toGrid(name));
  book.adopt(structuredClone(grid));
  return { bytes, book, grid, first: grid.sheets[grid.sheetOrder[0]] };
};
const changedParts = async (before, after) => {
  const [a, b] = [ZipPackage.open(before), ZipPackage.open(after)];
  const changed = [];
  for (const name of new Set([...a.names(), ...b.names()])) {
    if (!a.has(name) || !b.has(name) || !sameBytes(await a.bytes(name), await b.bytes(name))) changed.push(name);
  }
  return changed.sort();
};
const cellsOf = (bytes) => { const book = XLSX.read(bytes, { type: "array", cellFormula: true, cellNF: true }); return Object.fromEntries(book.SheetNames.map(name => [name, book.Sheets[name]])); };

describe("xlsx files made by other programs", () => {
  test("saving without a change writes back every part as it was", async () => {
    for (const name of ["budget-rich.xlsx", "shared-formulas.xlsx", "plain-list.xlsx"]) {
      const { bytes, book, grid } = await opened(name);
      expect(await changedParts(bytes, await book.save(grid))).toEqual([]);
    }
  });

  test("changing one cell keeps charts, rules, comments, names and every other cell", async () => {
    const { bytes, book, grid, first } = await opened("budget-rich.xlsx");
    const before = cellsOf(bytes), sheetName = first.name;
    const [row, column] = Object.entries(first.cellData).flatMap(([r, line]) => Object.entries(line).filter(([, cell]) => typeof cell.v === "number" && !cell.f).map(([c]) => [r, c]))[0];
    first.cellData[row][column] = { ...first.cellData[row][column], v: 4321.5, t: 2 };
    const out = await book.save(grid);
    const changed = await changedParts(bytes, out);
    expect(changed.filter(name => !/worksheets\/sheet1\.xml$|workbook\.xml$|calcChain|workbook\.xml\.rels$|Content_Types/u.test(name))).toEqual([]);
    const after = cellsOf(out), address = XLSX.utils.encode_cell({ r: Number(row), c: Number(column) });
    expect(after[sheetName][address].v).toBe(4321.5);
    for (const [name, sheet] of Object.entries(before)) for (const key of Object.keys(sheet).filter(item => item[0] !== "!" && !(name === sheetName && item === address))) {
      expect([name, key, after[name][key]?.v, after[name][key]?.f, after[name][key]?.z]).toEqual([name, key, sheet[key].v, sheet[key].f, sheet[key].z]);
    }
    expect(await ZipPackage.open(out).text("xl/workbook.xml")).toContain("fullCalcOnLoad=\"1\"");
  });

  test("text in any script, line breaks, markup and true/false come back the same", async () => {
    const { book, grid, first } = await opened("plain-list.xlsx");
    const values = ["வரவு செலவு", "الميزانية", "a <b> & \"c\"\nline two", "  spaces  ", "00123", "=not a formula", "_x0041_"];
    values.forEach((v, index) => { (first.cellData[50 + index] ||= {})[2] = { v, t: 1 }; });
    first.cellData[60] = { 0: { v: 1, t: 3 }, 1: { v: 0.1, t: 2 } };
    const again = (await XlsxWorkbook.open(await book.save(grid))).toGrid().sheets[first.id].cellData;
    values.slice(0, 6).forEach((v, index) => expect(again[50 + index][2]).toEqual({ v, t: 1 }));
    expect(again[60]).toEqual({ 0: { v: 1, t: 3 }, 1: { v: 0.1, t: 2 } });
  });

  test("editing one cell of a shared formula leaves the others with their own formula", async () => {
    const { bytes, book, grid, first } = await opened("shared-formulas.xlsx");
    const before = cellsOf(bytes)[first.name];
    const shared = Object.entries(first.cellData).flatMap(([r, line]) => Object.entries(line).filter(([, cell]) => cell.f).map(([c]) => [Number(r), Number(c)]));
    const [row, column] = shared[0];
    first.cellData[row][column] = { v: 7, t: 2 };
    const after = cellsOf(await book.save(grid))[first.name];
    expect(after[XLSX.utils.encode_cell({ r: row, c: column })].f).toBeUndefined();
    for (const [r, c] of shared.slice(1)) { const key = XLSX.utils.encode_cell({ r, c }); expect([key, after[key].f]).toEqual([key, before[key].f]); }
  });

  test("formatting a cell keeps its value and its other formatting, and can be saved again", async () => {
    const { book, grid, first } = await opened("budget-rich.xlsx");
    const [row, column] = Object.entries(first.cellData).flatMap(([r, line]) => Object.entries(line).filter(([, cell]) => cell.s && cell.v !== undefined && !cell.f).map(([c]) => [r, c]))[0];
    const cell = first.cellData[row][column], old = grid.styles[cell.s];
    grid.styles.made = { ...structuredClone(old), bg: { rgb: "#FFEE00" }, ht: 2, bl: 1 };
    first.cellData[row][column] = { ...cell, s: "made" };
    await book.save(grid);
    first.cellData[row][column].v = cell.t === 2 ? 5 : "second save";
    const again = (await XlsxWorkbook.open(await book.save(grid), { builtinFormats })).toGrid();
    const saved = again.sheets[first.id].cellData[row][column];
    expect(saved.v).toBe(first.cellData[row][column].v);
    expect(again.styles[saved.s]).toMatchObject({ bg: { rgb: "#FFEE00" }, ht: 2, bl: 1, ...(old.n ? { n: old.n } : {}), ...(old.ff ? { ff: old.ff } : {}) });
  });

  test("column widths, row heights, merged cells and a new sheet are saved", async () => {
    const { book, grid, first } = await opened("plain-list.xlsx");
    first.columnData[1] = { w: 201 }; first.rowData[3] = { h: 40 };
    first.mergeData.push({ startRow: 20, endRow: 21, startColumn: 0, endColumn: 2 });
    grid.sheets.extra = { id: "extra", name: "Zusatz & mehr", cellData: { 0: { 0: { v: "neu", t: 1 } } } };
    grid.sheetOrder.push("extra");
    const again = (await XlsxWorkbook.open(await book.save(grid))).toGrid();
    const sheet = again.sheets[again.sheetOrder[0]];
    expect(sheet.columnData[1].w).toBe(201);
    expect(sheet.rowData[3].h).toBe(40);
    expect(sheet.mergeData).toContainEqual({ startRow: 20, endRow: 21, startColumn: 0, endColumn: 2 });
    const extra = again.sheets[again.sheetOrder.at(-1)];
    expect([extra.name, extra.cellData[0][0].v]).toEqual(["Zusatz & mehr", "neu"]);
  });

  test("a damaged or cut-off file is refused, never opened as a smaller one", async () => {
    await expect(fixture("damaged.xlsx").then(bytes => XlsxWorkbook.open(bytes))).rejects.toMatchObject({ code: "DOCUMENT_DAMAGED" });
    const whole = await fixture("budget-rich.xlsx");
    await expect(XlsxWorkbook.open(whole.subarray(0, whole.length >> 1))).rejects.toMatchObject({ code: "DOCUMENT_DAMAGED" });
    await expect(XlsxWorkbook.open(new Uint8Array())).rejects.toMatchObject({ code: "DOCUMENT_DAMAGED" });
  });

  test("a new spreadsheet and one converted from xls or ods open again with their values", async () => {
    const grid = { styles: {}, sheets: { a: { id: "a", name: "Sheet1", cellData: { 0: { 0: { v: "x", t: 1 }, 1: { f: "=1+1", v: 2, t: 2 } } } } }, sheetOrder: ["a"] };
    const made = cellsOf((await XlsxWorkbook.fromGrid(grid)).bytes).Sheet1;
    expect([made.A1.v, made.B1.f, made.B1.v]).toEqual(["x", "1+1", 2]);
    for (const name of ["budget-rich.xls", "budget-rich.ods"]) {
      const source = await fixture(name), before = cellsOf(source);
      const after = cellsOf((await XlsxWorkbook.fromGrid(readForeignWorkbook(XLSX, source, name), { builtinFormats })).bytes);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const [sheet, cells] of Object.entries(before)) for (const [key, cell] of Object.entries(cells)) {
        if (key[0] !== "!" && cell.v !== undefined && cell.t !== "e") {
          expect([name, sheet, key, after[sheet][key]?.v]).toEqual([name, sheet, key, cell.v]);
          if (cell.z && cell.z !== "General") expect([name, key, after[sheet][key]?.z]).toEqual([name, key, cell.z]);
          expect(after[sheet][key]?.f || "").not.toContain("[.");
        }
      }
    }
  });
});

describe("csv and tsv files", () => {
  test("a file nobody changed is written back byte for byte", async () => {
    for (const name of ["quoted.csv", "utf16.csv", "names.tsv"]) {
      const bytes = await fixture(name), decoded = decodeText(bytes);
      const table = DelimitedText.parse(decoded.text, name.endsWith(".tsv") ? { delimiter: "\t" } : {});
      expect(sameBytes(encodeText(table.serialize(table.values()), decoded), bytes)).toBe(true);
    }
  });

  test("one changed field leaves every other byte alone, and leading zeros stay", () => {
    const text = "id;name;note\r\n00123;\"Weiß; Söhne\";  a\r\n\r\n7;x;\"y\"\r\n";
    const table = DelimitedText.parse(text), grid = table.values();
    expect(grid[1]).toEqual(["00123", "Weiß; Söhne", "  a"]);
    grid[3][1] = "say \"hi\"; bye";
    expect(table.serialize(grid)).toBe("id;name;note\r\n00123;\"Weiß; Söhne\";  a\r\n\r\n7;\"say \"\"hi\"\"; bye\";\"y\"\r\n");
  });

  test("bytes that are not Unicode are readable but marked as not exact", async () => {
    const decoded = decodeText(await fixture("semicolon-cp1252.csv"));
    expect(decoded.exact).toBe(false);
    expect(() => decodeText(new Uint8Array([1, 0, 2, 0, 0xff]))).toThrow();
  });
});

test("a copied formula moves its references, not its text, names or functions", () => {
  expect(shiftFormula("SUM(A1:$B$2)+LOG10(C3)&\"A1\"&'Q1 A1'!D4+Tax1x", 1, 1)).toBe("SUM(B2:$B$2)+LOG10(D4)&\"A1\"&'Q1 A1'!E5+Tax1x");
  expect(shiftFormula("A1+A:A+1:1", -1, 0)).toBe("#REF!+A:A+#REF!");
});
