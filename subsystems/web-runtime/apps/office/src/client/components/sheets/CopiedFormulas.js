import { shiftFormula } from "./FormulaText.js";

/**
 * A copied or filled formula points at the cells beside its new place, as in every spreadsheet program: =A1*2 one row
 * down is =A2*2. The sheet engine alone repeats the text in a fill and keeps only the number in a paste, so every row
 * would show the result of the first one.
 */
const VALUE = "sheet.mutation.set-range-values";
const KEPT = ["v", "t", "f", "si", "p"];

/** The mutation that writes these formulas, and the one that takes them back. `cells`: [row, column, formula]. */
function formulaChange({ unitId, subUnitId, sheet, cells }) {
  if (!cells.length) return { redos: [], undos: [] };
  const next = {}, before = {};
  for (const [row, column, formula] of cells) {
    const old = sheet.getCellRaw(row, column) || {};
    (next[row] ||= {})[column] = { f: formula, v: null, t: null, si: null, p: null };
    (before[row] ||= {})[column] = Object.fromEntries(KEPT.map(key => [key, structuredClone(old[key]) ?? null]));
  }
  return { redos: [{ id: VALUE, params: { unitId, subUnitId, cellValue: next } }], undos: [{ id: VALUE, params: { unitId, subUnitId, cellValue: before } }] };
}

/** What a paste writes. `matrix` holds the copied cells, already repeated over the target. */
export function pastedFormulas(from, to, matrix, { copyType, pasteType } = {}, sheet) {
  if (!from || copyType === "CUT" || (pasteType && !["default-paste", "special-paste-formula", "special-paste-besides-border"].includes(pasteType))) return { redos: [], undos: [] };
  const cells = [], source = from.range, target = to.range;
  matrix.forValue((row, column, cell) => {
    if (!cell?.f || target.rows[row] === undefined || target.cols[column] === undefined) return;
    const sourceRow = source.rows[row % source.rows.length], sourceColumn = source.cols[column % source.cols.length];
    cells.push([target.rows[row], target.cols[column], shiftFormula(cell.f, target.rows[row] - sourceRow, target.cols[column] - sourceColumn)]);
  });
  return formulaChange({ unitId: to.unitId, subUnitId: to.subUnitId, sheet, cells });
}

/** What a fill writes: the source repeated in the direction of the fill. */
export function filledFormulas({ source, target, unitId, subUnitId }, applyType, sheet) {
  if (applyType === "ONLY_FORMAT") return { redos: [], undos: [] };
  const from = (list, all, index) => {
    const back = all[0] < list[0], step = back ? all.length - 1 - index : index;   // up and left start at the end next to the source
    return back ? list[list.length - 1 - (step % list.length)] : list[step % list.length];
  };
  const down = target.rows[0] !== source.rows[0], cells = [];
  target.rows.forEach((row, rowIndex) => target.cols.forEach((column, columnIndex) => {
    const sourceRow = down ? from(source.rows, target.rows, rowIndex) : row, sourceColumn = down ? column : from(source.cols, target.cols, columnIndex);
    const formula = sheet.getCellRaw(sourceRow, sourceColumn)?.f;
    if (formula) cells.push([row, column, shiftFormula(formula, row - sourceRow, column - sourceColumn)]);
  }));
  return formulaChange({ unitId, subUnitId, sheet, cells });
}

export function followCopiedFormulas({ clipboard, fill, sheet }) {
  clipboard.addClipboardHook({ id: "office-formulas", onPasteCells: (from, to, matrix, payload) => pastedFormulas(from, to, matrix, payload, sheet(to.subUnitId)) });
  fill.addHook({ id: "office-formulas", onFillData: (location, _direction, applyType) => filledFormulas(location, applyType, sheet(location.subUnitId)) });
}
