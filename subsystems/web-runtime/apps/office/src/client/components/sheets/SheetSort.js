import { cellName, mapPlaces, placesIn } from "./FormulaText.js";

/**
 * Sorting the rows of a table so that every value and formula stays right. A formula that uses its own row moves with it;
 * one that uses all sorted rows (a total, a lookup) does not change. Anything that would point at another row afterwards
 * is a reason not to sort: `SortRefusal.reason` says which, `cell` where.
 */
export class SortRefusal extends Error {
  constructor(reason, cell = "") { super(`Not sorted: ${reason} ${cell}`.trim()); Object.assign(this, { code: "SORT_REFUSED", reason, cell }); }
}

const NUMBER = 2, BOOLEAN = 3;
const ERROR_VALUE = /^#(?:[A-Z/0]+[!?]|N\/A)$/u;
/** Functions that find their cell by its position, so a moved row gives another result. */
const POSITION = /(?<![\w.])(?:INDIRECT|OFFSET|ROW|CELL)\s*\(/iu, FAR_POSITION = /(?<![\w.])(?:INDIRECT|OFFSET)\s*\(/iu;

const textOf = cell => (cell?.p?.body ? cell.p.body.dataStream.replace(/\r\n$/u, "") : cell?.v ?? "");
export const isEmpty = cell => !cell || (!cell.f && textOf(cell) === "");
const at = (sheet, row, column) => sheet.cellData?.[row]?.[column];

/** The table around a cell: as far as filled cells go without an empty row or column between them. */
export function tableAround(sheet, row, column) {
  const area = { startRow: row, endRow: row, startColumn: column, endColumn: column };
  const lastRow = Object.keys(sheet.cellData || {}).reduce((last, key) => Math.max(last, Number(key)), row);
  const filled = (fromRow, toRow, fromColumn, toColumn) => {
    for (let r = Math.max(0, fromRow); r <= Math.min(lastRow, toRow); r += 1) for (let c = Math.max(0, fromColumn); c <= toColumn; c += 1) if (!isEmpty(at(sheet, r, c))) return true;
    return false;
  };
  for (let grown = true; grown;) {
    grown = false;
    while (area.startRow > 0 && filled(area.startRow - 1, area.startRow - 1, area.startColumn - 1, area.endColumn + 1)) { area.startRow -= 1; grown = true; }
    while (area.endRow < lastRow && filled(area.endRow + 1, area.endRow + 1, area.startColumn - 1, area.endColumn + 1)) { area.endRow += 1; grown = true; }
    while (area.startColumn > 0 && filled(area.startRow - 1, area.endRow + 1, area.startColumn - 1, area.startColumn - 1)) { area.startColumn -= 1; grown = true; }
    while (filled(area.startRow - 1, area.endRow + 1, area.endColumn + 1, area.endColumn + 1)) { area.endColumn += 1; grown = true; }
  }
  return area.startRow === area.endRow && area.startColumn === area.endColumn && isEmpty(at(sheet, row, column)) ? null : area;
}

/** The table without the total rows under it: rows whose formulas use several rows above them. */
export function withoutTotals(sheet, area) {
  let { endRow } = area;
  const isTotal = row => {
    for (let column = area.startColumn; column <= area.endColumn; column += 1) {
      const formula = at(sheet, row, column)?.f;
      if (formula && placesIn(formula).some(({ sheet: other, range }) => other === null && range.endRow > range.startRow && range.startRow >= area.startRow && range.endRow < row
        && range.startColumn <= area.endColumn && range.endColumn >= area.startColumn)) return true;
    }
    return false;
  };
  while (endRow > area.startRow + 1 && isTotal(endRow)) endRow -= 1;
  return { ...area, endRow };
}

/** Numbers first, then text, true and false, errors; as in every spreadsheet program. Text files hold numbers as text. */
function keyOf(cell) {
  const value = textOf(cell);
  if (value === "") return { kind: 4, value };
  if (cell.t === BOOLEAN) return { kind: 2, value: Number(value) };
  if (typeof value === "number") return { kind: 0, value };
  const text = String(value).trim();
  if (cell.t === NUMBER && text !== "" && Number.isFinite(Number(text))) return { kind: 0, value: Number(text) };
  if (cell.t !== 4 && /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(text) && cell.s === "plain-text") return { kind: 0, value: Number(text.replace(/,/gu, "")) };
  return ERROR_VALUE.test(text) ? { kind: 3, value: text } : { kind: 1, value: text };
}

/** Whether the first row holds headings: true, false, or null when the cells do not tell. */
export function hasHeadings(sheet, area, styleOf = () => null) {
  if (area.endRow === area.startRow) return false;
  let differs = false;
  for (let column = area.startColumn; column <= area.endColumn; column += 1) {
    const top = at(sheet, area.startRow, column), kind = keyOf(top).kind;
    if (kind === 4) continue;
    if (kind !== 1 || top.f) return false;
    const next = keyOf(at(sheet, area.startRow + 1, column)).kind;
    if (next !== 1 && next !== 4) differs = true;
    const [mine, below] = [styleOf(top), styleOf(at(sheet, area.startRow + 1, column))];
    if (Boolean(mine?.bl) !== Boolean(below?.bl) || (mine?.bg?.rgb || "") !== (below?.bg?.rgb || "")) differs = true;
  }
  return differs || null;
}

const overlaps = (a, b) => a.startRow <= b.endRow && a.endRow >= b.startRow && a.startColumn <= b.endColumn && a.endColumn >= b.startColumn;

/**
 * The cells after sorting, as { row: { column: cell } }, or null when they are in order already. `rows` are the rows that
 * move, `places` what else in the workbook points at cells of this sheet, as ranges.
 */
export function sortRows({ workbook, sheetId, area, rows, column, descending = false, places = [], language }) {
  const sheet = workbook.sheets[sheetId], first = rows[0], last = rows[rows.length - 1];
  const moving = { ...area, startRow: first, endRow: last }, moves = new Set(rows);
  const touches = range => overlaps(range, moving) && (range.startRow === range.endRow ? moves.has(range.startRow) : rows.some(row => row >= range.startRow && row <= range.endRow));   // hidden rows stay
  const coversAll = range => range.startRow <= first && range.endRow >= last;
  if ((sheet.mergeData || []).some(touches)) throw new SortRefusal("merged");
  if (places.some(range => touches(range) && !coversAll(range))) throw new SortRefusal("attached");

  const collator = new Intl.Collator(language, { sensitivity: "base", numeric: true });
  const compare = (a, b) => (a.kind !== b.kind ? a.kind - b.kind : a.kind === 1 ? collator.compare(a.value, b.value) : a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  const order = rows.map(row => ({ row, key: keyOf(at(sheet, row, column)) }))
    .sort((a, b) => (a.key.kind === 4 || b.key.kind === 4 ? a.key.kind - b.key.kind : descending ? compare(b.key, a.key) : compare(a.key, b.key)) || a.row - b.row)   // empty cells stay last
    .map(item => item.row);
  if (order.every((row, index) => row === rows[index])) return null;

  for (const [id, other] of Object.entries(workbook.sheets)) for (const [rowKey, line] of Object.entries(other.cellData || {})) for (const [columnKey, cell] of Object.entries(line || {})) {
    if (!cell?.f) continue;
    const row = Number(rowKey), own = Number(columnKey), name = cellName(row, own);
    const inside = id === sheetId && moves.has(row) && own >= area.startColumn && own <= area.endColumn;
    if ((inside ? POSITION : FAR_POSITION).test(cell.f)) throw new SortRefusal(inside ? "own-formula" : "other-formula", name);
    for (const { sheet: named, range } of placesIn(cell.f)) {
      const isHere = named === null ? id === sheetId : named.toLowerCase() === String(sheet.name).toLowerCase();
      if (named?.includes(":")) throw new SortRefusal(inside ? "own-formula" : "other-formula", name);   // several sheets at once
      if (!isHere || !touches(range) || coversAll(range)) continue;
      const isOwnRow = inside && range.startRow === row && range.endRow === row && range.startColumn >= area.startColumn && range.endColumn <= area.endColumn;
      if (!isOwnRow) throw new SortRefusal(inside ? "own-formula" : "other-formula", id === sheetId ? name : `${other.name}!${name}`);
    }
  }

  const cells = {};
  order.forEach((from, index) => {
    const to = rows[index], line = cells[to] = {};
    for (let c = area.startColumn; c <= area.endColumn; c += 1) {
      const cell = at(sheet, from, c) || {};
      const follow = ({ sheet: named, range, text }) => ((named === null || named.toLowerCase() === String(sheet.name).toLowerCase()) && touches(range) && !coversAll(range)
        ? text.replace(/(\$?[A-Za-z]{1,3}\$?)\d+/gu, (_, letters) => `${letters}${to + 1}`) : null);
      line[c] = { v: cell.v ?? null, t: cell.t ?? null, f: cell.f ? mapPlaces(cell.f, follow) : null, si: null, p: cell.p ? structuredClone(cell.p) : null, s: typeof cell.s === "object" && cell.s ? structuredClone(cell.s) : cell.s ?? null };
    }
  });
  return cells;
}
