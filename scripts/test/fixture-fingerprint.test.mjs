import test from "node:test";
import assert from "node:assert/strict";
import { fixtureFingerprint as hash } from "./fixture-fingerprint.mjs";
test("fixture fingerprints ignore only object key ordering", () => {
  assert.equal(hash({ a: 1, b: { x: 2, y: 3 } }), hash({ b: { y: 3, x: 2 }, a: 1 }));
  const rows = [{ id: "same", workspace: "0,0" }, { id: "same", workspace: "1,0" }];
  assert.notEqual(hash(rows), hash([...rows].reverse()));
  assert.notEqual(hash(rows), hash(rows.slice(1)));
  assert.notEqual(hash(rows), hash([...rows, rows[0]]));
  assert.notEqual(hash({ value: false }), hash({ value: 0 }));
});
