// read_file on a document returns its text: a DOCX used to come back as zip bytes decoded as
// UTF-8, so the Assistant reached for `python3 -c` to unzip it, which asks the user
// (2026-12-04, "add a summary line to my budget"). Other binary files say what they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const log = { info() {}, warn() {}, error() {}, debug() {} };

async function readIn(home, name) {
  const registry = new AgentToolRegistry({}, log);
  return registry._readFile({ path: path.join(home, name) }, { homeDir: home });
}

test("a Word document reads as its text", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-read-doc-"));
  await fs.copyFile(path.join(here, "fixtures/budget.docx"), path.join(home, "Budget.docx"));
  const result = await readIn(home, "Budget.docx");
  assert.ok(!result.error, result.error);
  assert.match(result.content, /Household Budget: December/u);
  assert.match(result.content, /Groceries/u);
  assert.equal(result.format, "docx");
  assert.doesNotMatch(result.content, /PK\u0003\u0004|word\/document\.xml/u, "not the zip bytes");
});

test("other binary files say what they are instead of returning garbage; big text is capped", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-read-doc-"));
  await fs.writeFile(path.join(home, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 1, 2, 3]));
  const binary = await readIn(home, "photo.jpg");
  assert.equal(binary.binary, true);
  assert.equal(binary.content, undefined);
  assert.match(binary.note, /binary/u);
  await fs.writeFile(path.join(home, "big.log"), "x".repeat(600 * 1024));
  const big = await readIn(home, "big.log");
  assert.equal(big.truncated, true);
  assert.ok(big.content.length <= 256 * 1024);
});
