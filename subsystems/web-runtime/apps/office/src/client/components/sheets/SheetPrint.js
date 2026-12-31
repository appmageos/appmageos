import { escapeHtml } from "@appmage/app-sdk";

const MAX_CELLS = 100_000, COLUMN_WIDTH = 73, ROW_HEIGHT = 19, STRING = 1, NUMBER = 2, BOOLEAN = 3;
const ALIGN = { 1: "left", 2: "center", 3: "right", 4: "justify" }, VERTICAL = { 1: "top", 2: "middle", 3: "bottom" };
const LINE = { 1: "1px solid", 2: "1px dotted", 3: "1px dotted", 4: "1px dashed", 7: "3px double", 8: "2px solid", 13: "3px solid" };
const isNumber = cell => cell?.t === NUMBER || typeof cell?.v === "number" && cell.t !== STRING && cell.t !== BOOLEAN;
const color = value => /^(?:#[\da-f]{3,8}|rgba?\([\d\s.,%]+\))$/iu.test(value?.rgb || "") ? value.rgb : null;

function css(style = {}) {
  const rules = [], add = (name, value) => value && rules.push(`${name}:${value}`);
  if (style.bl) add("font-weight", "bold");
  if (style.it) add("font-style", "italic");
  add("text-decoration", [style.ul?.s && "underline", style.st?.s && "line-through"].filter(Boolean).join(" "));
  if (Number(style.fs)) add("font-size", `${Number(style.fs)}pt`);
  if (/^[\p{L}\p{N} _-]+$/u.test(style.ff || "")) add("font-family", `'${style.ff}', sans-serif`);
  add("color", color(style.cl));
  add("background", color(style.bg));
  add("text-align", ALIGN[style.ht]);
  add("vertical-align", VERTICAL[style.vt]);
  if (style.tb === 3) add("white-space", "pre-wrap");
  for (const [side, name] of [["t", "top"], ["b", "bottom"], ["l", "left"], ["r", "right"]]) if (style.bd?.[side]?.s) add(`border-${name}`, `${LINE[style.bd[side].s] || "1px solid"} ${color(style.bd[side].cl) || "#000"}`);
  return rules.join(";");
}

/**
 * The used part of a sheet as a table for printing, or null when it is empty. `show(cell, style)` gives the text of a cell
 * as the grid shows it. Throws DOCUMENT_TOO_LARGE for a sheet no one can want on paper.
 */
export function printableSheet({ sheet, styles = {}, show }) {
  const cells = new Map(), merged = new Map(), covered = new Set(), wide = {};
  let lastRow = -1, lastColumn = -1;
  const styleOf = cell => (typeof cell?.s === "string" ? styles[cell.s] : cell?.s) || {};
  for (const [row, columns] of Object.entries(sheet.cellData || {})) for (const [column, cell] of Object.entries(columns || {})) {
    const style = styleOf(cell), text = show(cell, style);
    if (text === "" && !style.bg && !style.bd) continue;
    cells.set(`${row}:${column}`, { cell, style, text });
    if (isNumber(cell)) wide[column] = Math.max(wide[column] || 0, Math.ceil(text.length * 0.6 * (Number(style.fs) || 11) * 4 / 3) + 8);   // a cut number reads as another number
    lastRow = Math.max(lastRow, Number(row));
    lastColumn = Math.max(lastColumn, Number(column));
  }
  if (lastRow < 0) return null;
  if ((lastRow + 1) * (lastColumn + 1) > MAX_CELLS) throw Object.assign(new Error("The sheet has too many cells to print"), { code: "DOCUMENT_TOO_LARGE" });
  for (const { startRow, endRow, startColumn, endColumn } of sheet.mergeData || []) {
    merged.set(`${startRow}:${startColumn}`, { rows: endRow, columns: endColumn });
    for (let row = startRow; row <= endRow; row += 1) for (let column = startColumn; column <= endColumn; column += 1) if (row !== startRow || column !== startColumn) covered.add(`${row}:${column}`);
  }
  const shown = (data, index) => !data?.[index]?.hd, span = (data, from, to) => { let count = 0; for (let index = from; index <= to; index += 1) if (shown(data, index)) count += 1; return count; };
  const columns = [];
  for (let column = 0; column <= lastColumn; column += 1) if (shown(sheet.columnData, column)) columns.push(column);
  const rows = [];
  for (let row = 0; row <= lastRow; row += 1) {
    if (!shown(sheet.rowData, row)) continue;
    const tds = columns.map(column => {
      const key = `${row}:${column}`;
      if (covered.has(key)) return "";
      const { cell, style, text } = cells.get(key) || { text: "" }, area = merged.get(key);
      const kind = isNumber(cell) ? " class=\"n\"" : cell?.t === BOOLEAN ? " class=\"b\"" : "", look = css(style);
      return `<td${kind}${area ? ` colspan="${span(sheet.columnData, column, Math.min(area.columns, lastColumn))}" rowspan="${span(sheet.rowData, row, Math.min(area.rows, lastRow))}"` : ""}${look ? ` style="${escapeHtml(look)}"` : ""}>${escapeHtml(text)}</td>`;
    });
    rows.push(`<tr style="height:${Number(sheet.rowData?.[row]?.h) || ROW_HEIGHT}px">${tds.join("")}</tr>`);
  }
  const width = columns.map(column => Number(sheet.columnData?.[column]?.w) || COLUMN_WIDTH).map((value, index) => Math.max(value, wide[columns[index]] || 0));
  return {
    html: `<table style="width:${width.reduce((sum, value) => sum + value, 0)}px"><colgroup>${width.map(value => `<col style="width:${value}px">`).join("")}</colgroup><tbody>${rows.join("")}</tbody></table>`,
    css: `table { border-collapse: collapse; table-layout: fixed; } tr { break-inside: avoid; }
      td { border: 1px solid #d1d5db; padding: 1px 3px; font-size: 11pt; vertical-align: bottom; overflow: hidden; white-space: pre; }
      td.n { text-align: end; } td.b { text-align: center; } * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      @media print { body { margin: 0; } } @page { margin: 12mm; }`
  };
}
