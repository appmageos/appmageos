// APP-BUNDLES prototype: a prebuilt app bundle evaluates each module once, registers it by its URL,
// and keeps each module's own URL semantics (import.meta.url, computed import()).
import { test, expect } from "bun:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { makeLayout, rewriteSource, entrySource, bundleName } from "../perf/app-bundle-build.mjs";

const SCRIPT = path.resolve(import.meta.dir, "../perf/app-bundle-build.mjs");

async function tree() {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-bundle-"));
  const core = path.join(root, "apps/system-ui-server/src/client");
  const app = path.join(root, "apps/demo/src/client/components");
  await mkdir(path.join(core, "core"), { recursive: true });
  await mkdir(app, { recursive: true });
  await mkdir(path.join(root, "packages/app-sdk/src/client"), { recursive: true });
  await writeFile(path.join(core, "core/Shared.js"), "export const counter = { loads: (globalThis.__sharedLoads = (globalThis.__sharedLoads || 0) + 1) };\n");
  await writeFile(path.join(root, "packages/app-sdk/src/client/index.js"), 'export { counter } from "/core/Shared.js";\n');
  await writeFile(path.join(app, "DemoApp.js"), [
    'import { counter } from "@appmage/app-sdk";',
    "export const childUrl = new URL('./Child.js', import.meta.url).href;",
    "export async function loadChild(name) { return import(`./${name}.js`); }",
    "export { counter };",
  ].join("\n"));
  await writeFile(path.join(app, "Child.js"), 'import { counter } from "/core/Shared.js";\nexport const sameCounter = counter;\n');
  return root;
}

test("URL and file mapping follow the gateway's routes", () => {
  const layout = makeLayout("/w");
  expect(layout.urlToFile("/core/A.js")).toBe("/w/apps/system-ui-server/src/client/core/A.js");
  expect(layout.urlToFile("/app-packages/mail/src/client/x.js")).toBe("/w/apps/mail/src/client/x.js");
  expect(layout.urlToFile("/app-sdk/index.js")).toBe("/w/packages/app-sdk/src/client/index.js");
  expect(layout.urlToFile("/app-sdk/voice")).toBe("/w/packages/app-sdk/src/client/voice.js");
  expect(layout.fileToUrl("/w/apps/mail/src/client/x.js")).toBe("/app-packages/mail/src/client/x.js");
  expect(layout.fileToUrl("/w/apps/system-ui-server/src/client/core/A.js")).toBe("/core/A.js");
  expect(layout.fileToUrl("/w/packages/app-sdk/src/client/voice.js")).toBe("/app-sdk/voice");
  expect(bundleName("/settings")).toBe("settings");
  expect(() => bundleName("/../x")).toThrow();
});

test("rewrite keeps the original URL for import.meta.url and every dynamic import", () => {
  const out = rewriteSource("const a = new URL('./b.js', import.meta.url); await import('./c.js'); await import(x); obj.import(y);", "/app-packages/demo/src/client/a.js");
  expect(out).not.toContain("import.meta.url");
  expect(out).toContain('globalThis.__appmagePrebuiltImport("/app-packages/demo/src/client/a.js", \'./c.js\')');
  expect(out).toContain('globalThis.__appmagePrebuiltImport("/app-packages/demo/src/client/a.js", x)');
  expect(out).toContain("obj.import(y)");
  expect(entrySource(["/a.js"])).toContain('import * as m0 from "/a.js";');
});

test("a built bundle evaluates shared modules once and serves listed modules from its registry", async () => {
  const root = await tree();
  const out = path.join(root, "out");
  try {
    const urls = path.join(root, "urls.json");
    await writeFile(urls, JSON.stringify({ "/demo": ["/app-packages/demo/src/client/components/DemoApp.js", "/app-packages/demo/src/client/components/Child.js", "/core/Shared.js"] }));
    const proc = Bun.spawnSync(["bun", SCRIPT, "--root", root, "--urls", urls, "--out", out]);
    expect(proc.exitCode).toBe(0);
    const built = await readFile(path.join(out, "demo.js"), "utf8");
    expect(built).not.toContain("import.meta.url");

    globalThis.location = new URL("http://localhost:7070/demo");
    globalThis.__sharedLoads = 0;
    const bundle = await import(path.join(out, "demo.js"));
    const app = bundle.modules.get("/app-packages/demo/src/client/components/DemoApp.js");
    expect(globalThis.__sharedLoads).toBe(1);
    expect(app.childUrl).toBe("http://localhost:7070/app-packages/demo/src/client/components/Child.js");
    // The computed import resolves against DemoApp's original URL and returns the bundled module.
    const child = await app.loadChild("Child");
    expect(child).toBe(bundle.modules.get("/app-packages/demo/src/client/components/Child.js"));
    expect(child.sameCounter).toBe(app.counter);
    // ComponentManager-style lookups by absolute URL hit the same registry; a cache-busted URL does not.
    expect(await globalThis.__appmagePrebuiltImport(app.childUrl)).toBe(child);
  } finally {
    delete globalThis.location;
    await rm(root, { recursive: true, force: true });
  }
});
