import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { XlsxWorkbook } from "../src/client/components/sheets/XlsxWorkbook.js";
import { readForeignWorkbook } from "../src/client/components/sheets/ForeignWorkbook.js";
import { DelimitedText } from "../src/client/components/sheets/DelimitedText.js";
import { shiftFormula } from "../src/client/components/sheets/FormulaText.js";
import { SortRefusal, hasHeadings, sortRows, tableAround, withoutTotals } from "../src/client/components/sheets/SheetSort.js";
import { passes } from "../src/client/components/sheets/SheetFilter.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { encodeDocument } from "@appmage/app-sdk";
import { decodeText, sameBytes } from "../src/client/core/OfficeFormats.js";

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
      expect(sameBytes(encodeDocument(table.serialize(table.values()), decoded), bytes)).toBe(true);
    }
  });

  test("one changed field leaves every other byte alone, and leading zeros stay", () => {
    const text = "id;name;note\r\n00123;\"Weiß; Söhne\";  a\r\n\r\n7;x;\"y\"\r\n";
    const table = DelimitedText.parse(text), grid = table.values();
    expect(grid[1]).toEqual(["00123", "Weiß; Söhne", "  a"]);
    grid[3][1] = "say \"hi\"; bye";
    expect(table.serialize(grid)).toBe("id;name;note\r\n00123;\"Weiß; Söhne\";  a\r\n\r\n7;\"say \"\"hi\"\"; bye\";\"y\"\r\n");
  });

  test("a table in an old encoding is written back byte for byte, and a letter it has no place for is refused by name", async () => {
    const bytes = await fixture("semicolon-cp1252.csv"), file = decodeText(bytes), table = DelimitedText.parse(file.text);
    expect(file.encoding).toBe("windows-1252");
    expect(encodeDocument(table.serialize(table.values()), file)).toEqual(new Uint8Array(bytes));
    expect(() => encodeDocument(`${file.text}வ`, file)).toThrow(expect.objectContaining({ code: "ENCODING_CANNOT_HOLD", characters: ["வ"] }));
    expect(() => decodeText(new Uint8Array([1, 0, 2, 0, 0xff]))).toThrow();
  });
});

test("a copied formula moves its references, not its text, names or functions", () => {
  expect(shiftFormula("SUM(A1:$B$2)+LOG10(C3)&\"A1\"&'Q1 A1'!D4+Tax1x", 1, 1)).toBe("SUM(B2:$B$2)+LOG10(D4)&\"A1\"&'Q1 A1'!E5+Tax1x");
  expect(shiftFormula("A1+A:A+1:1", -1, 0)).toBe("#REF!+A:A+#REF!");
});

/** What is sorted when the person sorts by this cell's column. */
const sorted = async ({ book, grid, first }, row, column, options = {}) => {
  const area = withoutTotals(first, tableAround(first, row, column)), headings = hasHeadings(first, area, cell => grid.styles[cell?.s]);
  const rows = [];
  for (let index = area.startRow + (headings ? 1 : 0); index <= area.endRow; index += 1) rows.push(index);
  return sortRows({ workbook: grid, sheetId: first.id, area, rows, column, places: await book.placesOn(first.id), language: "en", ...options });
};
const apply = (sheet, cells) => { for (const [row, line] of Object.entries(cells)) sheet.cellData[row] = { ...sheet.cellData[row], ...line }; };

describe("sorting a table of a file", () => {
  test("rows move whole, their formulas use their new row, and totals and headings stay", async () => {
    const file = await opened("filtered.xlsx"), { book, grid, first } = file;
    apply(first, await sorted(file, 2, 1));
    const cells = cellsOf(await book.save(grid)).Sales;
    const rows = [1, 2, 3, 4, 5, 6, 7].map(row => [cells[`A${row}`]?.v, cells[`B${row}`]?.v, cells[`C${row}`]?.w, cells[`D${row}`]?.f]);
    expect(rows).toEqual([["City", "Amount", "Day", undefined], ["Paris", 5, "2026-01-09", "B2*2"], [undefined, 7, undefined, "B3*2"], ["Paris", 10, "2026-01-02", "B4*2"], ["Oslo", 20, "2026-02-07", "B5*2"], ["Rome", 30, "2026-03-05", "B6*2"], ["Total", 15, undefined, undefined]]);
    expect(cells.B7.f).toBe("SUBTOTAL(9,B2:B6)");
  });

  test("it is refused where a result would change or something would stay behind, with the place", async () => {
    const reason = async (change) => { const file = await opened("filtered.xlsx"); change(file); try { await sorted(file, 2, 1); return "sorted"; } catch (error) { expect(error).toBeInstanceOf(SortRefusal); return [error.reason, error.cell]; } };
    const put = (row, column, f) => ({ first }) => { (first.cellData[row] ||= {})[column] = { f }; };
    expect(await reason(put(2, 3, "=B2+B3"))).toEqual(["own-formula", "D3"]);
    expect(await reason(put(2, 3, "=ROW()"))).toEqual(["own-formula", "D3"]);
    expect(await reason(put(20, 0, "=Sales!$B$3"))).toEqual(["other-formula", "A21"]);
    expect(await reason(put(20, 0, "=INDIRECT(\"B3\")"))).toEqual(["other-formula", "A21"]);
    expect(await reason(put(20, 0, "=SUM(B2:B4)"))).toEqual(["other-formula", "A21"]);
    expect(await reason(put(20, 0, "=SUM(B:B)+VLOOKUP(\"Oslo\",$A$1:$B$6,2,0)+Other!B3"))).toBe("sorted");
    expect(await reason(({ first }) => { first.mergeData = [{ startRow: 2, endRow: 3, startColumn: 0, endColumn: 0 }]; })).toEqual(["merged", ""]);
  });

  test("comments, links, rules, names, charts and special cells of the file are found", async () => {
    const { book, grid, first } = await opened("budget-rich.xlsx");
    const places = await book.placesOn(first.id), names = (await ZipPackage.open(await fixture("budget-rich.xlsx"))).names();
    expect(names.some(name => name.includes("comments")) && places.some(range => range.startRow === range.endRow)).toBe(true);
    expect(places.length).toBeGreaterThan(2);
    const shared = await opened("shared-formulas.xlsx");
    expect(shared.book.fixedCell(shared.first.id, { startRow: 0, endRow: 200, startColumn: 0, endColumn: 20 })).toBeTruthy();
    expect(book.fixedCell(grid.sheetOrder[0], { startRow: 5000, endRow: 5001, startColumn: 0, endColumn: 1 })).toBeNull();
  });

  test("numbers, text, true and false, errors, empty cells last; equal ones keep their order", () => {
    const values = [{ v: "b", t: 1 }, { v: 1, t: 3 }, null, { v: 10, t: 2 }, { v: "#N/A", t: 1 }, { v: "A", t: 1 }, { v: 9, t: 2 }, { v: "a", t: 1 }];
    const sheet = { id: "s", name: "S", cellData: Object.fromEntries(values.map((cell, row) => [row, { 0: cell, 1: { v: row, t: 2 } }])) };
    const order = descending => Object.values(sortRows({ workbook: { sheets: { s: sheet } }, sheetId: "s", area: { startRow: 0, endRow: 7, startColumn: 0, endColumn: 1 }, rows: [0, 1, 2, 3, 4, 5, 6, 7], column: 0, descending })).map(line => line[1].v);
    expect(order(false)).toEqual([6, 3, 5, 7, 0, 1, 4, 2]);
    expect(order(true)).toEqual([4, 1, 0, 5, 7, 3, 6, 2]);
  });
});

describe("a filter in a file", () => {
  test("another program's filter is read, and stays as it was when nothing changes", async () => {
    const { bytes, book, grid, first } = await opened("filtered.xlsx"), filter = book.filterOf(first.id);
    expect([filter.range, [...filter.hidden]]).toEqual([{ startRow: 0, endRow: 5, startColumn: 0, endColumn: 3 }, [1, 3, 5]]);
    expect([passes(filter.columns.get(0).criteria, "Paris"), passes(filter.columns.get(0).criteria, "Rome")]).toEqual([true, false]);
    expect(Object.values(first.rowData).some(row => row.hd)).toBe(false);
    expect(await changedParts(bytes, await book.save(grid))).toEqual([]);
  });

  test("a changed filter and the rows it hides are written, dates as days; taken away, every row is back", async () => {
    const { book, grid, first } = await opened("filtered.xlsx"), filter = book.filterOf(first.id);
    const days = { 1: "2026-03-05", 2: "2026-01-02", 3: "2026-02-07", 4: "2026-01-09", 5: "" };
    filter.columns = new Map([[2, { xml: null, criteria: { texts: new Set(["2026-01-02", ""]), dates: [], choices: new Map([["2026-01-02", "2026-01-02"], ["", ""]]), textOf: row => days[row] } }]]);
    filter.hidden = new Set([1, 3, 4]);
    const saved = await book.save(grid, { filters: new Map([[first.id, filter]]) });
    const sheet = await ZipPackage.open(saved).text("xl/worksheets/sheet1.xml");
    expect(sheet).toContain('<autoFilter ref="A1:D6"><filterColumn colId="2"><filters blank="1"><dateGroupItem year="2026" month="1" day="2" dateTimeGrouping="day"/></filters></filterColumn></autoFilter><printOptions');
    const again = await XlsxWorkbook.open(saved, { builtinFormats }), read = again.filterOf(again.sheets[0].id);
    expect([...read.hidden]).toEqual([1, 3, 4]);
    expect(passes(read.columns.get(2).criteria, "2026-01-02", new Date(Date.UTC(2026, 0, 2)))).toBe(true);
    const cleared = await book.save(grid, { filters: new Map([[first.id, null]]) }), parts = ZipPackage.open(cleared);
    expect(await parts.text("xl/worksheets/sheet1.xml")).not.toMatch(/autoFilter|filterMode|<row[^>]* hidden="(?:1|true)"/u);
    expect(await parts.text("xl/workbook.xml")).not.toContain("_FilterDatabase");
  });
});
