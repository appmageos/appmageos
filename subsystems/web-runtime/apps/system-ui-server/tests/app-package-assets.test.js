import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from "node:fs/promises";
import path from "node:path";
import { resolvePackageAsset, installPackageAssetHandlers } from "../src/server/helpers/app-package-assets.js";
import { SessionServer } from "../../user-session-server/src/session/SessionServer.js";
import { createSdkAssetResolver } from "../../../packages/app-sdk/src/server/public-entries.js";
test("Public package delivery excludes backend/docs/tests and symlink escapes", async () => {
  const root = await mkdtemp("/tmp/appmage-package-asset-test-");
  const app = path.join(root, "calculator");
  try {
    for (const directory of ["src/client/components", "src/server", "docs", "tests", "assets"]) await mkdir(path.join(app, directory), { recursive: true });
    for (const name of ["src/client/components/App.js", "src/server/private.js", "docs/index.md", "tests/app.test.js", "assets/icon.svg"]) await writeFile(path.join(app, name), "fixture");
    const catalog = [{ package: "calculator" }];
    assert.equal(await resolvePackageAsset(root, catalog, "calculator", "src/client/components/App.js"), path.join(app, "src/client/components/App.js"));
    assert.equal(await resolvePackageAsset(root, catalog, "calculator", "assets/icon.svg"), path.join(app, "assets/icon.svg"));
    for (const relative of ["src/server/private.js", "docs/index.md", "tests/app.test.js", "src/client/../../src/server/private.js", "src\\client\\App.js"]) assert.equal(await resolvePackageAsset(root, catalog, "calculator", relative), null);
    await symlink(path.join(app, "src/server/private.js"), path.join(app, "src/client/leak.js"));
    assert.equal(await resolvePackageAsset(root, catalog, "calculator", "src/client/leak.js"), null);
    assert.equal(await resolvePackageAsset(root, catalog, "unregistered", "src/client/components/App.js"), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Package routes reuse the existing bootstrap without another application control registry", () => {
  const routes = new Map();
  installPackageAssetHandlers({ registerHandler(route, record, handler) { assert.equal(record.bytes, "system"); routes.set(route, handler); } }, {
    appsRoot: "/fixture/apps", clientIndex: "/fixture/index.html", development: true,
    catalog: [{ package: "calculator", entrypoints: [{ route: "/calculator" }, { route: null, component: "Transient" }] }]
  });
  assert.ok(routes.has("/app-packages/:package/:assetPath(*)")); assert.ok(routes.has("/app-sdk/:entry"));
  assert.equal(routes.has(null), false, "transient components do not register a fake page");
  let delivered;
  routes.get("/calculator")({ method: "GET", originalUrl: "/calculator?windowInstanceId=owned" }, { sendFile(file) { delivered = file; } });
  assert.equal(delivered, "/fixture/index.html");
});
test("Actual narrow SessionServer facade serves nested package modules and denies private paths", async () => {
  const root = await mkdtemp("/tmp/appmage-package-session-test-");
  const appsRoot = path.join(root, "apps"), app = path.join(appsRoot, "calculator");
  try {
    await mkdir(path.join(app, "src/client/components"), { recursive: true });
    await mkdir(path.join(root, "packages/app-sdk/src/client"), { recursive: true });
    await writeFile(path.join(app, "src/client/components/App.js"), "export class App {};");
    await writeFile(path.join(root, "packages/app-sdk/src/client/index.js"), "export const sdk = true;");
    await writeFile(path.join(root, "packages/app-sdk/package.json"), JSON.stringify({ exports: {
      ".": { browser: "./src/client/index.js", default: "./index.js" },
      "./appearance": { browser: "./src/client/appearance.js", default: "./appearance.js" },
      "./server": "./src/server/index.js"
    } }));
    await writeFile(path.join(root, "packages/app-sdk/src/client/appearance.js"), "export const appearance = true;");
    await writeFile(path.join(root, "packages/app-sdk/src/client/private.js"), "private");
    const session = new SessionServer({ authenticate: async () => ({ uid: 1000 }), logger: { info() {}, warn() {}, error() {} } });
    installPackageAssetHandlers(session.appServer.getFileServer(), {
      appsRoot, catalog: [{ package: "calculator", entrypoints: [] }], development: true,
      clientIndex: path.join(root, "index.html")
    });
    const response = await session.fetch(new Request("http://local/app-packages/calculator/src/client/components/App.js"));
    assert.equal(response.status, 200); assert.equal(await response.text(), "export class App {};");
    const sdk = await session.fetch(new Request("http://local/app-sdk/index.js"));
    assert.equal(sdk.status, 200); assert.equal(await sdk.text(), "export const sdk = true;");
    const appearance = await session.fetch(new Request("http://local/app-sdk/appearance"));
    assert.equal(appearance.status, 200); assert.equal(await appearance.text(), "export const appearance = true;");
    for (const suffix of ["private.js", "appearance.js", "server", "package.json", "src/client/private.js"]) {
      assert.equal((await session.fetch(new Request(`http://local/app-sdk/${suffix}`))).status, 404, suffix);
    }
    const denied = await session.fetch(new Request("http://local/app-packages/calculator/src/server/private.js"));
    assert.equal(denied.status, 404);
    const mutation = await session.fetch(new Request("http://local/app-packages/calculator/src/client/components/App.js", { method: "POST" }));
    assert.equal(mutation.status, 405);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("SDK public exports reject undeclared, server-only and symlink-escaping entries", async () => {
  const root = await mkdtemp("/tmp/appmage-sdk-exports-");
  try {
    await mkdir(path.join(root, "src/client"), { recursive: true });
    await mkdir(path.join(root, "src/server"), { recursive: true });
    await writeFile(path.join(root, "src/client/index.js"), "export {};");
    await writeFile(path.join(root, "src/server/private.js"), "private");
    await symlink(path.join(root, "src/server/private.js"), path.join(root, "src/client/leak.js"));
    await writeFile(path.join(root, "package.json"), JSON.stringify({ exports: {
      ".": { browser: "./src/client/index.js" },
      "./leak": { browser: "./src/client/leak.js" },
      "./server": "./src/server/private.js",
      "./bad": { browser: "./src/client/../../src/server/private.js" },
      "./wrong": { browser: "./src/server/private.js" }
    } }));
    const resolve = createSdkAssetResolver(root);
    assert.equal(await resolve("/app-sdk/index.js"), path.join(root, "src/client/index.js"));
    for (const suffix of ["leak", "server", "bad", "wrong", "unknown", "../package.json", "%2e%2e/package.json", "index.js/extra", "index.js?extra", "src/server/private.js"])
      assert.equal(await resolve(`/app-sdk/${suffix}`), null, suffix);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Optional SDK modules reference existing shared data without eager root loading", async () => {
  const sdk = new URL("../../../packages/app-sdk/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("package.json", sdk), "utf8"));
  for (const root of ["index.js", "src/client/index.js"]) {
    assert.doesNotMatch(await readFile(new URL(root, sdk), "utf8"), /AppearanceTokens|Presets|AvatarThemeCatalog|AvatarAnimationRegistry/u);
  }
  const core = new URL("../src/client/", import.meta.url);
  for (const [key, expected, exportName] of [
    ["appearance", "appearance/AppearanceTokens.js", "OS_TYPOGRAPHY_DEFAULTS"],
    ["presets", "core/Presets.js", "OS_PRESETS"],
    ["avatar-data", "core/avatar/AvatarThemeCatalog.js", "AVATAR_MODELS"]
  ]) {
    const entry = manifest.exports[`./${key}`];
    const module = await import(new URL(entry.default, sdk));
    assert.equal(module[exportName], (await import(new URL(expected, core)))[exportName], key);
    assert.ok((await readFile(new URL(entry.browser, sdk), "utf8")).includes(`"/${expected}"`), key);
  }
});
