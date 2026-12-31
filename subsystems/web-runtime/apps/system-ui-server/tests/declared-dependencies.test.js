// Every package the server imports is declared in package.json. SiteMatch's public suffix list (`psl`)
// was only reachable through dbus-next 0.10's request/tough-cookie chain; when that chain went, website-password
// matching silently fell back to the exact host. A transitive package is never something to import.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";

const root = path.resolve(import.meta.dirname, "..");
// Provided by the runtime or the app staging, not by this package's node_modules.
const PROVIDED = new Map([
  ["ws", "Bun's built-in ws implementation"],
  ["@appmage/app-sdk", "linked next to each app by the package staging"],
]);
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:\/[^"']*)?["']/gm;

async function* sources(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "vendor", "smoke-tests"].includes(entry.name)) yield* sources(full); }
    else if (/\.m?js$/.test(entry.name) && !entry.name.endsWith(".transpiled.mjs")) yield full;
  }
}

/** Packages imported by the code under `dir` that neither `pkg` declares nor `provided` names, each with its file. */
async function undeclared(dir, pkg, provided) {
  const declared = new Set([pkg.name, ...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
  const builtins = new Set(["bun", ...builtinModules]);
  const missing = [];
  for await (const file of sources(dir)) {
    // Comments quote words such as from "calculator"; only code counts.
    const code = (await fs.readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$|\s\/\/\s.*$/gm, "");
    for (const [, name] of code.matchAll(SPECIFIER)) {
      if (!builtins.has(name) && !declared.has(name) && !provided.has(name)) missing.push(`${name} (${path.relative(root, file)})`);
    }
  }
  return missing;
}
const absent = (value) => (error) => { if (error.code === "ENOENT") return value; throw error; };
const manifest = async (dir) => JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));

test("every bare import under src/server is a declared dependency", async () => {
  assert.deepEqual(await undeclared(path.join(root, "src/server"), await manifest(root), PROVIDED), []);
});

// An app that imports what it doesn't declare works only where another install happens to provide it.
const PAGE = new Map([["@appmage/studio", new Map(["spark", "three", "@pixiv/three-vrm"].map((name) => [name, "the render page's import map"]))]]);
test("every other app and package declares what its code imports", async () => {
  const missing = [];
  let checked = 0;
  for (const group of [path.dirname(root), path.resolve(root, "../../packages")]) for (const entry of await fs.readdir(group, { withFileTypes: true })) {
    const dir = path.join(group, entry.name);
    const pkg = entry.isDirectory() && dir !== root ? await manifest(dir).catch(absent(null)) : null;
    if (!pkg) continue;
    checked += 1;
    missing.push(...await undeclared(path.join(dir, "src"), pkg, PAGE.get(pkg.name) || new Map()).catch(absent([])));
  }
  assert.ok(checked > 25, `only ${checked} packages found`);
  assert.deepEqual(missing, []);
});
