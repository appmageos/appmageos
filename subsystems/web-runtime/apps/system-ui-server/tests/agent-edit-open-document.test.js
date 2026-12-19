import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

// EDITOR-live: when the Assistant writes or edits a file, the person's open editors are told at once
// ("document-file-written", picked up by the shared LiveDocumentWatch), and "updated" is only reported when the
// file really holds the new text.

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-edit-open-"));
const scope = homeDir => ({ homeDir, extraRoots: new Set(), threadId: "t" });
const log = { info() {}, warn() {}, error() {}, debug() {} };
function registry() {
  const emitted = [];
  return { emitted, tools: new AgentToolRegistry({ io: { emit: (name, payload) => emitted.push([name, payload]) } }, log) };
}

test("edit_file tells open editors which file the Assistant changed, and confirms the new text is on disk", async () => {
  const dir = home();
  const file = path.join(dir, "notes.md");
  fs.writeFileSync(file, "# Plan\n\n- milk\n");
  const { emitted, tools } = registry();
  const result = await tools.execute("edit_file", { path: "notes.md", find: "- milk", replace: "- milk\n- bread" }, scope(dir));
  assert.equal(result.replaced, true);
  assert.equal(result.verified, true);
  assert.deepEqual(emitted, [["document-file-written", { path: file, by: "assistant" }]]);
  assert.equal(fs.readFileSync(file, "utf8"), "# Plan\n\n- milk\n- bread\n");
});

test("write_file tells open editors too", async () => {
  const dir = home();
  const { emitted, tools } = registry();
  const result = await tools.execute("write_file", { path: "todo.txt", content: "call the bank\n" }, scope(dir));
  assert.equal(result.path, path.join(dir, "todo.txt"));
  assert.deepEqual(emitted, [["document-file-written", { path: path.join(dir, "todo.txt"), by: "assistant" }]]);
});

test("edit_file replacement text is literal: $& and $1 are written as typed", async () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, "price.txt"), "price: TBD\n");
  const { tools } = registry();
  await tools.execute("edit_file", { path: "price.txt", find: "TBD", replace: "$& -> $15" }, scope(dir));
  assert.equal(fs.readFileSync(path.join(dir, "price.txt"), "utf8"), "price: $& -> $15\n");
});

test("a failed edit announces nothing", async () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, "a.txt"), "x\n");
  const { emitted, tools } = registry();
  const result = await tools.execute("edit_file", { path: "a.txt", find: "nope", replace: "y" }, scope(dir));
  assert.ok(result.error);
  assert.deepEqual(emitted, []);
});
