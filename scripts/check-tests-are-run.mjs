#!/usr/bin/env node
// Every test file has a runner: scripts/test-all.sh runs it, by itself or through one of the commands it starts.
//
//   tests/, scripts/          run-loose-tests.mjs finds them; the folders it leaves out need a step of their own
//   an app's or server's      its package's "test" command reaches the file, and test-all.sh runs that command
//   everywhere else           test-all.sh names the file
//
// A test that nobody runs goes wrong without anybody noticing. One that really can't run there is in APART with its reason.
// Rust tests aren't looked at: cargo finds them, in the builder container.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWN_FOLDERS } from "./run-loose-tests.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_TEST = /(?:^|\/)test_[^/]*\.py$|\.test\.(?:py|sh)$|[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/u;
const APPS = "subsystems/web-runtime/apps/";

/** Files that test-all.sh doesn't run, each with its reason. */
export const APART = Object.freeze({
  "subsystems/mesh/edge/tests/browser-matrix/matrix-urls.test.mjs": "needs browsers and a relay; `just mesh-turn-matrix` runs it",
});

/** Whether a package's "test" command reaches FILE (a path inside the package). */
export function reaches(command, file) {
  const words = command.split(/\s+/u).map((word) => word.replace(/^\.\//u, "").replace(/\/$/u, ""));
  if (words.some((word) => word.endsWith("run-bun-suite.mjs")) && words.includes(".")) return true;
  return words.some((word) => {
    if (!word || word.startsWith("-")) return false;
    if (word.includes("*")) return new RegExp(`^${word.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*")}$`, "u").test(file);
    return file === word || file.startsWith(`${word}/`);
  });
}

/** What is wrong. FILES: the tracked files; READ: the text of one, or null; STEPS: the text of test-all.sh. */
export function problems(files, read, steps, apart = APART) {
  const found = [], whole = new Map();
  const ran = steps.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  const names = (text) => new RegExp(`(?:^|[\\s"'=./])${text.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")}(?=$|[\\s"';)])`, "mu").test(ran);
  for (const file of files.filter((name) => IS_TEST.test(name))) {
    if (apart[file]) continue;
    if (/^(?:tests|scripts)\//u.test(file)) {
      const own = OWN_FOLDERS.find((folder) => file.startsWith(`${folder}/`));
      if (own && !names(own)) found.push(`${file}: run-loose-tests.mjs leaves ${own}/ out, and test-all.sh has no step for it`);
      if (!own && !/\.(?:py|sh)$|\.test\.m?js$/u.test(file)) found.push(`${file}: run-loose-tests.mjs doesn't know this kind of name`);
      continue;
    }
    if (file.startsWith(APPS)) {
      const app = file.slice(APPS.length).split("/")[0], inside = file.slice(APPS.length + app.length + 1);
      const command = JSON.parse(read(`${APPS}${app}/package.json`) || "{}").scripts?.test || "";
      if (!reaches(command, inside)) found.push(`${file}: the "test" command of ${app}/package.json doesn't reach it`);
      // An app with an app.json is one of those that test-app-packages.mjs runs.
      else if (!files.includes(`${APPS}${app}/app.json`) && !names(`${APPS}${app}`)) whole.set(app, (whole.get(app) || 0) + 1);
      continue;
    }
    if (!names(file)) found.push(`${file}: test-all.sh doesn't name it`);
  }
  for (const [app, count] of whole) found.push(`${APPS}${app}: test-all.sh doesn't run its tests (${count} files)`);
  // The public tree has only a part of the files.
  if (files.some((file) => file.startsWith("scripts/public-export/"))) for (const file of Object.keys(apart)) if (!files.includes(file)) found.push(`${file}: listed in APART, but gone`);
  return found;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((file) => file && existsSync(path.join(ROOT, file)));
  const read = (file) => (existsSync(path.join(ROOT, file)) ? readFileSync(path.join(ROOT, file), "utf8") : null);
  const found = problems(files, read, read("scripts/test-all.sh"));
  for (const line of found) process.stderr.write(`${line}\n`);
  if (found.length) { process.stderr.write(`Some tests are run by nobody. Name them in scripts/test-all.sh or in their package's "test" command, or in APART (scripts/check-tests-are-run.mjs) with a reason.\n`); process.exitCode = 1; }
  else process.stdout.write(`Every test file has a runner (${files.filter((file) => IS_TEST.test(file)).length} files).\n`);
}
