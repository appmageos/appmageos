import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A second, never started Office once lay beside the real one: changes went into it and nobody could see them.

const root = fileURLToPath(new URL("../", import.meta.url));

test("every file of Office's client is reached from what the app starts", async () => {
  const { launch } = JSON.parse(await readFile(path.join(root, "app.json"), "utf8"));
  const waiting = [launch.layout, launch.component.module], reached = new Set();
  while (waiting.length) {
    const file = path.normalize(waiting.pop());
    if (reached.has(file)) continue;
    reached.add(file);
    if (!/\.js$/u.test(file) || file.includes("/vendor/")) continue;
    const code = await readFile(path.join(root, file), "utf8");
    for (const [, target] of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bnew URL\(\s*)["'](\.[^"']+)["']/gu)) waiting.push(path.join(path.dirname(file), target));
  }
  const files = (await readdir(path.join(root, "src/client"), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => path.relative(root, path.join(entry.parentPath, entry.name)));
  const isOwn = file => file.endsWith(".js") && !file.includes("/vendor/"), isBundle = file => /\/vendor\/entry-[^/]+$/u.test(file);
  assert.deepEqual(files.filter(file => (isOwn(file) || isBundle(file)) && !reached.has(file)), []);
});
