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

test("every bare import under src/server is a declared dependency", async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
  const builtins = new Set(builtinModules);
  const missing = [];
  for await (const file of sources(path.join(root, "src/server"))) {
    // Comments quote words such as from "calculator"; only code counts.
    const code = (await fs.readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$|\s\/\/\s.*$/gm, "");
    for (const [, name] of code.matchAll(SPECIFIER)) {
      if (!builtins.has(name) && !declared.has(name) && !PROVIDED.has(name)) missing.push(`${name} (${path.relative(root, file)})`);
    }
  }
  assert.deepEqual(missing, []);
});
