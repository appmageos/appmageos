import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { createHash } from "node:crypto";

// Digests captured from the original shared files before byte-for-byte relocation.
// xlsx.full.min.js is SheetJS 0.20.3 (decision D2): SheetJS no longer publishes to npm, so it is
// dist/xlsx.full.min.js from the official tarball, the one documented URL exception,
//   https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz
//   integrity sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==
// replacing 0.18.5 (prototype pollution and ReDoS while parsing user-opened spreadsheets). The reproducible
// vendor build that will fetch and verify it is still to come.
const vendors = [
  ["mammoth.browser.min.js", null,   // no longer loaded: Writer opens documents only in the editor
     "5d4c0e7c9165d70b78f789c5274a2c7846d9e1c06ec19b69afa6ef45f789a3b9"],
  ["xlsx.full.min.js", "sheets/SheetsEngineAdapter.js", "cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41"]
];

for (const [name, adapter, digest] of vendors) {
  test(`Office owns the unchanged lazy import library ${name}`, async () => {
    if (adapter) {
      const source = await readFile(new URL(`../src/client/components/${adapter}`, import.meta.url), "utf8");
      assert.ok(source.includes(`loadScript(new URL("../../vendor/${name}", import.meta.url).href)`));
      assert.ok(!source.includes(`"/vendor/${name}"`));
    }
    const bytes = await readFile(new URL(`../src/client/vendor/${name}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
    await assert.rejects(access(new URL(`../../system-ui-server/src/client/vendor/${name}`, import.meta.url)), { code: "ENOENT" });
  });
}

test("SheetJS is the 0.20.3 release and reads a spreadsheet the way SheetsEngineAdapter does", async () => {
  const { runInNewContext } = await import("node:vm");
  const sandbox = { TextDecoder, TextEncoder, Uint8Array, ArrayBuffer };
  sandbox.window = sandbox;
  runInNewContext(await readFile(new URL("../src/client/vendor/xlsx.full.min.js", import.meta.url), "utf8"), sandbox);
  const XLSX = sandbox.XLSX;
  assert.equal(XLSX.version, "0.20.3");
  const bytes = await readFile(new URL("./fixtures/financials.xlsx", import.meta.url));
  const workbook = XLSX.read(new Uint8Array(bytes).buffer, { type: "array" });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const cells = [];
  for (let R = range.s.r; R <= range.e.r; ++R) for (let C = range.s.c; C <= range.e.c; ++C) {
    const cell = sheet[XLSX.utils.encode_cell({ r: R, c: C })];
    if (cell) cells.push(cell);
  }
  assert.ok(cells.length > 10);
  assert.ok(cells.some(cell => cell.t === "n") && cells.some(cell => cell.t === "s"));
});
