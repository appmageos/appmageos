// getService("Name") must name a service there is. The Assistant once waited for the lock signal of one that
// nobody had written: getService answers null then, and nothing failed.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP = new Set(["node_modules", "tests", "dist", "target", "vendor", "vendors"]);

async function* sources(folder) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!SKIP.has(entry.name)) yield* sources(path.join(folder, entry.name)); }
    else if (/\.m?js$/u.test(entry.name) && !entry.name.includes("transpiled")) yield path.join(folder, entry.name);
  }
}

test("every service that is asked for by name exists", async () => {
  const there = new Set(), asked = new Map();
  for (const folder of ["apps"]) for await (const file of sources(path.join(RUNTIME, folder))) {
    const source = await readFile(file, "utf8");
    there.add(path.basename(file).replace(/\.m?js$/u, ""));
    for (const [, name] of source.matchAll(/\bclass\s+(\w+)/gu)) there.add(name);
    if (file.includes("/client/")) continue;
    for (const [, name] of source.matchAll(/getService\??\.?\(\s*["'](\w+)["']/gu)) if (!asked.has(name)) asked.set(name, path.relative(RUNTIME, file));
  }
  assert.ok(asked.size > 50);
  assert.deepEqual([...asked].filter(([name]) => !there.has(name)), []);
});
