import { movedGrid, movedIndex, movedRanges } from "../src/client/components/sheets/SheetMoves.js";
import { moveInWorkbook } from "../src/client/components/sheets/WorkbookMoves.js";

/** What the engine and Office do together for a move, without the engine: the grid's cells, sizes and merged areas move, formulas follow. */
export function moveLines({ book, grid }, move) {
  const order = book ? book.sheets : grid.sheetOrder.map(id => grid.sheets[id]), find = name => order.findIndex(sheet => sheet.name.toLowerCase() === String(name ?? "").toLowerCase());
  const idOf = name => {
    if (!String(name ?? "").includes(":")) return order[find(name)]?.id;
    const [from, to] = name.split(":").map(find).sort((a, b) => a - b);
    return from < 0 ? [] : order.slice(from, to + 1).map(({ id }) => id);
  };
  const { changed, added } = movedGrid(grid.sheets, move, idOf), before = structuredClone(grid), state = book && moveInWorkbook(book, move, idOf);
  const sheet = grid.sheets[move.sheet], along = data => Object.fromEntries(Object.entries(data || {}).map(([index, item]) => [movedIndex(move, Number(index)), item]).filter(([index]) => index !== null));
  if (move.axis === "row") { sheet.cellData = along(sheet.cellData); sheet.rowData = along(sheet.rowData); }
  else { for (const [row, line] of Object.entries(sheet.cellData)) sheet.cellData[row] = along(line); sheet.columnData = along(sheet.columnData); }
  sheet.mergeData = (sheet.mergeData || []).flatMap(range => movedRanges(move, range)).filter(range => range.startRow < range.endRow || range.startColumn < range.endColumn);
  for (const { sheet: id, next, formula } of changed) grid.sheets[id].cellData[next.row][next.column].f = formula;
  for (const { row, column, formula } of added) (sheet.cellData[row] ||= {})[column] = { ...sheet.cellData[row]?.[column], f: formula };
  return { undo() { if (book) book.restore(state); Object.assign(grid, before); } };
}

export const moveOf = (sheet, axis, kind, at, count = 1, to = undefined) => ({ sheet, axis, kind, at, count, to });
