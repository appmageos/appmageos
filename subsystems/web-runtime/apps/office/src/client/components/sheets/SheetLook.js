import { contractError } from "@appmage/app-sdk";
import { checkedColor } from "../../core/OfficeFormats.js";
import { currencyPattern } from "./Currency.js";
import { parseRange, rangeName } from "./FormulaText.js";

const MOST_CELLS = 20_000, NAME_FORBIDS = /[\[\]:*?/\\]/u;
const NUMBER_FORMATS = Object.freeze({ general: null, number: "#,##0.00", integer: "0", currency: null, percent: "0.00%", date: "yyyy-mm-dd", text: "@" });
export const FORMATS = Object.freeze(Object.keys(NUMBER_FORMATS));
const line = { s: 1, cl: { rgb: "#000000" } };
/** Each look as the engine's style; null takes the cell's own value away. */
const LOOKS = Object.freeze({
  bold: on => ({ bl: on ? 1 : 0 }), italic: on => ({ it: on ? 1 : 0 }), underline: on => ({ ul: { s: on ? 1 : 0 } }), strikethrough: on => ({ st: { s: on ? 1 : 0 } }),
  font: name => ({ ff: name }), size: points => ({ fs: points }), color: color => ({ cl: { rgb: checkedColor(color) } }), fill: color => ({ bg: checkedColor(color, { none: true }) === "none" ? null : { rgb: color } }),
  align: side => ({ ht: { left: 1, center: 2, right: 3 }[side] }), borders: on => ({ bd: on ? { t: line, b: line, l: line, r: line } : null }),
  number: (kind, { currency }) => ({ n: kind === "currency" ? { pattern: currencyPattern(currency) } : NUMBER_FORMATS[kind] ? { pattern: NUMBER_FORMATS[kind] } : null })
});

/** The look of cells, and the sheets of the workbook, for the Assistant. */
export class SheetLook {
  constructor(adapter) { this.adapter = adapter; }

  get _ids() { return this.adapter.currentWorkbook.getUnitId(); }

  _range(asked, sheet) {
    const range = parseRange(String(asked).trim());
    if (!range) throw contractError("CELL_UNKNOWN", "The range is a name such as A1:D20 or B2");
    const area = { startRow: Math.min(range.startRow, range.endRow), endRow: Math.max(range.startRow, range.endRow), startColumn: Math.min(range.startColumn, range.endColumn), endColumn: Math.max(range.startColumn, range.endColumn) };
    if (area.endRow >= sheet.rowCount || area.endColumn >= sheet.columnCount) throw contractError("CELL_OUTSIDE", `The sheet has ${sheet.rowCount} rows and ${sheet.columnCount} columns`);
    if ((area.endRow - area.startRow + 1) * (area.endColumn - area.startColumn + 1) > MOST_CELLS) throw contractError("RANGE_TOO_LARGE", `At most ${MOST_CELLS} cells at a time`);
    return area;
  }

  async format({ range: asked, sheet: name = null, merge, columnWidth, rowHeight, currency, ...looks }) {
    const { adapter } = this, { cells } = adapter;
    if (currency) looks.number = "currency";
    if (!Object.keys(looks).length && merge === undefined && !columnWidth && !rowHeight) throw contractError("NOTHING_TO_CHANGE", "Say how the cells should look");
    adapter.commitPending();
    const sheet = cells._sheet(name), range = this._range(asked, sheet), place = { unitId: this._ids, subUnitId: sheet.id };
    if (adapter.table) throw contractError("FORMAT_NOT_KEPT", "A text file such as .csv keeps no formatting; save it as .xlsx first (office.document.save-as)");
    this.show(sheet.id);
    if (merge === true) {
      if (range.startRow === range.endRow && range.startColumn === range.endColumn) throw contractError("NOTHING_TO_CHANGE", "One cell alone can't be merged");
      for (let row = range.startRow; row <= range.endRow; row += 1) for (let column = range.startColumn; column <= range.endColumn; column += 1) {
        const cell = sheet.cellData?.[row]?.[column];
        if ((row !== range.startRow || column !== range.startColumn) && cell && (cell.f || cell.p || (cell.v ?? "") !== "")) throw contractError("CELLS_NOT_EMPTY", "Only the first cell's content stays in merged cells, and others hold something. Move or empty them first");
      }
    }
    if (Object.keys(looks).length) {
      const s = Object.assign({}, ...Object.entries(looks).map(([look, value]) => LOOKS[look](value, { currency }))), value = {};
      for (let row = range.startRow; row <= range.endRow; row += 1) { value[row] = {}; for (let column = range.startColumn; column <= range.endColumn; column += 1) value[row][column] = { s }; }
      await adapter.ask("sheet.command.set-range-values", { ...place, range, value });
    }
    if (merge !== undefined) await adapter.ask(merge ? "sheet.command.add-worksheet-merge" : "sheet.command.remove-worksheet-merge", { ...place, selections: [range], ranges: [range] });
    if (columnWidth) await adapter.ask("sheet.command.set-worksheet-col-width", { ...place, ranges: [range], value: columnWidth });
    if (rowHeight) await adapter.ask("sheet.command.set-row-height", { ...place, ranges: [range], value: rowHeight });
    return { sheet: sheet.name, range: rangeName(range) };
  }

  /** Whether these cells look as asked. */
  looks({ range: asked, sheet: name = null, merge: _merge, columnWidth: _width, rowHeight: _height, currency, ...looks }) {
    if (currency) looks.number = "currency";
    const { adapter } = this, sheet = adapter.cells._sheet(name), { startRow, startColumn } = this._range(asked, sheet), given = sheet.cellData?.[startRow]?.[startColumn]?.s;
    const style = (typeof given === "string" ? adapter.currentWorkbook.getSnapshot().styles[given] : given) || {};
    return Object.entries(looks).every(([look, value]) => Object.entries(LOOKS[look](value, { currency })).every(([key, wanted]) => {
      const now = style[key];
      if (wanted === null) return !now;
      if (typeof wanted !== "object") return (now ?? 0) === wanted;
      return Object.entries(wanted).every(([part, item]) => (typeof item === "object" ? Boolean(now?.[part]) : (now?.[part] ?? 0) === item));
    }));
  }

  /** Puts a sheet on screen. */
  show(id) {
    const { adapter } = this;
    if (adapter.currentWorkbook.getActiveSheet().getSheetId() !== id) adapter.commands.syncExecuteCommand("sheet.operation.set-worksheet-active", { unitId: this._ids, subUnitId: id });
  }

  _newName(name) {
    const { sheets } = this.adapter.cells.workbook, wanted = String(name || "").trim();
    if (!wanted || wanted.length > 31 || NAME_FORBIDS.test(wanted) || /^'|'$/u.test(wanted)) throw contractError("SHEET_NAME_INVALID", "A sheet name has 1 to 31 characters, without [ ] : * ? / \\ and without ' at its ends");
    if (Object.values(sheets).some(sheet => sheet.name.toLowerCase() === wanted.toLowerCase())) throw contractError("SHEET_NAME_TAKEN", "There is already a sheet with this name");
    return wanted;
  }

  async change({ action, sheet: name = null, name: wanted, position }) {
    const { adapter } = this, { cells } = adapter, unitId = this._ids;
    adapter.commitPending();
    const count = cells.workbook.sheetOrder.length;
    if (action === "add") {
      const id = `sheet-${crypto.randomUUID()}`;
      const free = () => { for (let number = count + 1; ; number += 1) { const text = adapter.t("Sheet1").replace(/1$/u, String(number)); if (!Object.values(cells.workbook.sheets).some(sheet => sheet.name.toLowerCase() === text.toLowerCase())) return text; } };
      await adapter.ask("sheet.command.insert-sheet", { unitId, index: position ? Math.min(position, count + 1) - 1 : count, sheet: { id, name: wanted === undefined ? free() : this._newName(wanted), rowCount: 200, columnCount: 30 } });
      this.show(id);
    } else {
      const { id } = cells._sheet(name);
      if (action === "show") this.show(id);
      else if (action === "rename") await adapter.ask("sheet.command.set-worksheet-name", { unitId, subUnitId: id, name: this._newName(wanted) });
      else if (action === "delete") {
        if (count < 2) throw contractError("LAST_SHEET", "A spreadsheet needs at least one sheet");
        await adapter.ask("sheet.command.remove-sheet", { unitId, subUnitId: id });
      } else {
        if (!position || position > count) throw contractError("SHEET_POSITION", `position is 1 to ${count}`);
        if (cells.workbook.sheetOrder.indexOf(id) !== position - 1) await adapter.ask("sheet.command.set-worksheet-order", { unitId, subUnitId: id, order: position - 1 });
      }
    }
    const { sheets, sheetOrder } = cells.workbook;
    return { sheets: sheetOrder.map(id => sheets[id].name), onScreen: adapter.currentWorkbook.getActiveSheet().getName() };
  }
}
