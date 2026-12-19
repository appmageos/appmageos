// b2 on default (2026-12-11): "Add three action items for the launch under my line" asked for an approval card,
// because adding paragraphs to the open, unsaved Writer document was classed as outward (sends data out); the
// spoken turn then never answered. It changes only the document on screen, like any local edit.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("appending to the open Writer document is a local write, not outward", async () => {
  const src = await readFile(new URL("../src/client/components/OsOfficeApp.js", import.meta.url), "utf8");
  const m = src.match(/id: "office\.writer\.append-plain-text", risk: "([a-z-]+)"/u);
  assert.ok(m, "the command is declared");
  assert.equal(m[1], "local-write");
});
