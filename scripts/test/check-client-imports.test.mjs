// scripts/check-client-imports.mjs: every name a client file imports is there in the browser.
// Run: node --test scripts/test/check-client-imports.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ClientImports } from "../check-client-imports.mjs";

const sdk = "subsystems/web-runtime/packages/app-sdk";
const core = "subsystems/web-runtime/apps/system-ui-server/src/client/core";
const app = "subsystems/web-runtime/apps/shot/src/client/components";

async function tree(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "client-imports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return new ClientImports(root);
}

const base = {
  [`${sdk}/package.json`]: JSON.stringify({ exports: { "./component": { browser: "./src/client/component.js", default: "./component.js" }, "./server": "./server.js" } }),
  [`${sdk}/component.js`]: 'export { Base } from "../core/Base.js";\nexport { Logger } from "../core/Logger.js";\n',
  [`${sdk}/src/client/component.js`]: 'export { Base } from "/core/Base.js";\n',
  [`${core}/Base.js`]: "export class Base {}\n",
};

test("a name only the Node entry of the SDK has is found, as with the screenshot tool", async (t) => {
  const imports = await tree(t, { ...base, [`${app}/Camera.js`]: 'import { Base, Logger } from "@appmage/app-sdk/component";\n' });
  const found = await imports.check(`${app}/Camera.js`);
  assert.equal(found.length, 1);
  assert.match(found[0], /Camera\.js:1: Logger is not exported by @appmage\/app-sdk\/component/u);
  const entries = await imports.entries();
  assert.equal(entries.length, 1);
  assert.match(entries[0], /src\/client\/component\.js: "\.\/component" lacks Logger/u);
});

test("a missing file, a missing name behind another module and a missing default are found", async (t) => {
  const imports = await tree(t, { ...base,
    [`${app}/Parts.js`]: 'export * from "./More.js";\nexport const a = 1;\n',
    [`${app}/More.js`]: "export function b() {}\n",
    [`${app}/Tool.js`]: 'import { a, b, c } from "./Parts.js";\nimport Parts from "./Parts.js";\nimport "./Gone.js";\nexport { d } from "/core/Base.js";\n' });
  const found = (await imports.check(`${app}/Tool.js`)).join("\n");
  assert.match(found, /Tool\.js:1: c is not exported/u);
  assert.match(found, /Tool\.js:2: default is not exported/u);
  assert.match(found, /Tool\.js:3: \.\/Gone\.js is not there/u);
  assert.match(found, /Tool\.js:4: d is not exported/u);
  assert.equal(found.split("\n").length, 4);
});

test("every way to export a name counts, and libraries are left alone", async (t) => {
  const imports = await tree(t, { ...base,
    [`${app}/All.js`]: 'const x = 1; export { x as y };\nexport const { p, q: [r], ...rest } = {};\nexport class C {}\nexport default 1;\nexport * as space from "/core/Base.js";\nexport * from "/node_modules/three/three.js";\n',
    [`${app}/User.js`]: 'import d, { y, p, r, rest, C, space, unknown } from "./All.js";\nimport * as all from "./All.js";\nimport { z } from "zod";\nimport { V } from "./vendor/v.js";\n' });
  assert.deepEqual(await imports.check(`${app}/User.js`), [], "a name could come from the library behind export *");
});

test("only what the SDK lists for the browser is there, and imports made later are checked too", async (t) => {
  const imports = await tree(t, { ...base,
    [`${sdk}/src/client/hidden.js`]: "export const h = 1;\n",
    [`${app}/Late.js`]: `import { h } from "@appmage/app-sdk/hidden";
import { Base } from "/app-sdk/component";
import "/appearance/Gone.js";
export async function open(name) {
  const { Base: B, Logger } = await import("@appmage/app-sdk/component");
  await import("./Missing.js");
  await import(\`./panels/\${name}\`);
  return [B, Logger, h, Base];
}
` });
  const found = (await imports.check(`${app}/Late.js`)).sort();
  assert.equal(found.length, 4, found.join("\n"));
  assert.match(found[0], /Late\.js:1: @appmage\/app-sdk\/hidden is not there/u, "the file exists, the server doesn't serve it");
  assert.match(found[1], /Late\.js:3: \/appearance\/Gone\.js is not there/u);
  assert.match(found[2], /Late\.js:5: Logger is not exported/u);
  assert.match(found[3], /Late\.js:6: \.\/Missing\.js is not there/u);
});
