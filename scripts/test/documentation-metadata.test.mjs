import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const checker = fileURLToPath(new URL("../check-docs.mjs", import.meta.url));
const metadata = 'title: "Fixture: docs"\ndescription: Fixture documentation\nguide: user\nversion: 0.2.0\nlast_updated: 2026-10-21\nmaturity: preview';

async function run(t, header, { body = "# Fixture", sibling = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "appmage-doc-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "project/docs"), { recursive: true });
  await writeFile(path.join(root, "project/docs/fixture.md"), `---\n${header}\n---\n\n${body}\n`);
  if (sibling) {
    await mkdir(path.join(root, "project/docs-private"));
    await writeFile(path.join(root, "project/docs-private/hidden.md"), "not published");
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const { stdout } = await exec(process.execPath, [checker], { cwd: root, env });
    return { ok: true, output: stdout };
  } catch (error) {
    return { ok: false, output: error.stderr, code: error.code };
  }
}

test("real YAML accepts quoted colon titles and folded descriptions", async t => {
  const result = await run(t, metadata.replace("description: Fixture documentation", "description: >-\n  Fixture\n  documentation"));
  assert.equal(result.ok, true, result.output);
});

test("malformed YAML and duplicate metadata fail instead of silently publishing", async t => {
  for (const header of [metadata.replace('"Fixture: docs"', "Fixture: docs"), `${metadata}\nmaturity: implemented`]) {
    const result = await run(t, header);
    assert.equal(result.ok, false);
    assert.match(result.output, /missing or invalid YAML frontmatter/u);
  }
});

test("unsupported maturity and missing required fields remain release failures", async t => {
  for (const header of [metadata.replace("maturity: preview", "maturity: production"), metadata.replace("guide: user\n", "")]) {
    const result = await run(t, header);
    assert.equal(result.ok, false);
    assert.match(result.output, /invalid maturity|missing 'guide'/u);
  }
});

test("similarly named sibling directories are outside the publication root", async t => {
  const result = await run(t, metadata, { body: "[private](../docs-private/hidden.md)", sibling: true });
  assert.equal(result.ok, false);
  assert.match(result.output, /link escapes docs root/u);
});

test("a link to a file of one computer is refused, also when the file is there", async (t) => {
  const result = await run(t, metadata, { body: `[Checker](file://${checker})` });
  assert.equal(result.ok, false);
  assert.match(result.output, /a link to a file of one computer/u);
});
