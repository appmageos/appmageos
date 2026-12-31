import test from "node:test";
import assert from "node:assert/strict";
import { filledFormulas, pastedFormulas } from "../src/client/components/sheets/CopiedFormulas.js";

const sheetOf = cells => ({ getCellRaw: (row, column) => cells[`${row}:${column}`] });
const matrixOf = rows => ({ forValue: visit => rows.forEach((line, row) => line.forEach((cell, column) => visit(row, column, cell))) });
const written = ({ redos }) => Object.entries(redos[0]?.params.cellValue || {}).flatMap(([row, line]) => Object.entries(line).map(([column, cell]) => [Number(row), Number(column), cell.f]));
const at = (rows, cols) => ({ range: { rows, cols }, unitId: "u", subUnitId: "s" });

test("a pasted formula points at the cells beside its new place; pasting values or moving cells leaves it to the engine", () => {
  const from = at([0], [1]), to = at([3, 4], [1]), matrix = matrixOf([[{ f: "=A1*2+$D$1", v: 2 }], [{ f: "=A1*2+$D$1", v: 2 }]]);
  const change = pastedFormulas(from, to, matrix, { copyType: "COPY", pasteType: "default-paste" }, sheetOf({ "3:1": { v: 7, t: 2 } }));
  assert.deepEqual(written(change), [[3, 1, "=A4*2+$D$1"], [4, 1, "=A5*2+$D$1"]]);
  assert.deepEqual(change.undos[0].params.cellValue[3][1], { v: 7, t: 2, f: null, si: null, p: null }, "undo brings the old cell back");
  assert.deepEqual(written(pastedFormulas(from, to, matrix, { copyType: "COPY", pasteType: "special-paste-value" }, sheetOf({}))), []);
  assert.deepEqual(written(pastedFormulas(from, to, matrix, { copyType: "CUT" }, sheetOf({}))), []);
  assert.deepEqual(written(pastedFormulas(null, to, matrix, {}, sheetOf({}))), [], "cells from another program bring values");
});

test("a filled formula moves with its row or column, in every direction, over the rows that are shown", () => {
  const sheet = sheetOf({ "0:1": { f: "=A1*2" }, "3:7": { f: "=A4" }, "4:7": { f: "=A5*10" }, "9:1": { f: "=A10+$A$1" } });
  const fill = (source, target, type = "COPY") => written(filledFormulas({ source, target, unitId: "u", subUnitId: "s" }, type, sheet));
  assert.deepEqual(fill({ rows: [0], cols: [1] }, { rows: [1, 2], cols: [1] }), [[1, 1, "=A2*2"], [2, 1, "=A3*2"]]);
  assert.deepEqual(fill({ rows: [0], cols: [1] }, { rows: [1, 5], cols: [1] }), [[1, 1, "=A2*2"], [5, 1, "=A6*2"]]);
  assert.deepEqual(fill({ rows: [3, 4], cols: [7] }, { rows: [0, 1, 2], cols: [7] }), [[0, 7, "=A1*10"], [1, 7, "=A2"], [2, 7, "=A3*10"]]);
  assert.deepEqual(fill({ rows: [9], cols: [0, 1] }, { rows: [9], cols: [2, 3, 4, 5] }), [[9, 3, "=C10+$A$1"], [9, 5, "=E10+$A$1"]]);
  assert.deepEqual(fill({ rows: [0], cols: [1] }, { rows: [1], cols: [1] }, "ONLY_FORMAT"), []);
});
