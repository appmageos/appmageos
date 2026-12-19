import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("Supernet enrollment never writes the joining key to logs", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/OSSupernet.js"), "utf8");

  assert.doesNotMatch(source, /enrolling with key=/);
  assert.doesNotMatch(source, /log\.(?:info|debug|warn|error)[^\n]*joiningKey/);
  assert.match(source, /OSSupernet: enrolling portal=/);
});
