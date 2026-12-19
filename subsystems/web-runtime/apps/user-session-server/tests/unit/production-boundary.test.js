import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

describe("production runtime boundary", () => {
  test("entrypoints never import the generic framework server barrel", async () => {
    for (const entry of ["src/gateway/main.js", "src/session/main.js"]) {
      const source = await readFile(resolve(root, entry), "utf8");
      expect(source).not.toContain("framework/src/server/index.js");
      expect(source).not.toContain("@magictech/appbuilder-framework");
      expect(source).not.toMatch(/from\s+["'][^"']*\/server["']/);
    }
  });
});
