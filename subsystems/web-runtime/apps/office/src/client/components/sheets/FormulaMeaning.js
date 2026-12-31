import { placesIn, shiftFormula } from "./FormulaText.js";
import { engineFormula } from "./EngineFormula.js";

const NOWHERE = { sheet: null, row: -1, column: -1 };
const isEmpty = value => value === undefined || value === null || value === "";

/**
 * What the calculation engine gets of the open workbook: every formula in the engine's words. A formula it can't work out
 * is left out, so its cell keeps the value of the file, and is marked together with everything calculated from it.
 */
export class FormulaMeaning {
  constructor(adapter) { this.adapter = adapter; }

  attach(injector) {
    const { FormulaDataModel, IFunctionService } = this.adapter.vendor;
    const model = injector.get(FormulaDataModel), read = model.getFormulaData.bind(model), functions = injector.get(IFunctionService);
    this.hasFunction = name => functions.hasExecutor(name) || name === "LET" || name === "LAMBDA";
    this.marks = new Map();
    this.names = new Map();
    this.refresh();
    model.getFormulaData = () => this.translate(read());
  }

  /** Tables or names changed: what formulas were read as before no longer holds. */
  refresh() {
    const { book } = this.adapter;
    this.tables = book?.tables || [];
    this.read = new Map();
  }

  /** The names formulas can use, as [{ name, formula, sheet }] for the engine; the others are known to be unusable. */
  readNames(names, { follow = true } = {}) {
    if (!follow) {   // a workbook Office can't write: its names and tables would not go along when rows move
      this.names = new Map(names.map(({ name }) => [name.toLowerCase(), null]));
      this.nameItems = new Map();
      this.refresh();
      this.tables = [];
      return [];
    }
    this.refresh();
    const uses = new Map(), left = new Map();
    for (const { name } of names) uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) || 0) + 1);
    this.names = new Map(names.map(({ name }) => [name.toLowerCase(), uses.get(name.toLowerCase()) === 1 ? name : null]));   // two meanings: better no result than a wrong one
    for (const item of names) if (this.names.get(item.name.toLowerCase())) left.set(item.name, item);
    let isSettled = false;
    while (!isSettled) {   // a name can stand for a formula with another name in it
      isSettled = true;
      for (const [name, item] of left) {
        const { text, names: others } = this._engine(item.formula, NOWHERE);
        if (text === undefined) { left.delete(name); this.names.set(name.toLowerCase(), null); isSettled = false; } else Object.assign(item, { text, others });
      }
    }
    this.nameItems = left;
    this.read = new Map();
    return [...left.values()].map(({ name, text, sheet }) => ({ name, formula: text, sheet }));
  }

  _engine(formula, place) { return engineFormula(formula, { place, tables: this.tables, names: this.names, hasFunction: this.hasFunction }); }

  _meaning(formula, place) {
    if (formula.includes("[")) return this._engine(formula, place);   // can mean something else in another row
    let found = this.read.get(formula);
    if (!found) this.read.set(formula, found = this._engine(formula, place));
    return found;
  }

  /** The formulas of the grid for the engine, and the marks of the cells it can't work out. */
  translate(data) {
    const unitId = this.adapter.currentWorkbook?.getUnitId(), snapshot = this.adapter.currentWorkbook?.getSnapshot(), marks = new Map(), calculated = [];
    const mark = (sheet, row, column, kind) => { if (!marks.has(sheet)) marks.set(sheet, new Map()); marks.get(sheet).set(`${row}:${column}`, { row, column, kind }); };
    this._leaveArrays(data[unitId] || {}, mark);
    for (const [sheet, rows] of Object.entries(data[unitId] || {})) for (const [rowText, line] of Object.entries(rows || {})) for (const [columnText, item] of Object.entries(line || {})) {
      if (!item?.f) continue;
      const row = Number(rowText), column = Number(columnText), formula = item.x || item.y ? shiftFormula(item.f, item.y || 0, item.x || 0) : item.f;
      const { text, names, problem } = this._meaning(formula, { sheet, row, column });
      if (problem) {
        const value = snapshot.sheets[sheet]?.cellData?.[row]?.[column]?.v, hasValue = !isEmpty(value) && value !== "#NAME?";
        if (problem === "unknown" && !hasValue) continue;   // a typing mistake: #NAME? is the right answer
        delete line[columnText];
        mark(sheet, row, column, hasValue ? "kept" : "empty");
      } else {
        line[columnText] = { f: text };
        calculated.push({ sheet, row, column, text, names });
      }
    }
    if (marks.size) this._markDependents(marks, calculated);
    this.marks = marks;
    return data;
  }

  /** An array formula over several cells: the engine would find its own results in the way (#SPILL!), so they stay as they are. */
  _leaveArrays(data, mark) {
    for (const { id, arrays } of this.adapter.book?.sheets || []) for (const range of arrays || []) {
      if (!range || (range.startRow === range.endRow && range.startColumn === range.endColumn)) continue;
      for (let row = range.startRow; row <= range.endRow; row += 1) for (let column = range.startColumn; column <= range.endColumn; column += 1) {
        if (data[id]?.[row]) delete data[id][row][column];
        mark(id, row, column, "kept");
      }
    }
  }

  /** A result worked out from a marked cell can be as old as that cell. */
  _markDependents(marks, calculated) {
    const idOf = new Map(Object.values(this.adapter.currentWorkbook.getSnapshot().sheets).map(({ id, name }) => [name.toLowerCase(), id]));
    const placesOfName = (name, seen = new Set()) => {
      if (seen.has(name)) return [];
      seen.add(name);
      const item = this.nameItems?.get(name);
      return item ? [...placesIn(item.text), ...item.others.flatMap(other => placesOfName(other, seen))] : [];
    };
    const touches = ({ sheet, range }, own) => {
      const id = sheet === null ? own : idOf.get(sheet.toLowerCase()), found = marks.get(id);
      if (!found) return false;
      if ((range.endRow - range.startRow + 1) * (range.endColumn - range.startColumn + 1) < found.size) {
        for (let row = range.startRow; row <= range.endRow; row += 1) for (let column = range.startColumn; column <= range.endColumn; column += 1) if (found.has(`${row}:${column}`)) return true;
        return false;
      }
      for (const { row, column } of found.values()) if (row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn) return true;
      return false;
    };
    let left = calculated.map(item => ({ ...item, places: [...placesIn(item.text), ...item.names.flatMap(name => placesOfName(name))] })).filter(({ places }) => places.length), before;
    do {
      before = left.length;
      left = left.filter(({ sheet, row, column, places }) => {
        if (!places.some(place => touches(place, sheet))) return true;
        if (!marks.has(sheet)) marks.set(sheet, new Map());
        marks.get(sheet).set(`${row}:${column}`, { row, column, kind: "dependent" });
        return false;
      });
    } while (left.length < before);
  }

  /** "kept", "empty" or "dependent" for a marked cell, else null. */
  kindAt(sheet, row, column) { return this.marks?.get(sheet)?.get(`${row}:${column}`)?.kind || null; }

  explain(kind) {
    const { adapter } = this;
    return ({
      kept: () => adapter.t("Office can't calculate this formula. It shows the last value in the file, which may be out of date."),
      empty: () => adapter.t("Office can't calculate this formula. Other spreadsheet programs may show its result."),
      dependent: () => adapter.t("This result uses a cell that Office can't calculate, so it may be out of date.")
    }[kind] || (() => ""))();
  }
}
