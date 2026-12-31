// The gate that finds a forgotten import before the line runs.
import assert from "node:assert/strict";
import test from "node:test";
import { check } from "../check-undeclared-names.mjs";

const names = (source) => check(source).map((item) => item.name);

test("a name nobody declares is found, also where a catch would hide it", () => {
  assert.deepEqual(check('import { execFile } from "node:child_process";\nfunction home() {\n  try { return execFileSync("getent"); } catch { return ""; }\n}\n'), [{ line: 3, name: "execFileSync" }]);
  assert.deepEqual(names("class A { b() { return path.join('a'); } }"), ["path"]);
  assert.deepEqual(names("function a() { return x; } function b() { const x = 1; return x; }"), ["x"], "declared in another function");
  assert.deepEqual(names("total = 1;"), ["total"], "only assigned");
  assert.deepEqual(names("class A { @rpcMethod({ schema: z.object({}) }) run() {} }"), ["rpcMethod", "z"], "in a decorator");
});

test("imports, declarations, parameters and the runtime's own names are fine", () => {
  assert.deepEqual(names(`import fs, { readFile as read } from "node:fs/promises";
    const { a, b: [c], ...rest } = await read(process.argv[2]);
    for (const [key, value] of Object.entries(rest)) setTimeout(() => console.log(key, value, a, c), 1);
    try { hoisted(); } catch (error) { throw new TypeError(error); }
    function hoisted(x = Buffer.from("")) { return arguments.length + x.length + undefined; }
    label: while (fs) break label;
    export { hoisted as other };`), []);
  assert.deepEqual(names("const o = { missing: 1 }; o.missing; o?.gone;"), [], "a property is not a name");
});

test("a function for a page lists the names it takes from there", () => {
  const source = "export const script = `(${() => document.title})()`;\n";
  assert.deepEqual(names(source), ["document"]);
  assert.deepEqual(names(`// page-names: document window\n${source}`), []);
});
