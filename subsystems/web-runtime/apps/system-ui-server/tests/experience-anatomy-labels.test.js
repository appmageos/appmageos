// The anatomy's organ labels are named by organ (data-organ), so a shot list, a test or an agent can click "the
// heart's label" with a selector: the labels are added as each model loads, so their order is not stable
// (SHOWCASE-create, 2026-12-09: the scene had no way to click the heart but by its text).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const FILE = new URL("../../../experience-host/assets/default-project/src/entrypoints/human-anatomy.js", import.meta.url);

test("each organ label carries its organ id in data-organ", async () => {
  const src = await readFile(FILE, "utf8");
  const made = src.match(/const lab = document\.createElement\("div"\);[^\n]*/);
  assert.ok(made, "the label is still made in one statement line");
  assert.match(made[0], /lab\.dataset\.organ = id\b/);
  assert.match(src, /heart:\s*\{ name: "Heart"/, "the heart's organ id is heart");
});
