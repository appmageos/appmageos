#!/usr/bin/env node
// A crate with a library and a program declares each module in the library only; the program uses it from there.
// With `mod x;` in both, the module is compiled twice, each copy with statics of its own: a flag set in one copy is
// never seen in the other, and nothing warns about it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Names declared as `mod x;` (a file of its own) in Rust source. */
export function declaredModules(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return new Set([...code.matchAll(/\bmod\s+([A-Za-z_]\w*)\s*;/g)].map((match) => match[1]));
}

/** @param {(path: string) => string|null} read @returns {{program: string, module: string}[]} */
export function compiledTwice(files, read) {
  const found = [];
  for (const program of files) {
    // Programs under src/bin/ have a folder of their own, so the same name is another file there.
    const crate = program.match(/^(.*\/)?src\/main\.rs$/) && dirname(program);
    const library = crate && read(`${crate}/lib.rs`);
    if (!library) continue;
    const shared = declaredModules(library);
    for (const module of declaredModules(read(program) ?? "")) {
      if (shared.has(module)) found.push({ program, module });
    }
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const files = execFileSync("git", ["ls-files", "-z", "*.rs"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  const found = compiledTwice(files, (file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : null));
  for (const { program, module } of found) process.stderr.write(`${program}: "mod ${module};" is in lib.rs too; use the library's (use <crate>::${module};)\n`);
  if (found.length) process.exit(1);
  process.stdout.write("Rust modules: each is compiled once.\n");
}
