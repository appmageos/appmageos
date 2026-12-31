#!/usr/bin/env node
// Writing to a program that has ended raises an "error" event on its input; without a listener that is an uncaught error,
// and the caller never hears of it. Fails the build, `just sync` and the full tests on server code that takes
// the input of a started program in any other way than childInput(child), which listens:
//   child.stdin..., child?.stdin, child["stdin"], child.stdio[0], const { stdin } = child
// The own input of a program (process.stdin) and an option of that name (options.stdin) are something else.
// Rule: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "Writing to a started program".
// A line that is right anyway says why: `// stdin-ok: <reason>`.
// Run: node scripts/check-child-input.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = "subsystems/web-runtime";
export const HELPER = `${runtime}/apps/user-session-server/src/runtime-kit/ChildInput.js`;
const USES = [
  /(?<!(?<!\.\s*|[\w$])(?:process|options))(?:\?\.|\.)\s*stdin\b/gu,
  /\.\s*stdio\s*(?:\?\.)?\[\s*0\s*\]/gu,
  /(?<!(?<!\.\s*|[\w$])(?:process|options))(?:\?\.)?\[\s*["'`]stdin["'`]\s*\]/gu,
  /\{[^{}=;]*\bstdin\b[^{}=;]*\}\s*=(?!=)(?!\s*process\b)/gu,
];

/** The findings of one file: [line]. */
export function check(source, { file = "" } = {}) {
  if (file === HELPER) return [];
  const lines = source.split("\n");
  const found = new Set();
  for (const use of USES) for (const m of source.matchAll(use)) {
    const line = source.slice(0, m.index + m[0].length).split("\n").length;
    const own = lines[line - 1];
    if (!/^\s*(?:\/\/|\*|\/\*)/u.test(own) && !/\/\/.*\bstdin\b/u.test(own.slice(0, own.lastIndexOf("stdin") + 5)) && !/\/\/ stdin-ok: \S/u.test(own)) found.add(line);
  }
  return [...found].sort((a, b) => a - b);
}

/** All code of the apps and packages that runs outside a page. */
export async function serverFiles() {
  const files = [];
  for (const group of ["apps", "packages"]) {
    const entries = await readdir(path.join(root, runtime, group), { recursive: true, withFileTypes: true });
    for (const e of entries) {
      const file = path.relative(root, path.join(e.parentPath, e.name));
      if (e.isFile() && /\.m?js$/u.test(e.name) && !e.name.includes(".transpiled.") && /\/src\//u.test(file) && !/node_modules\/|\/client\/|\/vendors?\//u.test(file)) files.push(file);
    }
  }
  return files.sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = await serverFiles();
  let count = 0;
  for (const file of files) for (const line of check(await readFile(path.join(root, file), "utf8"), { file })) {
    count += 1;
    process.stderr.write(`${file}:${line}: the input of a started program: use childInput(child) from the runtime kit\n`);
  }
  if (files.length < 100) { process.stderr.write("check-child-input: the server code was not found\n"); process.exit(1); }
  if (count) { process.stderr.write(`check-child-input: ${count} to fix\n`); process.exit(1); }
  process.stdout.write(`check-child-input: ${files.length} files, every program's input has a listener\n`);
}
