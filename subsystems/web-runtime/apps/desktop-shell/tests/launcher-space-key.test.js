import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// KeyboardEvent.key for the space bar is " ", never "Space" (that is e.code). The launcher's
// category bar meant Space to step into the grid like ArrowDown, and the check never matched
// (2026-12-06; the same bug kept Files' Space from ever opening Quick Look).
const source = fs.readFileSync(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");

test("the launcher never compares KeyboardEvent.key with \"Space\"", () => {
  assert.doesNotMatch(source, /\.key\s*===?\s*["']Space["']/u);
});

test("Space in the category bar steps into the grid, like ArrowDown", () => {
  const zone = source.slice(source.indexOf("// ZONE 2: Category Pills Bar"));
  assert.match(zone.slice(0, 1500), /e\.key === "ArrowDown" \|\| e\.key === " "/u);
});
