import test from "node:test";
import assert from "node:assert/strict";
import { entryExistsInListing } from "./text-editor-live-contract.mjs";

test("editor fixture absence requires a real successful directory listing", () => {
  assert.equal(entryExistsInListing({ files: [] }, "/owned/fixture"), false);
  assert.equal(entryExistsInListing({ files: [{ name: "fixture" }] }, "/owned/fixture"), true);
  assert.equal(entryExistsInListing({ files: [{ name: "fixture-other" }] }, "/owned/fixture"), false);
  for (const value of [null, { success: false }, { files: "unavailable" }]) assert.throws(() => entryExistsInListing(value, "/owned/fixture"), /UNREADABLE_DIRECTORY/u);
  assert.throws(() => entryExistsInListing({ files: [{ name: "fixture" }, { name: "fixture" }] }, "/owned/fixture"), /AMBIGUOUS_ENTRY/u);
});
