// In Arabic the launcher's grid and categories run from right to left, so the Left arrow goes to the
// next item. Only the Recommended files did that; everywhere else Right moved the selection left.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";

const source = fs.readFileSync(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");

test("the arrow that points to the next item follows the reading direction", () => {
  assert.equal(OsAppLauncher.sideStep("ArrowRight", "ltr"), 1);
  assert.equal(OsAppLauncher.sideStep("ArrowLeft", "ltr"), -1);
  assert.equal(OsAppLauncher.sideStep("ArrowRight", "rtl"), -1);
  assert.equal(OsAppLauncher.sideStep("ArrowLeft", "rtl"), 1);
  for (const dir of ["ltr", "rtl"]) assert.ok(Object.is(OsAppLauncher.sideStep("ArrowDown", dir), 0));
});

test("every part of the launcher asks for the direction", () => {
  assert.doesNotMatch(source, /\.key === "Arrow(?:Left|Right)"/u);
  assert.equal(source.match(/OsAppLauncher\.sideStep\(e(?:vent)?\.key\)/gu).length, 7);
});
