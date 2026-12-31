import { LAST_COLUMN, LAST_ROW, columnIndex, columnName, mapPlaces, placesIn, shiftFormula } from "./FormulaText.js";

/**
 * Rows or columns that were added, removed or moved, and where everything is afterwards.
 * A move is { sheet, axis: "row" | "column", kind: "insert" | "remove" | "move", at, count, to }; `to` is the place in
 * front of which moved rows go, counted before the move. Rules are those of other spreadsheet programs: a place follows its
 * cells, a range grows with rows added inside it and shrinks with removed ones, and what is gone is #REF!.
 */
export class MoveRefusal extends Error {
  constructor(reason, detail = "") { super(`Not moved: ${reason} ${detail}`.trim()); Object.assign(this, { code: "MOVE_REFUSED", reason, detail }); }
}

export const SIDES = { row: ["startRow", "endRow", LAST_ROW], column: ["startColumn", "endColumn", LAST_COLUMN] };

/** Where one row or column is after the move; null when it was removed. */
export function movedIndex({ kind, at, count, to }, index) {
  if (kind === "insert") return index >= at ? index + count : index;
  if (kind === "remove") return index < at ? index : index < at + count ? null : index - count;
  if (index >= at && index < at + count) return to > at ? index - at + to - count : index - at + to;
  if (to > at) return index >= at + count && index < to ? index - count : index;
  return index >= to && index < at ? index + count : index;
}

/** The row or column that is at this index after the move; null for an added one. */
export function indexBefore({ kind, at, count, to }, index) {
  if (kind === "insert") return index < at ? index : index < at + count ? null : index - count;
  if (kind === "remove") return index < at ? index : index + count;
  return movedIndex(to > at ? { kind, at: to - count, count, to: at } : { kind, at: to, count, to: at + count }, index);
}

/** What is left of start..end, as pieces in order: only a move can cut a range in several. */
export function movedPieces(move, start, end) {
  const { kind, at, count, to } = move;
  if (kind === "insert") return [[start >= at ? start + count : start, end >= at ? end + count : end]];
  if (kind === "remove") {
    const from = start < at ? start : Math.max(at, start - count), until = end < at ? end : Math.max(at - 1, end - count);
    return until < from ? [] : [[from, until]];
  }
  const cuts = [start, ...[at, at + count, to].filter(cut => cut > start && cut <= end).sort((a, b) => a - b), end + 1];
  const pieces = cuts.slice(1).map((cut, index) => [movedIndex(move, cuts[index]), movedIndex(move, cut - 1)]).filter(([from, until]) => from <= until).sort((a, b) => a[0] - b[0]);
  return pieces.reduce((list, piece) => { const last = list.at(-1); if (last && last[1] + 1 === piece[0]) last[1] = piece[1]; else list.push([...piece]); return list; }, []);
}

/** start..end after the move as one range, for a formula; null when nothing is left of it. */
export function movedSpan(move, start, end, last) {
  if (start === 0 && end === last) return [start, end];
  const pieces = movedPieces(move, start, end);
  if (pieces.length < 2) return pieces[0] && pieces[0][1] <= last ? pieces[0] : null;
  // rows went out of the range: it stays with the others, and takes in what was put between them
  const [rest] = movedPieces({ kind: "remove", at: move.at, count: move.count }, start, end);
  return movedPieces({ kind: "insert", at: move.to > move.at ? move.to - move.count : move.to, count: move.count }, ...rest)[0];
}

/** A range on the moved sheet afterwards, as pieces ({ startRow, ... }). */
export function movedRanges(move, range) {
  const [start, end, last] = SIDES[move.axis];
  if (range[start] === 0 && range[end] >= last) return [range];
  return movedPieces(move, range[start], range[end]).map(([from, to]) => ({ ...range, [start]: from, [end]: to }));
}

const PART = /^(\$?)([A-Za-z]{0,3})(\$?)(\d*)$/u;

function movedText(text, move, range, { fixedOnly, extend }) {
  const isRow = move.axis === "row", [start, end, last] = SIDES[move.axis], parts = text.split(":").map(part => PART.exec(part));
  const numberOf = ([, , letters, , digits]) => (isRow ? digits && Number(digits) - 1 : letters && columnIndex(letters));
  if (parts.some(part => numberOf(part) === "")) return null;   // whole columns keep their name when rows move
  if (fixedOnly && !parts.every(([, before, letters, middle]) => (isRow ? (letters || before ? middle : before) : before))) return null;
  let span = movedSpan(move, range[start], range[end], last);
  if (extend) span = [range[start], range[end] + move.count];
  if (!span) return "#REF!";
  if (span[0] === range[start] && span[1] === range[end]) return null;
  const isTurned = parts.length > 1 && numberOf(parts[0]) > numberOf(parts[1]);
  return parts.map(([, before, letters, middle, digits], index) => {
    const next = span[parts.length > 1 && (index === 1) !== isTurned ? 1 : 0];
    return isRow ? `${before}${letters}${middle}${next + 1}` : `${before}${columnName(next)}${middle}${digits}`;
  }).join(":");
}

/**
 * The formula after a move. `own` is the sheet the formula belongs to; `idOf` gives the sheet of a name, and all sheets of
 * "First:Last" as a list. `fixedOnly`: only places with $ follow (names of the workbook). `cell` is where the formula was:
 * a total right under a list takes in rows added between the two, or a new last entry would silently be left out of it.
 */
export function movedFormula(formula, move, { own = null, idOf = () => undefined, fixedOnly = false, cell = null } = {}) {
  const [start, end] = SIDES[move.axis], other = move.axis === "row" ? "column" : "row", [side, otherSide] = SIDES[other];
  return mapPlaces(formula, ({ sheet, range, text }) => {
    if (sheet?.includes(":")) {
      if (idOf(sheet)?.includes(move.sheet) && movedText(text, move, range, { fixedOnly }) !== null) throw new MoveRefusal("sheets", formula);
      return null;
    }
    if ((sheet === null ? own : idOf(sheet)) !== move.sheet) return null;
    const extend = Boolean(cell) && own === move.sheet && move.kind === "insert" && cell[move.axis] === move.at && range[end] === move.at - 1 && range[start] < range[end]
      && cell[other] >= range[side] && cell[other] <= range[otherSide];
    return movedText(text, move, range, { fixedOnly, extend });
  });
}

/** A rule's formula, which is written for the first cell of its ranges, afterwards. `after` are its ranges after the move. */
export function movedRule(formula, move, before, after, context) {
  const first = (ranges) => ({ row: Math.min(...ranges.map(range => range.startRow)), column: Math.min(...ranges.map(range => range.startColumn)) });
  const old = first(before), next = first(after), { axis } = move;
  let probe = next[axis];
  while (indexBefore(move, probe) === null) probe += 1;   // the first cell is a new one: take the first that was there
  const by = (text, count, cross = 0) => (axis === "row" ? shiftFormula(text, count, cross) : shiftFormula(text, cross, count));
  const cross = axis === "row" ? next.column - old.column : next.row - old.row;
  return by(movedFormula(by(formula, indexBefore(move, probe) - old[axis], cross), move, context), next[axis] - probe);
}

/** The formulas of a sheet as [row, column, cell]. */
export function* formulasOf(sheet) {
  for (const [row, line] of Object.entries(sheet.cellData || {})) for (const [column, cell] of Object.entries(line || {})) if (cell?.f) yield [Number(row), Number(column), cell];
}

/** Formulas whose result can depend on where they stand. */
const BY_PLACE = /\b(?:ROWS?|COLUMNS?|CELL|OFFSET|INDIRECT|ADDRESS|SHEETS?)\s*\(/iu;

/** Uses only cells of its own row (or column) and fixed ones. */
function isOfOwnLine(formula, axis, index) {
  const [start, end] = SIDES[axis], places = placesIn(formula);
  const isFixed = text => text.split(":").every(part => (axis === "row" ? /\$\d+$/u.test(part) || !/\d/u.test(part) : part.startsWith("$") || !/[A-Za-z]/u.test(part)));
  return places.some(({ sheet, range, text }) => sheet === null && !isFixed(text) && range[start] === index)
    && places.every(({ range, text }) => isFixed(text) || (range[start] === index && range[end] === index));
}

/**
 * What the formulas of the grid become. Answers { changed: [{ sheet, row, column, next, cell, formula }], added, placed }:
 * `row`, `column` before the move, `next` the place after it. `added` continues a column of like formulas in new rows (the
 * amounts of an invoice), so a new entry is not left out of the total; `placed` are the formulas to calculate again.
 */
export function movedGrid(sheets, move, idOf) {
  const changed = [], added = [], placed = [];
  for (const [sheet, grid] of Object.entries(sheets)) for (const [row, column, cell] of formulasOf(grid)) {
    const next = { row, column };
    if (sheet === move.sheet) { next[move.axis] = movedIndex(move, next[move.axis]); if (next[move.axis] === null) continue; }
    const formula = movedFormula(cell.f, move, { own: sheet, idOf, cell: { row, column } });
    if (formula !== cell.f) changed.push({ sheet, row, column, next, cell, formula });
    else if (BY_PLACE.test(formula)) placed.push({ sheet, ...next, before: { sheet, row, column } });
  }
  if (move.kind !== "insert" || !move.at) return { changed, added, placed };
  const grid = sheets[move.sheet], isRow = move.axis === "row", { at } = move;
  const formulaAt = (index, across) => (isRow ? grid.cellData?.[index]?.[across] : grid.cellData?.[across]?.[index])?.f;
  const moveBy = (formula, count) => (isRow ? shiftFormula(formula, count, 0) : shiftFormula(formula, 0, count));
  const lines = isRow ? Object.keys(grid.cellData?.[at - 1] || {}) : Object.keys(grid.cellData || {});
  for (const across of lines.map(Number)) {
    const formula = formulaAt(at - 1, across);
    if (!formula || !isOfOwnLine(formula, move.axis, at - 1)) continue;
    if (formulaAt(at, across) !== moveBy(formula, 1) && (at < 2 || formulaAt(at - 2, across) !== moveBy(formula, -1))) continue;
    const moved = movedFormula(formula, move, { own: move.sheet, idOf });
    for (let step = 1; step <= move.count; step += 1) added.push({ row: isRow ? at - 1 + step : across, column: isRow ? across : at - 1 + step, formula: moveBy(moved, step) });
  }
  return { changed, added, placed };
}
