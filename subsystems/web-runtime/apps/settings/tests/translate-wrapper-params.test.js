// A wrapper like `(k) => this.t(k)` drops the replacements, so "{n} seconds" shows raw braces
// (Windows and snapping › "Ask after"). Every translate wrapper passes them on.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DROPS_PARAMS = /\((k|key)\)\s*=>\s*(this\.)?(shell\.)?t\(\1\)/;

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".") || entry.name === "tests") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith(".js") && full.includes(`${path.sep}client${path.sep}`)) yield full;
  }
}

test("no translate wrapper drops its replacements", async () => {
  const offenders = [];
  for await (const file of walk(ROOT)) {
    const lines = (await readFile(file, "utf8")).split("\n");
    lines.forEach((line, i) => { if (DROPS_PARAMS.test(line)) offenders.push(`${path.relative(ROOT, file)}:${i + 1}`); });
  }
  assert.deepEqual(offenders, []);
});
