import { contractError } from "@appmage/app-sdk";
import { columnIndex } from "./FormulaText.js";
import { MoveRefusal, SIDES, movedGrid, movedIndex, movedSpan } from "./SheetMoves.js";
import { moveInWorkbook } from "./WorkbookMoves.js";

const VALUES = "sheet.mutation.set-range-values", FOLLOW = "office.mutation.follow-move";
const NOTHING = { redos: [], undos: [] };
/** The engine's commands that add, remove or move whole rows and columns. */
const COMMANDS = {
  "sheet.command.insert-row": ["row", "insert"], "sheet.command.insert-col": ["column", "insert"],
  "sheet.command.remove-row": ["row", "remove"], "sheet.command.remove-col": ["column", "remove"],
  "sheet.command.move-rows": ["row", "move"], "sheet.command.move-cols": ["column", "move"]
};
/** What runs their mutations: anything else that shifts rows is not followed, and is refused by the adapter. */
const FOLLOWED = new Set(["sheet.command.insert-row-by-range", "sheet.command.insert-col-by-range", "sheet.command.remove-row-by-range", "sheet.command.remove-col-by-range",
  "sheet.command.move-rows", "sheet.command.move-cols", "univer.command.undo", "univer.command.redo"]);
const LINES = new Set(["insert-row", "insert-col", "remove-rows", "remove-col", "move-rows", "move-columns"].map(name => `sheet.mutation.${name}`));

/**
 * Adding, removing and moving rows and columns: every formula, name, rule, comment, filter and chart follows its cells.
 * The engine moves cells and merged areas; what else follows is added to the same command, so one undo takes all of it back.
 */
export class RowsAndColumns {
  constructor(adapter) {
    this.adapter = adapter;
    this.t = adapter.t.bind(adapter);
  }

  get workbook() { return this.adapter.currentWorkbook.getSnapshot(); }

  attach(injector) {
    const { adapter } = this, { SheetInterceptorService } = adapter.vendor;
    this.states = new Map();
    this.count = 0;
    adapter.commands.registerCommand({ id: FOLLOW, type: 2, handler: (_accessor, params) => this._follow(params) });
    injector.get(SheetInterceptorService).interceptCommand({ getMutations: info => (COMMANDS[info.id] && adapter.ready ? this._mutations(info) : NOTHING) });
  }

  /** Whether this mutation belongs to a command whose references follow. */
  follows(info) { return LINES.has(info.id) && !this.adapter.table && FOLLOWED.has(info.params?.trigger); }

  /** The ids of sheet names, and of all sheets of "First:Last". */
  _idOf() {
    const { sheets, sheetOrder } = this.workbook, order = this.adapter.book?.sheets.map(({ id, name }) => ({ id, name: sheets[id]?.name ?? name })) || sheetOrder.map(id => sheets[id]);
    const find = name => order.findIndex(sheet => sheet.name.toLowerCase() === String(name ?? "").toLowerCase());
    return name => {
      if (!String(name ?? "").includes(":")) return order[find(name)]?.id;
      const [from, to] = name.split(":").map(find).sort((a, b) => a - b);
      return from < 0 ? [] : order.slice(from, to + 1).map(({ id }) => id);
    };
  }

  _moveOf({ id, params }) {
    const [axis, kind] = COMMANDS[id], [start, end] = SIDES[axis], { adapter } = this;
    const sheet = params.subUnitId || adapter.currentWorkbook.getActiveSheet().getSheetId();
    if (kind !== "move") return { sheet, axis, kind, at: params.range[start], count: params.range[end] - params.range[start] + 1 };
    const range = params.range || adapter._selectedRange();
    return { sheet, axis, kind, at: range[start], count: range[end] - range[start] + 1, to: params.toRange[start] };
  }

  /** What the command does besides moving cells, worked out before anything changes. */
  _mutations(info) {
    const { adapter } = this, move = this._moveOf(info);
    if (adapter.table) return NOTHING;   // a text file has no formulas
    if (move.kind === "move" && move.to >= move.at && move.to <= move.at + move.count) return NOTHING;
    try {
      if (adapter.tables.hidesRows(move.sheet)) throw new MoveRefusal("hidden");
      const idOf = this._idOf(), unitId = adapter.currentWorkbook.getUnitId();
      const { changed, added, placed } = movedGrid(this.workbook.sheets, move, idOf);
      if (adapter.book && !adapter.book.lossReason) adapter.book.restore(moveInWorkbook(adapter.book, move, idOf));   // tried first: it may refuse
      const next = {}, before = {}, put = (all, sheet, row, column, cell) => { ((all[sheet] ||= {})[row] ||= {})[column] = cell; };
      for (const item of changed) {
        const { v = null, t = null } = item.cell;
        put(next, item.sheet, item.next.row, item.next.column, { f: item.formula, v, t });
        put(before, item.sheet, item.row, item.column, { f: item.cell.f, v, t });
      }
      for (const { row, column, formula } of added) put(next, move.sheet, row, column, { f: formula });
      const values = all => Object.entries(all).map(([subUnitId, cellValue]) => ({ id: VALUES, params: { unitId, subUnitId, cellValue } }));
      const follow = isUndo => ({ id: FOLLOW, params: { unitId, move, placed, isUndo, step: this.count } });
      this.count += 1;
      return { redos: [follow(false), ...values(next)], undos: [...values(before), follow(true)] };
    } catch (error) {
      if (error.code !== "MOVE_REFUSED") throw error;
      this.refusal = error;
      if (!this.isAsked) adapter.shellApp._alert?.(this.explain(error));
      throw new adapter.vendor.CustomCommandExecutionError(error.message);
    }
  }

  /** The workbook and the filters after the move, or as they were before it. */
  _follow({ move, placed, isUndo, step }) {
    const { adapter } = this, { tables } = adapter;
    if (isUndo) {
      const { book, state, filters, changed } = this.states.get(step);
      this.states.delete(step);
      if (state) book.restore(state);
      if (!adapter.extension) adapter.book = book;   // a new spreadsheet that was saved since: written as a whole again
      Object.assign(tables, { filters: new Map(filters), changed: new Set(changed) });
    } else {
      const { book } = adapter;
      const state = book && !book.lossReason ? moveInWorkbook(book, move, this._idOf()) : null;
      this.states.set(step, { book, state, filters: new Map(tables.filters), changed: new Set(tables.changed) });
      this._moveFilter(move);
    }
    adapter.nameFormulas();
    tables.showState();
    adapter.calculateAfterMove(move, isUndo ? placed.map(({ before }) => before) : placed);
    return true;
  }

  _moveFilter(move) {
    const { tables } = this.adapter, filter = tables.filters.get(move.sheet), [start, end, last] = SIDES[move.axis];
    if (!filter) return;
    const span = movedSpan(move, filter.range[start], filter.range[end], last);
    if (!span || (move.axis === "row" && movedIndex(move, filter.range.startRow) !== span[0])) tables.filters.delete(move.sheet);
    else tables.filters.set(move.sheet, { ...filter, range: { ...filter.range, [start]: span[0], [end]: span[1] } });
  }

  // ── For the person and the Assistant ──
  /** Adds as many rows (columns) as are selected in front of them. */
  insert(axis) {
    const range = this.adapter._selectedRange(), [start, end] = SIDES[axis];
    return range ? this._insertAt(range[end] - range[start] + 1, axis) : Promise.resolve(false);
  }
  _insertAt(value, axis) { return this.adapter._run(axis === "row" ? "sheet.command.insert-multi-rows-above" : "sheet.command.insert-multi-cols-before", { value }); }

  remove(axis) {
    const range = this.adapter._selectedRange();
    return range ? this._removeAt(axis, range) : Promise.resolve(false);
  }
  _removeAt(axis, range) { return this.adapter._run(axis === "row" ? "sheet.command.remove-row" : "sheet.command.remove-col", { range: this._lines(axis, range[SIDES[axis][0]], range[SIDES[axis][1]]) }); }

  _lines(axis, from, to) {
    const { rowCount, columnCount } = this.workbook.sheets[this.adapter.currentWorkbook.getActiveSheet().getSheetId()];
    return axis === "row" ? { startRow: from, endRow: to, startColumn: 0, endColumn: columnCount - 1, rangeType: 1 } : { startRow: 0, endRow: rowCount - 1, startColumn: from, endColumn: to, rangeType: 2 };
  }

  /** "5", "5:7", "C" or "B:D" as { axis, at, count }. */
  static linesOf(text) {
    const [, from, to = from] = /^\s*(\d{1,7}|[A-Za-z]{1,3})(?:\s*:\s*(\d{1,7}|[A-Za-z]{1,3}))?\s*$/u.exec(String(text ?? "")) || [];
    const isRow = /^\d/u.test(from || ""), index = name => (isRow ? Number(name) - 1 : columnIndex(name));
    if (!from || isRow !== /^\d/u.test(to) || index(from) < 0 || index(to) < index(from)) throw contractError("LINES_UNKNOWN", "Rows are given as 5 or 5:7, columns as C or C:E");
    return { axis: isRow ? "row" : "column", at: index(from), count: index(to) - index(from) + 1 };
  }

  /** The change the Assistant asks for. A refusal is an error with the reason instead of a message on screen. */
  async change({ action, lines, before }) {
    const { adapter } = this, { axis, at, count } = RowsAndColumns.linesOf(lines);
    adapter.commitPending();
    const range = this._lines(axis, at, at + count - 1), unitId = adapter.currentWorkbook.getUnitId(), subUnitId = adapter.currentWorkbook.getActiveSheet().getSheetId();
    const { [axis === "row" ? "rowCount" : "columnCount"]: size } = this.workbook.sheets[subUnitId], target = action === "move" ? RowsAndColumns.linesOf(before) : null;
    if (target && target.axis !== axis) throw contractError("LINES_UNKNOWN", "Rows go in front of a row, columns in front of a column");
    if (at + count > size || target?.at >= size || (action === "delete" && count >= size)) throw contractError("LINES_OUTSIDE", `The sheet has ${size} ${axis}s`);
    if (target && target.at >= at && target.at <= at + count) throw contractError("LINES_UNKNOWN", "They are already there");
    Object.assign(this, { isAsked: true, refusal: null });
    let isDone;
    try {
      if (action === "delete") isDone = await this._removeAt(axis, range);
      else if (action === "insert") {
        const primary = { actualRow: range.startRow, actualColumn: range.startColumn, startRow: range.startRow, endRow: range.startRow, startColumn: range.startColumn, endColumn: range.startColumn, isMerged: false, isMergedMainCell: false };
        await adapter._run("sheet.operation.set-selections", { unitId, subUnitId, selections: [{ range, primary, style: null }] });
        isDone = await this._insertAt(count, axis);
      } else isDone = await adapter._run(axis === "row" ? "sheet.command.move-rows" : "sheet.command.move-cols", { unitId, subUnitId, range, fromRange: { ...range }, toRange: this._lines(axis, target.at, target.at + count - 1) });
    } finally { this.isAsked = false; }
    if (!isDone) throw this.refusal ? Object.assign(new Error(this.explain(this.refusal)), { code: this.refusal.code }) : contractError("NOT_CHANGED", "The rows or columns could not be changed, for example because merged cells reach over their edge");
    return { action, lines, count };
  }

  explain({ reason, detail }) {
    return ({
      hidden: () => this.t("Rows, columns and cells can't be moved while a filter is on. Choose Show all rows first."),
      filter: () => this.t("Columns of a filtered table can't be added or removed. Choose Show all rows first."),
      array: () => this.t("The array formula in {cell} covers cells on both sides of this place, so it can't be split. Nothing was changed.", { cell: detail }),
      table: () => this.t("This would change the headings, totals or columns of a formatted table, which Office can't do yet. Rows between its entries work. Nothing was changed."),
      pivot: () => this.t("This would cut through a pivot table or the data it is made from. Nothing was changed."),
      sheets: () => this.t("A formula adds up the same cells of several sheets, and this would shift them in only one. Nothing was changed."),
      protected: () => this.t("This sheet is protected, so its rows and columns can't be changed.")
    }[reason] || (() => this.t("This sheet holds form fields or other parts that Office can't move along yet. Nothing was changed.")))();
  }
}
