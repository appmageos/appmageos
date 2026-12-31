#!/usr/bin/env node
// Every way to start a test gives it a home folder of its own (scripts/lib/test-home.mjs), so no test writes into the
// folders of the person who runs it. Two rules:
//   - bun reads bunfig.toml only from the folder it is started in: each folder with tests has one, and the preload of
//     the test home is its first;
//   - a line of the Justfile, a package.json, a shell script or a workflow that starts Node's, Python's or the shell's
//     tests uses that preload, scripts/with-test-home.mjs, or tests/test-env.js, which loads it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PRELOAD = "scripts/lib/test-home-preload.mjs";
const IS_JS_TEST = /\.(?:test|spec)\.(?:js|mjs|ts)$/u;
const OWN_HOME = /with-test-home\.mjs|\bown_home\b|test-home-preload\.mjs|\btest-env\.js/u;
const STARTS_A_TEST = /\bnode\b[^&|;]*\s--test(?:\s|$)|\bpython3?\b[^&|;]*(?:\s-m\s+unittest\b|\S+\.test\.py\b|\/test_\w+\.py\b)|\bbash\s+\S+\.test\.sh\b/u;
/** Lines that need no home of their own, each with its reason. The part is looked for in the line. */
export const APART = Object.freeze({
  "docker run": "a container has a home of its own",
});

/** The folder whose bunfig.toml bun reads for a test: its app or package, else the root of the repository. */
export function startFolder(file) {
  return file.match(/^subsystems\/web-runtime\/(?:apps|packages)\/[^/]+(?=\/)/u)?.[0] ?? "";
}

/** What is wrong with a bunfig.toml (its text, or null) of `folder`; null when it is right. */
export function bunfigProblem(folder, text) {
  const wanted = path.relative(folder || ".", PRELOAD).replace(/^(?!\.)/u, "./");
  const first = text?.match(/^\s*preload\s*=\s*\[\s*"([^"]+)"/mu)?.[1];
  return first === wanted ? null : `${path.join(folder, "bunfig.toml")}: the first preload of [test] must be "${wanted}"`;
}

/** The lines of a file that start a test in the person's own home. */
export function bareTestCommands(text) {
  return text.replace(/\\\n\s*/gu, " ").split("\n").filter((line) => !/^\s*(?:#|\/\/)/u.test(line)
    && STARTS_A_TEST.test(line) && !OWN_HOME.test(line) && !Object.keys(APART).some((part) => line.includes(part)));
}

export function check(root) {
  const list = (...patterns) => execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard", "--", ...patterns], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((file) => file && existsSync(path.join(root, file)));
  const read = (file) => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : null);
  const folders = new Set(["", ...list("*.js", "*.mjs", "*.ts").filter((file) => IS_JS_TEST.test(file)).map(startFolder)]);
  const problems = [...folders].sort().map((folder) => bunfigProblem(folder, read(path.join(folder, "bunfig.toml")))).filter(Boolean);
  const commands = list("Justfile", "*.just", "package.json", "**/package.json", "*.sh", ".github/workflows");
  for (const file of commands) for (const line of bareTestCommands(read(file))) problems.push(`${file}: starts a test in the person's own home: ${line.trim().slice(0, 160)}`);
  return { problems, folders: folders.size, files: commands.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, folders, files } = check(path.resolve(import.meta.dirname, ".."));
  if (problems.length) {
    process.stderr.write(`Test home check failed:\n${problems.map((line) => `- ${line}`).join("\n")}\nSee "Tests have a home of their own" in project/docs/developer/testing/testing-and-validation.md.\n`);
    process.exitCode = 1;
  } else process.stdout.write(`Test home check passed: ${folders} folders with tests, ${files} files with commands.\n`);
}
