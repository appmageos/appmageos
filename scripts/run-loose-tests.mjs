#!/usr/bin/env node
// Runs every test of the repository's own scripts and system programs (tests/, scripts/) that no other step of
// test-all.sh runs. They are found, not listed: a new test file runs from the day it is added, and one that can't run
// here is in APART with its reason. An entry of APART whose file is gone fails too.
//
//   node scripts/run-loose-tests.mjs [--list] [part of a path ...]
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTestHome } from "./lib/test-home.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT_MS = 5 * 60_000;
const IS_TEST = /(?:^|\/)test_[^/]*\.py$|\.test\.(?:mjs|js|py|sh)$/u;
const SOURCE = "the WebKit build runs it on its source tree (mkosi.custom-packages/webkitgtk-6.0/recipe.sh)";

/** Files that are not run here, each with its reason. */
export const APART = Object.freeze({
  "scripts/test/release-keys.test.sh": "builds a container image; `just test-release-signing` runs it",
  "scripts/test/webkit-turn-close.test.py": SOURCE,
  "scripts/test/webkit-turn-pairs.test.py": SOURCE,
  "scripts/test/webkit-turn-policy.test.py": SOURCE,
  "scripts/test/webkit-turn-transport.test.py": SOURCE,
});
/** A program a test calls that not every computer has. Without it the test is named as skipped. */
export const NEEDS = Object.freeze({
  "scripts/lib/publish-storage.test.sh": "rclone",
  "scripts/test/handoff-notifications.test.mjs": "just",
  "scripts/test/justfile-args-safety.test.mjs": "just",
  "scripts/test/webkit-build.test.sh": "just",
  "scripts/test/mesh-bench-force-relay.test.py": "column",
  "scripts/test/vm-tpm.test.sh": "qemu-img",
});

/** Folders with a step of their own in test-all.sh, or without tests of this kind. */
export const OWN_FOLDERS = Object.freeze(["tests/root1", "tests/storage", "tests/fixtures", "tests/ui"]);

/** Of all tracked files, the tests nobody else runs. `named`: the text of the steps that name theirs. */
export function looseTests(files, named) {
  return files.filter((file) => /^(?:tests|scripts)\//u.test(file) && IS_TEST.test(file)
    && !OWN_FOLDERS.some((folder) => file.startsWith(`${folder}/`))
    && !named.includes(file) && !named.includes(file.replace(/\.py$/u, "").replaceAll("/", ".")));
}

export function commandFor(file, source) {
  if (file.endsWith(".sh")) return ["bash", file];
  if (/\.m?js$/u.test(file)) return /^(?:import\b|\}).*from ["']bun:/mu.test(source) ? ["bun", "test", `./${file}`] : ["node", "--test", file];
  return file.startsWith("tests/") ? ["python3", "-m", "unittest", file.replace(/\.py$/u, "").replaceAll("/", ".")] : ["python3", file];
}

const has = (program) => spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;

function run([program, ...args]) {
  return withTestHome((env) => new Promise((resolve) => {
    let out = "";
    const child = spawn(program, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], timeout: LIMIT_MS });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { out = (out + part).slice(-20_000); });
    child.on("error", (error) => resolve({ code: 1, out: String(error) }));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  }));
}

async function main(args) {
  const list = args.includes("--list"), only = args.filter((arg) => !arg.startsWith("--"));
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((file) => file && existsSync(path.join(ROOT, file)));
  // The public tree has only a part of the files, so an entry is out of date only where its folder's others are.
  const gone = existsSync(path.join(ROOT, "scripts/public-export")) ? [...Object.keys(APART), ...Object.keys(NEEDS)].filter((file) => !files.includes(file)) : [];
  const tests = looseTests(files, readFileSync(path.join(ROOT, "scripts/test-all.sh"), "utf8")).filter((file) => !only.length || only.some((part) => file.includes(part)));
  const failed = gone.map((file) => `${file}: named in run-loose-tests.mjs, but gone`), skipped = [];
  let passed = 0;
  for (const file of tests) {
    const why = APART[file] || (NEEDS[file] && !has(NEEDS[file]) ? `needs ${NEEDS[file]}` : null);
    if (why) { skipped.push(`${file}: ${why}`); continue; }
    const command = commandFor(file, readFileSync(path.join(ROOT, file), "utf8"));
    if (list) { process.stdout.write(`${command.join(" ")}\n`); continue; }
    const { code, out } = await run(command);
    if (code === 0) { passed += 1; continue; }
    failed.push(file);
    process.stdout.write(`\n--- ${file} failed (${code})\n${out.slice(-6000)}\n`);
  }
  process.stdout.write(`Loose tests: ${passed} files passed, ${failed.length} failed, ${skipped.length} not run here.\n`);
  for (const line of skipped) process.stdout.write(`  not run: ${line}\n`);
  for (const line of failed) process.stdout.write(`  FAILED: ${line}\n`);
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
