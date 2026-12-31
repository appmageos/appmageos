import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { engineFormula, shownFormula, storedFormula } from "../src/client/components/sheets/EngineFormula.js";
import { FormulaMeaning } from "../src/client/components/sheets/FormulaMeaning.js";
import { XlsxWorkbook } from "../src/client/components/sheets/XlsxWorkbook.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";

const KNOWN = new Set(["SUM", "SUBTOTAL", "ROWS", "INDEX", "XLOOKUP", "STDEV.S", "IFS", "CONCAT", "SUMIF", "LOG10"]);
const hasFunction = name => KNOWN.has(name);
const open = async () => XlsxWorkbook.open(new Uint8Array(await readFile(new URL("./fixtures/foreign/references.xlsx", import.meta.url))));

describe("formulas in the engine's words", () => {
  const orders = { name: "Orders", sheet: "d", sheetName: "Year's data", range: { startRow: 2, endRow: 6, startColumn: 1, endColumn: 5 }, headings: 1, totals: 1, columns: ["Item", "Count", "Price (each)", "Sum", "Tax [%] #1"] };
  const at = (formula, place = { sheet: "u", row: 0, column: 0 }, more = {}) => { const { text, problem } = engineFormula(formula, { place, tables: [orders], names: new Map([["rate", "Rate"], ["twice", null]]), hasFunction, ...more }); return text ?? problem; };
  const inside = { sheet: "d", row: 4, column: 4 }, SHEET = "'Year''s data'!";

  test("the parts of a formatted table", () => {
    for (const [reference, cells] of [["Orders", "$B$4:$F$6"], ["orders[]", "$B$4:$F$6"], ["Orders[sum]", "$E$4:$E$6"], ["Orders[#All]", "$B$3:$F$7"], ["Orders[[#Totals],[Sum]]", "$E$7"], ["Orders[[#Headers],[Item]]", "$B$3"],
      ["Orders[[#Headers],[#Data],[Count]]", "$C$3:$C$6"], ["Orders[[Count]:[Sum]]", "$C$4:$E$6"], ["Orders[ [#Data], [Sum]:[Count] ]", "$C$4:$E$6"], ["Orders[Tax '[%'] '#1]", "$F$4:$F$6"]]) {
      expect(at(`=SUM(${reference})&"Orders[Sum]"`)).toBe(`=SUM(${SHEET}${cells})&"Orders[Sum]"`);
    }
    expect(at("=Orders[Gone]+1")).toBe("=#REF!+1");
  });

  test("the row a formula stands in", () => {
    for (const own of ["Orders[[#This Row],[Count]]", "[[#This Row],Count]", "[@Count]", "Orders[@[Count]]"]) expect(at(`=${own}*2`, inside)).toBe("=$C$5*2");
    expect(at("=SUM([@[Count]:[Sum]])+SUM([Sum])", inside)).toBe("=SUM($C$5:$E$5)+SUM($E$4:$E$6)");
    expect(at("=Orders[@Count]", { sheet: "d", row: 9, column: 0 })).toBe("=#VALUE!");
    expect(at("=Orders[@Count]")).toBe("elsewhere");
  });

  test("everything else stays as it is", () => {
    for (const formula of ["=SUM(A1:B2,$C:$D,3:4)+LOG10(A1)+1.5E3", "='It''s'!A1&\" [x]\"", "=SUM(Jan:Mar!A1)", "=#REF!+TRUE+Sheet2!B$3", "=SUM({1,2;3,4})"]) expect(at(formula)).toBe(formula);
    expect(at("=rate*2+[0]!Rate+Use!Rate")).toBe("=Rate*2+Rate+Rate");
  });

  test("what the engine can't work out is told apart from a typing mistake", () => {
    for (const formula of ["=[1]Other!A1", "=SUM('[1]Other'!$A$1:$A$3)", "=[2]!Name", "=CUBEVALUE(\"a\")", "=_xlfn.WEBSERVICE(A1)", "=Twice*2", "=Orders[Sum]:B9"]) expect(at(formula)).toBe("elsewhere");
    for (const formula of ["=SUMM(A1)", "=Rte*2", "=Order[Sum]"]) expect(at(formula)).toBe("unknown");
  });

  test("newer functions: shown plainly, stored with the mark other programs need", () => {
    const stored = "=_xlfn.XLOOKUP(A1,B:B,C:C)&\"_xlfn.X(\"&_xlfn._xlws.SORT(A1:A3)+SUM(1)", shown = "=XLOOKUP(A1,B:B,C:C)&\"_xlfn.X(\"&SORT(A1:A3)+SUM(1)";
    expect([shownFormula(stored), storedFormula(shown), storedFormula(stored), at(stored, undefined, { hasFunction: () => true })]).toEqual([shown, stored, stored, shown]);
    const own = "=_xlfn.LET(_xlpm.x,1,_xlfn.IFS(_xlpm.x,2))";
    expect([shownFormula(own), storedFormula(own)]).toEqual([own, own]);
  });
});

/** The class that feeds the engine, with a workbook but without the engine. */
const meaningOf = (book, grid) => {
  const model = { getFormulaData: () => ({ u: Object.fromEntries(Object.values(grid.sheets).map(sheet => [sheet.id, Object.fromEntries(Object.entries(sheet.cellData).map(([row, line]) => [row, Object.fromEntries(Object.entries(line).filter(([, cell]) => cell.f).map(([column, { f }]) => [column, { f }]))]))])) }) };
  const adapter = { book, t: text => text, currentWorkbook: { getUnitId: () => "u", getSnapshot: () => grid }, vendor: { FormulaDataModel: "model", IFunctionService: "functions" } };
  const meaning = new FormulaMeaning(adapter);
  meaning.attach({ get: what => (what === "model" ? model : { hasExecutor: hasFunction }) });
  return { meaning, names: meaning.readNames(book.names), data: () => model.getFormulaData().u };
};

test("a formula without a result keeps the file's value and is marked, with everything worked out from it", async () => {
  const book = await open(), grid = book.toGrid(), use = grid.sheetOrder[1], { meaning, names, data } = meaningOf(book, grid);
  expect(names.map(({ name, formula, sheet }) => [name, formula.replace(/^=/u, ""), sheet])).toEqual([["AllSums", "SUM('Year''s data'!$E$4:$E$6)", null]]);
  const line = data()[use];
  expect([line[17][0], line[18][0], line[12][0].f]).toEqual([undefined, undefined, "=XLOOKUP(\"c\",'Year''s data'!$B$4:$B$6,'Year''s data'!$E$4:$E$6)"]);
  expect([17, 18, 19, 20, 16].map(row => meaning.kindAt(use, row, 0))).toEqual(["kept", "kept", "dependent", "dependent", null]);
  grid.sheets[use].cellData[30] = { 0: { f: "=[1]Other!A1", v: null }, 1: { f: "=SUMM(A1)", v: "#NAME?" }, 2: { f: "=AllSums+A18" } };
  expect(data()[use][30][1].f).toBe("=SUMM(A1)");
  expect([0, 1, 2].map(column => meaning.kindAt(use, 30, column))).toEqual(["empty", null, "dependent"]);
});

test("a changed cell with a newer function is written so that other programs know it; untouched ones stay as they were", async () => {
  const book = await open(), grid = book.toGrid(), use = grid.sheetOrder[1];
  book.adopt(structuredClone(grid));
  expect(grid.sheets[use].cellData[13][0].f).toBe("=STDEV.S(Orders[Count])");
  const before = await book.zip.text("xl/worksheets/sheet2.xml");
  grid.sheets[use].cellData[0][0] = { f: "=IFS(A2>1,XLOOKUP(1,A:A,B:B))", v: 1, t: 2 };
  const after = await ZipPackage.open(await book.save(grid)).text("xl/worksheets/sheet2.xml");
  expect(after).toContain("<f>_xlfn.IFS(A2&gt;1,_xlfn.XLOOKUP(1,A:A,B:B))</f>");
  const rest = xml => xml.slice(xml.indexOf('<row r="2"')).replace(/ spans="[^"]*"/gu, "");
  expect(rest(after)).toBe(rest(before));
});
