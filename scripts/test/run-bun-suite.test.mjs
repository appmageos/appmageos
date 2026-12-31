// The bun suite guard (scripts/run-bun-suite.mjs) fails a run that ended without bun's summary or ran fewer files
// than it collected: one test file's process.exit() once hid 45 failures behind a clean-looking run (2026-12-16).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_ONLY, collectTestFiles, incompleteReason, parseSummary } from "../run-bun-suite.mjs";

const SCRIPT = fileURLToPath(new URL("../run-bun-suite.mjs", import.meta.url));

test("the summary line is read in both singular and plural forms", () => {
  assert.deepEqual(parseSummary(" 3 pass\nRan 4131 tests across 578 files. [399.13s]\n"), { tests: 4131, files: 578 });
  assert.deepEqual(parseSummary("Ran 1 test across 1 file. [5ms]"), { tests: 1, files: 1 });
  assert.equal(parseSummary(" 12 pass\n 0 fail\n"), null);
});

test("a run with no summary, or fewer files than collected, is incomplete; a full one is not", () => {
  assert.match(incompleteReason(" 900 pass\n", 578), /no "Ran N tests across M files" line/);
  assert.match(incompleteReason("Ran 900 tests across 212 files.", 578), /ran 212 of the 578/);
  assert.equal(incompleteReason("Ran 4131 tests across 578 files.", 578), null);
});

test("collection follows bun's patterns and skips node_modules and dot directories", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bun-suite-"));
  try {
    for (const p of ["tests/a.test.js", "tests/b_test.ts", "src/c.spec.mjs", "tests/helper.js",
      "node_modules/x/d.test.js", ".cache/e.test.js"]) {
      await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
      await writeFile(path.join(dir, p), "");
    }
    const files = (await collectTestFiles(dir)).map(f => path.relative(dir, f));
    assert.deepEqual(files, ["src/c.spec.mjs", "tests/a.test.js", "tests/b_test.ts"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const hasBun = spawnSync("bun", ["--version"]).status === 0;

test("end to end: a file that exits 0 mid-run fails the guard although bun exits 0", { skip: !hasBun && "bun not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bun-suite-"));
  try {
    await writeFile(path.join(dir, "a.test.js"), "import { test } from 'bun:test';\ntest('a', () => { process.exit(0); });\n");
    await writeFile(path.join(dir, "b.test.js"), "import { test } from 'bun:test';\ntest('b', () => {});\n");
    const cut = spawnSync("node", [SCRIPT, dir], { encoding: "utf8" });
    assert.equal(cut.status, 1, cut.stderr);
    assert.match(cut.stderr, /INCOMPLETE RUN/);
    await writeFile(path.join(dir, "a.test.js"), "import { test } from 'bun:test';\ntest('a', () => {});\n");
    const full = spawnSync("node", [SCRIPT, dir], { encoding: "utf8" });
    assert.equal(full.status, 0, full.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run that never ends is stopped at its limit and fails", { skip: !hasBun && "bun not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bun-suite-"));
  try {
    await writeFile(path.join(dir, "a.test.js"), "import { test } from 'node:test';\ntest('a', () => { while (true); });\n");
    const run = spawnSync("node", [SCRIPT, dir, "--limit-minutes=0.05"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /STOPPED: the run did not end within 0\.05 minutes/u);
    // `npm test` of the largest suite is this runner: under node --test some of its files never end.
    const suite = JSON.parse(await readFile(path.resolve(path.dirname(SCRIPT), "../subsystems/web-runtime/apps/system-ui-server/package.json"), "utf8"));
    assert.equal(suite.scripts.test, "node ../../../../scripts/run-bun-suite.mjs .");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every test file named as passing with bun only is there and has a reason", () => {
  const root = path.resolve(path.dirname(SCRIPT), "..");
  for (const [file, reason] of Object.entries(BUN_ONLY)) {
    // The public tree has only a part of the files: an entry is out of date only where its folder is there.
    if (existsSync(path.join(root, path.dirname(file)))) assert.ok(existsSync(path.join(root, file)), `${file} is gone: take it out of BUN_ONLY`);
    assert.ok(reason.length > 20, file);
  }
});

test("what one test file leaves behind does not reach the next one", { skip: !hasBun && "bun not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bun-suite-"));
  try {
    await writeFile(path.join(dir, "shared.js"), "export const seen = [];\n");
    await writeFile(path.join(dir, "a.test.js"), "import { test } from 'node:test';\nimport { seen } from './shared.js';\ntest('a', () => { globalThis.window = {}; seen.push(1); });\n");
    await writeFile(path.join(dir, "b.test.js"), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { seen } from './shared.js';\ntest('b', () => { assert.equal(typeof window, 'undefined'); assert.equal(seen.length, 0); });\n");
    const run = spawnSync("node", [SCRIPT, dir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Bun has no setting for this in bunfig.toml (tried with 1.4.5), so every command that starts it says so.
test("every bun test command of the repository isolates its files", async () => {
  const root = path.resolve(path.dirname(SCRIPT), "..");
  const listed = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "--", "Justfile", "package.json", "**/package.json", "scripts/*.sh", "scripts/**/*.sh", ".github/workflows"], { cwd: root, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const commands = [];
  for (const file of new Set(listed.stdout.split("\n").filter(Boolean))) {
    const text = await readFile(path.join(root, file), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (/^\s*#/u.test(line)) continue;
      for (const [, rest] of line.matchAll(/\bbun test\b([^&|;"]*)/gu)) commands.push({ file, rest });
    }
  }
  assert.ok(commands.length > 20, `only ${commands.length} commands found`);
  assert.deepEqual(commands.filter(({ rest }) => !/\s--isolate\b/u.test(rest)), []);
});
