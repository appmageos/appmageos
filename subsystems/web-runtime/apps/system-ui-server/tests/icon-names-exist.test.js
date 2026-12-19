// Every Bootstrap icon an app names must exist in the shipped icon font; a missing one renders
// as nothing (2026-12-06: Settings' File Search had no icon, "bi-file-earmark-search").
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKIP = new Set(["node_modules", "dist", "target", "vendor", ".cache"]);

async function* sources(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(full);
    else if (/\.(js|json)$/u.test(entry.name) && !/\.transpiled\.|\.generated\.|\.min\./u.test(entry.name)) yield full;
  }
}

test("every bi icon used by an app exists in the icon font", async () => {
  const css = await readFile(path.join(appsRoot, "system-ui-server/src/client/assets/bootstrap-icons.css"), "utf8");
  const have = new Set([...css.matchAll(/\.bi-([a-z0-9-]+)::before/gu)].map((m) => m[1]));
  const missing = [];
  for await (const file of sources(appsRoot)) {
    if (file.includes(`${path.sep}tests${path.sep}`)) continue;
    const text = await readFile(file, "utf8");
    // "bi bi-name" literals only; names ending in "-" are built at runtime; bi-blank is a spacer.
    for (const m of text.matchAll(/\bbi bi-([a-z0-9]+(?:-[a-z0-9]+)*)(?![a-z0-9-])/gu)) {
      if (m[1] !== "blank" && !have.has(m[1])) missing.push(`${path.relative(appsRoot, file)}: bi-${m[1]}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});
