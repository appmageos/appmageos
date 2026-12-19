// `just agent-catalogue --check --staged` reads the generated files from the git index, so a commit that takes the
// catalogue and leaves out application-backends.generated.js is caught (2026-12-11: it happened twice, and the
// working-tree check said "current" both times). A write lists every generated file it changed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { currentGenerated, noteGenerated, changedGenerated } from "../../../../../scripts/lib/generated-files.mjs";

test("the staged check reads the index, the plain check the working tree", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gen-staged-"));
  try {
    const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    const rel = "src/server/application-backends.generated.js";
    await mkdir(path.join(root, "src/server"), { recursive: true });
    await writeFile(path.join(root, rel), "old\n");
    git("add", rel);
    await writeFile(path.join(root, rel), "new\n");
    assert.equal(await currentGenerated(root, rel), "new\n", "working tree");
    assert.equal(await currentGenerated(root, rel, { staged: true }), "old\n", "staged: the regenerated file was not added");
    assert.equal(await currentGenerated(root, "missing.js", { staged: true }), "");
    await noteGenerated(root, rel, "new\n");
    await noteGenerated(root, path.join(root, rel), "newer\n");
    assert.deepEqual(changedGenerated, [rel], "only a file whose text changes is listed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

// 2026-12-11: the catalogue checked "current" against output generated from the working tree, which held an
// uncommitted Browser parameter; --check --staged now generates from a checkout of the index
test("the staged check runs the generator on the staged sources, not the working tree's", async () => {
  const { checkInIndexTree } = await import("../../../../../scripts/lib/generated-files.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "gen-index-"));
  try {
    const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    // a generator: gen.txt must be src.txt upper-cased; it reads the tree it runs in, and git sees the real index
    await writeFile(path.join(root, "check.mjs"), `import { readFileSync } from "node:fs"; import { execFileSync } from "node:child_process";
const src = readFileSync("src.txt", "utf8"), gen = readFileSync("gen.txt", "utf8");
const listed = execFileSync("git", ["ls-files"]).toString().split("\\n").filter(Boolean).sort().join(",");
if (listed !== "check.mjs,gen.txt,src.txt") process.exit(3);
process.exit(gen === src.toUpperCase() ? 0 : 1);\n`);
    await writeFile(path.join(root, "src.txt"), "a\n");
    await writeFile(path.join(root, "gen.txt"), "A\n");
    git("add", "check.mjs", "src.txt", "gen.txt");
    assert.equal(await checkInIndexTree(root, "check.mjs", [], { stdio: "ignore" }), 0, "staged sources and output agree");
    // the working tree changes a source and regenerates, but stages neither: the staged check still passes
    await writeFile(path.join(root, "src.txt"), "b\n");
    await writeFile(path.join(root, "gen.txt"), "B\n");
    assert.equal(await checkInIndexTree(root, "check.mjs", [], { stdio: "ignore" }), 0);
    // only the regenerated output is staged, not its source: the staged check fails (the old check passed here)
    git("add", "gen.txt");
    assert.equal(await checkInIndexTree(root, "check.mjs", [], { stdio: "ignore" }), 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the generator's --check --staged goes through the index checkout", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../../../../../scripts/generate-agent-catalogue.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(check && staged && !process\.env\.APPMAGE_INDEX_TREE\) \{\n\s*const \{ checkInIndexTree \}/u);
});
