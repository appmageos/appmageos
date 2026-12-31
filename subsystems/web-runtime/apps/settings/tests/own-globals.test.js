// `bun test tests` runs every Settings test file in one process: a file that sets document or window
// itself (or keeps another file's with `||=` or `??=`) leaks its stub into the next file. Files take their
// own through helpers/own-globals.js, which puts them back when the file ends.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

test("Settings test files install document/window only through ownGlobals, or set them inside a file that does", async () => {
  const dir = new URL(".", import.meta.url);
  const offenders = [];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith(".test.js")).sort()) {
    const src = await readFile(new URL(name, dir), "utf8");
    const sets = /globalThis\.(document|window)\s*(\|\||\?\?)?=(?!=)/u.exec(src);
    if (!sets) continue;
    const owned = new RegExp(`ownGlobals\\(\\{[^)]*\\b${sets[1]}\\s*:`, "u").test(src);
    if (sets[2] || !owned) offenders.push(`${name}: globalThis.${sets[1]} ${sets[2] ? `${sets[2]}=` : "="}`);
  }
  assert.deepEqual(offenders, []);
});
