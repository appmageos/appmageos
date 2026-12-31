import { contractError } from "@appmage/app-sdk";
import { fromEditText } from "./CellInput.js";
import { cellName, parseCellName, parseRange, rangeName } from "./FormulaText.js";

const BOOLEAN = 3, MOST_CELLS = 5000, MOST_LETTERS = 20_000;
const isFilled = cell => Boolean(cell && (cell.f || cell.si || cell.p || (cell.v ?? "") !== ""));

/** Rows of texts, each as if typed into its cell, as the content of a new sheet. */
export function sheetFrom(rows, name) {
  const cellData = {};
  rows.forEach((row, index) => row.forEach((value, column) => {
    if (value === "") return;
    const { percent, ...cell } = fromEditText(value);
    (cellData[index] ||= {})[column] = { ...cell, ...(percent ? { s: { n: { pattern: "0.00%" } } } : {}) };
  }));
  return { ...(name ? { name } : {}), cellData, rowCount: Math.max(200, rows.length + 100), columnCount: Math.max(30, ...rows.map(row => row.length + 10)) };
}

/** Reading and writing blocks of cells of the open spreadsheet, for the Assistant. */
export class SheetCells {
  constructor(adapter) { this.adapter = adapter; }

  get workbook() { return this.adapter.currentWorkbook.getSnapshot(); }

  _sheet(name) {
    const { sheets, sheetOrder } = this.workbook, active = this.adapter.currentWorkbook.getActiveSheet().getSheetId();
    if (!name) return sheets[active];
    const wanted = String(name).trim().toLowerCase(), id = sheetOrder.find(item => sheets[item].name.toLowerCase() === wanted);
    if (!id) throw contractError("SHEET_UNKNOWN", `The sheets are: ${sheetOrder.map(item => JSON.stringify(sheets[item].name)).join(", ")}`);
    return sheets[id];
  }

  _used({ cellData }) {
    let endRow = -1, endColumn = -1;
    for (const [row, line] of Object.entries(cellData || {})) for (const [column, cell] of Object.entries(line || {})) if (isFilled(cell)) { endRow = Math.max(endRow, Number(row)); endColumn = Math.max(endColumn, Number(column)); }
    return endRow < 0 ? null : { startRow: 0, endRow, startColumn: 0, endColumn };
  }

  _shown(cell) {
    if (cell?.t === BOOLEAN) return Number(cell.v) ? "TRUE" : "FALSE";
    return String(this.adapter._formatted(cell, { workbook: this.adapter.currentWorkbook })?.v ?? cell?.p?.body?.dataStream?.replace(/\r\n$/u, "") ?? "");
  }

  /** The cells as the grid shows them, with the formulas behind them; whole rows only, until the answer is long enough. */
  async read({ sheet: name = null, range: asked = null } = {}) {
    this.adapter.commitPending();
    await this.adapter._calculated();
    const sheet = this._sheet(name), used = this._used(sheet), range = asked ? parseRange(asked) : used;
    if (asked && !range) throw contractError("CELL_UNKNOWN", "The range is a name such as A1:D20");
    const { sheets, sheetOrder } = this.workbook, hidden = this.adapter.tables.filters.get(sheet.id)?.hidden;
    const answer = { sheet: sheet.name, sheets: sheetOrder.map(id => sheets[id].name), used: used ? rangeName(used) : null, range: null, rows: [], formulas: {}, truncated: false };
    if (!range || !used) return answer;
    const area = { startRow: Math.min(range.startRow, range.endRow), endRow: Math.min(Math.max(range.startRow, range.endRow), used.endRow),
      startColumn: Math.min(range.startColumn, range.endColumn), endColumn: Math.min(Math.max(range.startColumn, range.endColumn), used.endColumn) };
    if (area.startRow > area.endRow || area.startColumn > area.endColumn) return answer;
    let cells = 0, letters = 0, row = area.startRow;
    const filteredOut = [];
    for (; row <= area.endRow; row += 1) {
      const line = [], formulas = {};
      for (let column = area.startColumn; column <= area.endColumn; column += 1) {
        const cell = sheet.cellData?.[row]?.[column], text = this._shown(cell);
        line.push(text);
        letters += text.length + 3;
        if (cell?.f) { formulas[cellName(row, column)] = cell.f; letters += cell.f.length + 10; }
      }
      cells += line.length;
      if (answer.rows.length && (cells > MOST_CELLS || letters > MOST_LETTERS)) { answer.truncated = true; break; }
      answer.rows.push(line);
      Object.assign(answer.formulas, formulas);
      if (hidden?.has(row)) filteredOut.push(row + 1);
    }
    return { ...answer, range: rangeName({ ...area, endRow: row - 1 }), ...(filteredOut.length ? { rowsHiddenByFilter: filteredOut } : {}),
      ...(answer.truncated ? { next: rangeName({ ...area, startRow: row }) } : {}) };
  }

  /** Puts rows of texts into the cells from `cell` on, each as if typed there: one change that can be undone. */
  async write({ sheet: name = null, cell: first, rows }) {
    const { adapter } = this;
    adapter.commitPending();
    const start = parseCellName(String(first || "").trim()), sheet = this._sheet(name);
    if (!start) throw contractError("CELL_UNKNOWN", "The cell is a name such as B2");
    const width = Math.max(0, ...rows.map(row => row.length));
    if (!width) throw contractError("NOTHING_TO_WRITE", "There is no value in these rows");
    const range = { startRow: start.row, endRow: start.row + rows.length - 1, startColumn: start.column, endColumn: start.column + width - 1 };
    if (range.endRow >= sheet.rowCount || range.endColumn >= sheet.columnCount) throw contractError("CELL_OUTSIDE", `The sheet ends at ${cellName(sheet.rowCount - 1, sheet.columnCount - 1)}; add rows or columns first (office.sheets.rows-and-columns)`);
    const array = adapter.book?.arrayIn(sheet.id, range);
    if (array) throw contractError("CELL_FIXED", `The array formula that begins in ${array} can only be changed as a whole`);
    const unitId = adapter.currentWorkbook.getUnitId();
    if (adapter.currentWorkbook.getActiveSheet().getSheetId() !== sheet.id) adapter.commands.syncExecuteCommand("sheet.operation.set-worksheet-active", { unitId, subUnitId: sheet.id });   // the person sees what changes
    const value = {};
    let cells = 0, replaced = 0;
    rows.forEach((row, index) => row.forEach((given, column) => {
      const at = { row: start.row + index, column: start.column + column };
      if (isFilled(sheet.cellData?.[at.row]?.[at.column])) replaced += 1;
      cells += 1;
      (value[at.row] ||= {})[at.column] = adapter._typed(at, given);
    }));
    if (!await adapter._run("sheet.command.set-range-values", { unitId, subUnitId: sheet.id, range, value })) throw contractError("SHEET_WRITE_REFUSED", "The spreadsheet did not take these values");
    return { sheet: sheet.name, range: rangeName(range), cells, replaced };
  }

  /** Whether these cells hold something now, as the write put it there. */
  holds({ sheet: name, cell: first, rows }) {
    const sheet = this._sheet(name), start = parseCellName(String(first).trim());
    return rows.every((row, index) => row.every((given, column) => {
      const cell = sheet.cellData?.[start.row + index]?.[start.column + column];
      return given === "" ? !isFilled(cell) : isFilled(cell);
    }));
  }
}
