// The app SDK has two lists of the same things: one that tests and tools load, one that the browser gets.
// A name in only one of them passes every test and leaves an app that doesn't open.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const sdk = new URL("../../../packages/app-sdk/", import.meta.url);
const { exports: entries } = JSON.parse(await readFile(new URL("package.json", sdk), "utf8"));
/** Names that are in one list on purpose: "<entry> <name>": the reason. */
const ONE_SIDED = {};

/** What a list gives out. `export *` has no names to read, so its source file stands for them. */
function namesOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, ""), names = new Set();
  for (const [, list] of code.matchAll(/export\s*\{([^}]*)\}/gu)) for (const item of list.split(",")) if (item.trim()) names.add(item.trim().split(/\s+as\s+/u).at(-1));
  for (const [, name, from] of code.matchAll(/export\s*\*\s*(?:as\s+(\w+)\s+)?from\s*["']([^"']+)["']/gu)) names.add(name || `* ${from.split("/").at(-1)}`);
  for (const [, name] of code.matchAll(/export\s+(?:async\s+)?(?:const|let|function\*?|class)\s+(\w+)/gu)) names.add(name);
  if (/export\s+default\b/u.test(code)) names.add("default");
  return names;
}

test("the browser and the tests get the same names from every part of the app SDK", async () => {
  const pairs = Object.entries(entries).filter(([, target]) => target.browser && target.browser !== target.default);
  assert.ok(pairs.length > 15);
  const differences = [];
  for (const [entry, target] of pairs) {
    const [browser, tools] = await Promise.all([target.browser, target.default].map(async (file) => namesOf(await readFile(new URL(file, sdk), "utf8"))));
    assert.ok(browser.size && tools.size, `${entry}: a list without names`);
    for (const name of tools) if (!browser.has(name)) differences.push(`${entry} ${name}: missing in ${target.browser}`);
    for (const name of browser) if (!tools.has(name)) differences.push(`${entry} ${name}: missing in ${target.default}`);
  }
  assert.deepEqual(differences.filter((line) => !ONE_SIDED[line.split(":")[0]]), []);
});
