/** The cell references inside a formula, moved by rows and columns the way a copied formula moves. */

export function columnName(index) {
  let name = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

export function columnIndex(name) {
  let index = 0;
  for (const letter of name.toUpperCase()) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

export const cellName = (row, column) => `${columnName(column)}${row + 1}`;

export function parseCellName(name) {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/u.exec(name || "");
  return match ? { row: Number(match[2]) - 1, column: columnIndex(match[1]) } : null;
}

export function parseRange(ref) {
  const [from, to = from] = String(ref || "").split(":");
  const start = parseCellName(from), end = parseCellName(to);
  return start && end ? { startRow: start.row, endRow: end.row, startColumn: start.column, endColumn: end.column } : null;
}

export const rangeName = (range) => {
  const from = cellName(range.startRow, range.startColumn), to = cellName(range.endRow, range.endColumn);
  return from === to ? from : `${from}:${to}`;
};

export const LAST_ROW = 1048575, LAST_COLUMN = 16383;
const REFERENCE = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(.!])|(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\w(.!])|(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\w(.!])/gu;

export function shiftFormula(formula, rows, columns) {
  if (!rows && !columns) return formula;
  const row = (fixed, number) => { const next = fixed ? Number(number) : Number(number) + rows; return next < 1 || next > LAST_ROW + 1 ? null : `${fixed}${next}`; };
  const column = (fixed, name) => { const next = columnIndex(name) + (fixed ? 0 : columns); return next < 0 || next > LAST_COLUMN ? null : `${fixed}${columnName(next)}`; };
  const both = (a, b, join = "") => (a === null || b === null ? "#REF!" : `${a}${join}${b}`);
  // text in quotes ("A1") and quoted sheet names ('Q1 2026'!) are not references
  return formula.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/u).map((piece, index) => (index % 2 ? piece : piece.replace(REFERENCE, (match, ca, c, ra, r, ca1, c1, ca2, c2, ra1, r1, ra2, r2, at, whole) => {
    if (at > 0 && /[\w.$\\[@#]/u.test(whole[at - 1])) return match;
    if (c !== undefined) return both(column(ca, c), row(ra, r));
    if (c1 !== undefined) return both(column(ca1, c1), column(ca2, c2), ":");
    return both(row(ra1, r1), row(ra2, r2), ":");
  }))).join("");
}

// text | sheet name with "!" | cell, range, whole columns or whole rows; never part of a name, a function or another workbook
const PLACE = /("(?:[^"]|"")*")|(?<![\p{L}\p{N}_.\\$\]@#!'])((?:'(?:[^']|'')+'|[\p{L}_\\][\p{L}\p{N}_.\\]*(?::[\p{L}_\\][\p{L}\p{N}_.\\]*)?)!)?(\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d{1,7}:\$?\d{1,7})(?![\p{L}\p{N}_.(!\[])/gu;

function placeOf(text) {
  const plain = text.replace(/\$/gu, "");
  if (/^\d/u.test(plain)) { const [from, to] = plain.split(":").map(Number); return { startRow: Math.min(from, to) - 1, endRow: Math.max(from, to) - 1, startColumn: 0, endColumn: LAST_COLUMN }; }
  if (!/\d/u.test(plain)) { const [from, to] = plain.split(":").map(columnIndex); return { startRow: 0, endRow: LAST_ROW, startColumn: Math.min(from, to), endColumn: Math.max(from, to) }; }
  const range = parseRange(plain);
  return range && { startRow: Math.min(range.startRow, range.endRow), endRow: Math.max(range.startRow, range.endRow), startColumn: Math.min(range.startColumn, range.endColumn), endColumn: Math.max(range.startColumn, range.endColumn) };
}

/**
 * The formula with `change` applied to each place it points at: change({ sheet, range, text }) answers the new text, or
 * nothing to keep it. `sheet` is null for the formula's own sheet. Places in other workbooks are left out.
 */
export function mapPlaces(formula, change) {
  return String(formula).replace(PLACE, (match, quoted, prefix, text) => {
    if (quoted !== undefined) return match;
    const name = prefix?.slice(0, -1), sheet = name === undefined ? null : name.startsWith("'") ? name.slice(1, -1).replace(/''/gu, "'") : name;
    if (sheet?.includes("[")) return match;
    const range = placeOf(text);
    const next = range && change({ sheet, range, text });
    return next === undefined || next === null ? match : `${prefix || ""}${next}`;
  });
}

export function placesIn(formula) {
  const places = [];
  mapPlaces(formula, ({ sheet, range, text }) => { places.push({ sheet, range, text }); });
  return places;
}
