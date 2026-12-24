import { contractError } from "@appmage/app-sdk";

/** Spreadsheets Office reads but does not write (.xls, .ods), as grid data: values, formulas, number formats, sizes and merged cells. */

const STRING = 1, NUMBER = 2, BOOLEAN = 3;
const MAX_CELLS = 1_000_000;

/** OpenDocument references that the reader leaves as they are in the file: [.D$6], [$Rates.A1:.B2]. */
const plainReferences = (formula) => formula.replace(/\[([^[\]]*\.[^[\]]*)\]/gu, (_, reference) => reference.split(":").map(part => {
  const at = part.lastIndexOf("."), sheet = part.slice(0, at).replace(/^\$/u, "");
  return `${sheet ? `${sheet}!` : ""}${part.slice(at + 1)}`;
}).join(":"));

export function readForeignWorkbook(XLSX, bytes, name = "") {
  let book;
  try {
    book = XLSX.read(bytes, { type: "array", cellNF: true, cellFormula: true, cellStyles: true, cellDates: false });
  } catch (error) {
    if (/password|encrypt/iu.test(error?.message || "")) throw contractError("DOCUMENT_ENCRYPTED", "The spreadsheet is protected with a password");
    throw contractError("DOCUMENT_DAMAGED", "The spreadsheet cannot be read");
  }
  const styles = {}, sheets = {}, sheetOrder = [];
  let count = 0;
  book.SheetNames.forEach((sheetName, index) => {
    const source = book.Sheets[sheetName], id = `sheet-${index + 1}`;
    if (!source || source["!type"] === "chart") return;
    const range = source["!ref"] ? XLSX.utils.decode_range(source["!ref"]) : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
    const cellData = {}, columnData = {}, rowData = {};
    for (const address of Object.keys(source)) {
      if (address[0] === "!") continue;
      const { r, c } = XLSX.utils.decode_cell(address), cell = source[address];
      const item = {};
      if (cell.f) item.f = `=${plainReferences(cell.f)}`;
      if (cell.t === "n") Object.assign(item, { v: cell.v, t: NUMBER });
      else if (cell.t === "b") Object.assign(item, { v: cell.v ? 1 : 0, t: BOOLEAN });
      else if (cell.t === "e") Object.assign(item, { v: cell.w || XLSX.utils.format_cell(cell), t: STRING });
      else if (cell.v !== undefined) Object.assign(item, { v: String(cell.v), t: STRING });
      if (cell.z && cell.z !== "General") {
        const key = `format:${cell.z}`;
        styles[key] = { n: { pattern: cell.z } };
        item.s = key;
      }
      if (!Object.keys(item).length) continue;
      (cellData[r] ||= {})[c] = item;
      if ((count += 1) > MAX_CELLS) throw contractError("DOCUMENT_TOO_LARGE", "The spreadsheet has too many cells");
    }
    (source["!cols"] || []).forEach((column, at) => { if (column && (column.wpx || column.hidden)) columnData[at] = { ...(column.wpx ? { w: Math.round(column.wpx) } : {}), ...(column.hidden ? { hd: 1 } : {}) }; });
    (source["!rows"] || []).forEach((row, at) => { if (row?.hidden) rowData[at] = { hd: 1 }; });
    const hidden = book.Workbook?.Sheets?.[index]?.Hidden ? 1 : 0;
    sheets[id] = { id, name: sheetName, hidden, rowCount: Math.max(range.e.r + 101, 200), columnCount: Math.max(range.e.c + 11, 30), cellData, columnData, rowData,
      mergeData: (source["!merges"] || []).map(merge => ({ startRow: merge.s.r, endRow: merge.e.r, startColumn: merge.s.c, endColumn: merge.e.c })) };
    sheetOrder.push(id);
  });
  if (!sheetOrder.length) throw contractError("DOCUMENT_UNSUPPORTED", "The file has no sheet with cells");
  return { id: `book-${crypto.randomUUID()}`, name, styles, sheets, sheetOrder };
}
