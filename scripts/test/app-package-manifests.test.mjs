import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { readApplicationPackages, validateReplacedSources } from "../lib/app-package-manifests.mjs";
import { validateObsoleteAppFile } from "../lib/app-sync-cleanup.mjs";
async function fixture() {
  const root = await mkdtemp("/tmp/appmage-package-manifest-test-");
  const base = path.join(root, "subsystems/web-runtime/apps/calculator");
  for (const directory of ["src/client/components", "docs"]) await mkdir(path.join(base, directory), { recursive: true });
  await writeFile(path.join(base, "src/client/components/Calculator.js"), "throw new Error('Application code must not execute');\n");
  await writeFile(path.join(base, "src/client/calculator-layout.js"), "throw new Error('Layout must not execute');\n");
  await writeFile(path.join(base, "docs/index.md"), "# Calculator\n");
  const manifest = { schemaVersion: 1, id: "org.appmage.Calculator", kind: "app", name: "Calculator", aliases: ["calc"],
    launch: { mode: "component", route: "/calculator", layout: "src/client/calculator-layout.js", component: { module: "src/client/components/Calculator.js", export: "Calculator" }, policy: "singleton", width: 470, height: 690 },
    docs: "docs/index.md", backend: { mode: "none" }, permissions: [] };
  const save = () => writeFile(path.join(base, "app.json"), JSON.stringify(manifest));
  await save(); return { root, base, manifest, save, close: () => rm(root, { recursive: true, force: true }) };
}
test("binary vendor and document cleanup requires exact app-owned counterparts on host and executor", async () => {
  const f = await fixture();
  const legacy = "subsystems/web-runtime/apps/system-ui-server/";
  const root = "/usr/share/appmage/web-runtime/apps/calculator";
  const oldFont = "src/client/vendor/office/Font.woff2", oldDoc = "src/client/components/office/test-corpus/report.docx";
  try {
    f.manifest.replaces = [legacy + oldFont, legacy + oldDoc]; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /ENOENT|INVALID_APP/);
    await mkdir(path.join(f.base, "src/client/vendor"), { recursive: true });
    await mkdir(path.join(f.base, "tests/fixtures"), { recursive: true });
    await writeFile(path.join(f.base, "src/client/vendor/Font.woff2"), new Uint8Array([0, 1]));
    await writeFile(path.join(f.base, "tests/fixtures/report.docx"), new Uint8Array([0x50, 0x4b]));
    const [descriptor] = await readApplicationPackages(f.root);
    assert.equal(descriptor.id, "org.appmage.Calculator");
    const files = [{ kind: "application", destination: `${root}/src/client/vendor/Font.woff2` },
      { kind: "application", destination: `${root}/tests/fixtures/report.docx` }];
    for (const relative of [oldFont, oldDoc]) {
      const target = "/usr/share/appmage/web-runtime/apps/system-ui-server/" + relative;
      assert.doesNotThrow(() => validateObsoleteAppFile(target, { packageRoot: root, files }));
      assert.throws(() => validateObsoleteAppFile(target, { packageRoot: root, files: [] }), /INVALID_OBSOLETE/);
      assert.throws(() => validateObsoleteAppFile(target, { packageRoot: root, files: files.map(row => ({ ...row, kind: "shared" })) }), /INVALID_OBSOLETE/);
    }
    for (const value of [null, 42, "/etc/passwd", `${root}/src/client/vendor/Font.woff2`,
      "/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/vendor/office/../Font.woff2",
      "/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/components/office/report.docx"])
      assert.throws(() => validateObsoleteAppFile(value, { packageRoot: root, files }), /INVALID_OBSOLETE/);
    f.manifest.replaces = [legacy + "src/client/components/office/report.docx"]; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /INVALID_APP/);
  } finally { await f.close(); }
});
test("Nested model cleanup pairs the entire relative asset path, never a matching basename", async () => {
  const f = await fixture();
  const legacy = "subsystems/web-runtime/apps/system-ui-server/src/client/assets/avatar/models/Spark.vrm";
  const packageRoot = "/usr/share/appmage/web-runtime/apps/calculator";
  const destination = "/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/assets/avatar/models/Spark.vrm";
  try {
    f.manifest.replaces = [legacy]; await f.save();
    await mkdir(path.join(f.base, "assets/other"), { recursive: true });
    await writeFile(path.join(f.base, "assets/other/Spark.vrm"), new Uint8Array([0, 1]));
    await assert.rejects(readApplicationPackages(f.root), /ENOENT|INVALID_APP/);
    await mkdir(path.join(f.base, "assets/avatar/models"), { recursive: true });
    await writeFile(path.join(f.base, "assets/avatar/models/Spark.vrm"), new Uint8Array([0, 1]));
    assert.equal((await readApplicationPackages(f.root))[0].id, f.manifest.id);
    const exact = { kind: "application", destination: `${packageRoot}/assets/avatar/models/Spark.vrm` };
    assert.doesNotThrow(() => validateObsoleteAppFile(destination, { packageRoot, files: [exact] }));
    for (const files of [[], [{ ...exact, kind: "shared" }], [{ ...exact, destination: `${packageRoot}/assets/other/Spark.vrm` }]])
      assert.throws(() => validateObsoleteAppFile(destination, { packageRoot, files }), /INVALID_OBSOLETE/);
    assert.throws(() => validateReplacedSources([legacy], { ownedAssets: new Set(["Spark.vrm"]) }), /INVALID_APP_REPLACED/);
    assert.throws(() => validateObsoleteAppFile(destination.replace("models/", "../models/"), { packageRoot, files: [exact] }), /INVALID_OBSOLETE/);
  } finally { await f.close(); }
});
test("Shell entrypoints share package discovery without becoming launcher apps or invented subroutes", async () => {
  const f = await fixture();
  try {
    f.manifest.kind = "shell";
    f.manifest.id = "org.appmage.DesktopShell";
    f.manifest.entrypoints = Object.fromEntries(["desktop", "login", "lock"].map(name => [name, {
      ...f.manifest.launch, route: `/${name}`
    }]));
    delete f.manifest.launch;
    await f.save();
    const [descriptor] = await readApplicationPackages(f.root);
    assert.equal(descriptor.kind, "shell");
    assert.equal(descriptor.registry, null);
    assert.deepEqual(descriptor.entrypoints.map(entry => entry.route), ["/desktop", "/lock", "/login"]);
    assert.deepEqual(descriptor, (await readApplicationPackages(f.root))[0]);
  } finally { await f.close(); }
});
test("Package identity/launch/docs derive deterministically without executing source", async () => {
  const f = await fixture();
  try {
    const descriptors = await readApplicationPackages(f.root);
    assert.deepEqual(descriptors, await readApplicationPackages(f.root));
    assert.equal(descriptors[0].registry.launchPolicy, "singleton");
    assert.equal(descriptors[0].registry.width, 470);
    assert.equal(descriptors[0].registry.component, "Calculator");
    assert.equal(descriptors[0].entrypoints[0].route, "/calculator");
    assert.equal(descriptors[0].docsSource, "subsystems/web-runtime/apps/calculator/docs/index.md");
  } finally { await f.close(); }
});
test("Auxiliary component contributions derive bounded sources without another app or fake route", async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.base, "src/client/components/Panel.js"), "throw new Error('must not execute');");
    f.manifest.contributions = [{ kind: "component", id: "panel", host: "shell:system_overlay", entry: { module: "src/client/components/Panel.js", export: "Panel" } }];
    await f.save();
    const [descriptor] = await readApplicationPackages(f.root);
    assert.equal(descriptor.entrypoints.length, 1);
    assert.equal(descriptor.registry.route, "/calculator");
    assert.deepEqual(descriptor.contributions, [{ kind: "component", id: "panel", host: "shell:system_overlay", entry: {
      component: "Panel", componentSource: "subsystems/web-runtime/apps/calculator/src/client/components/Panel.js",
      componentUrl: "/app-packages/calculator/src/client/components/Panel.js"
    } }]);
    const valid = f.manifest.contributions[0];
    for (const contributions of [[valid, valid], [{ ...valid, entry: { ...valid.entry, module: "src/client/../../private.js" } }],
      [{ ...valid, host: "https://external" }], [{ ...valid, id: "../bad" }], [{ ...valid, entry: { ...valid.entry, export: "../../Panel" } }]]) {
      f.manifest.contributions = contributions; await f.save();
      await assert.rejects(readApplicationPackages(f.root), /INVALID|ESCAPES/);
    }
  } finally { await f.close(); }
});

test("relocation cleanup validates exact bounded legacy files without accepting directories/globs/shared core", async () => {
  const prefix = "subsystems/web-runtime/apps/system-ui-server/";
  const a = prefix + "src/client/components/text-editor/core/Old.js";
  const b = prefix + "src/client/vendor/old.js";
  assert.deepEqual(validateReplacedSources(undefined), []);
  assert.deepEqual(validateReplacedSources([b, a]), [a, b]);
  const legacyHelper = prefix + "src/client/core/PhotoEditorModel.js";
  assert.throws(() => validateReplacedSources([legacyHelper]), /INVALID_APP_REPLACED/);
  assert.deepEqual(validateReplacedSources([legacyHelper], { ownedCoreHelpers: new Set(["PhotoEditorModel.js"]) }), [legacyHelper]);
  const legacyAsset = prefix + "src/client/assets/machines.css";
  assert.throws(() => validateReplacedSources([legacyAsset]), /INVALID_APP_REPLACED/);
  assert.deepEqual(validateReplacedSources([legacyAsset], { ownedAssets: new Set(["machines.css"]) }), [legacyAsset]);
  assert.throws(() => validateReplacedSources([prefix + "src/client/assets/styles.css"], { ownedAssets: new Set(["machines.css"]) }), /INVALID_APP_REPLACED/);
  assert.throws(() => validateReplacedSources([prefix + "src/client/core/UiController.js"], { ownedCoreHelpers: new Set(["UiController.js"]) }), /INVALID_APP_REPLACED/);
  for (const value of [null, {}, [a, a], Array.from({ length: 513 }, (_, i) => prefix + `tests/x${i}.js`),
    [null], [42], ["/etc/passwd"], [prefix + "src/client/components"], [prefix + "src/client/components/*"],
    [prefix + "src/client/components/../../core/ComponentBase.js"], [prefix + "src/client/core/ComponentBase.js"],
    [prefix + "src/client/components/app-shell/OsAppShellBase.js"], [prefix + "src/client/components/DesktopComponentBase.js"],
    [prefix + "src/client/components/old.js\0"]]) assert.throws(() => validateReplacedSources(value), /INVALID_APP_REPLACED/);
  const f = await fixture();
  try { f.manifest.replaces = [a]; await f.save(); await readApplicationPackages(f.root);
    f.manifest.replaces = ["/etc/passwd"]; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /INVALID_APP_REPLACED/);
  } finally { await f.close(); }
});
test("Invalid/source-escaping manifests fail before generation", async () => {
  const f = await fixture();
  try {
    f.manifest.launch.component.module = "src/client/components/../../../../private.js"; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /INVALID_APP_SOURCE/u);
    f.manifest.launch.component.module = "src/client/components/Calculator.js";
    f.manifest.extraRegistry = {}; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /INVALID_OR_DUPLICATE/u);
  } finally { await f.close(); }
});
test("Transient apps derive their component without inventing a URL route or layout", async () => {
  const f = await fixture();
  try {
    f.manifest.launch = { mode: "transient", surface: "screenshot", component: f.manifest.launch.component };
    await f.save();
    const [descriptor] = await readApplicationPackages(f.root);
    assert.equal(descriptor.registry.launchMode, "transient");
    assert.equal(descriptor.registry.launchSurface, "screenshot");
    assert.equal(descriptor.entrypoints[0].route, null);
    assert.equal(descriptor.entrypoints[0].layoutSource, null);
    assert.equal(descriptor.entrypoints[0].layoutUrl, null);
    assert.ok(descriptor.entrypoints[0].componentUrl.endsWith("/Calculator.js"));
    for (const invalid of [{ route: "/fake" }, { layout: "src/client/calculator-layout.js" }, { surface: "../escape" }]) {
      const saved = f.manifest.launch;
      f.manifest.launch = { ...saved, ...invalid }; await f.save();
      await assert.rejects(readApplicationPackages(f.root), /INVALID_OR_DUPLICATE_APP_ENTRYPOINT/);
      f.manifest.launch = saved;
    }
  } finally { await f.close(); }
});
test("Entry symlinks cannot escape their owning package", async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.root, "outside.js"), "export class Outside {};");
    await symlink(path.join(f.root, "outside.js"), path.join(f.base, "src/client/components/Escape.js"));
    f.manifest.launch.component.module = "src/client/components/Escape.js"; await f.save();
    await assert.rejects(readApplicationPackages(f.root), /APP_SOURCE_ESCAPES_PACKAGE/u);
  } finally { await f.close(); }
});
test("No parallel identity registry: duplicate package IDs/routes are rejected", async () => {
  const f = await fixture();
  try {
    const second = path.join(f.root, "subsystems/web-runtime/apps/other");
    await mkdir(second, { recursive: true });
    await writeFile(path.join(second, "app.json"), JSON.stringify(f.manifest));
    await assert.rejects(readApplicationPackages(f.root), /DUPLICATE_APP_MANIFEST/u);
  } finally { await f.close(); }
});

test("a repository reached through a symlinked parent is accepted; a symlinked package directory is never loaded", async () => {
  // Release builds read packages from a snapshot under .runtime, which is
  // commonly a symlink to a dedicated build disk (2026-11-30 release failure).
  const f = await fixture();
  const linkParent = await mkdtemp("/tmp/appmage-package-manifest-link-");
  try {
    const viaLink = path.join(linkParent, "repo");
    await symlink(f.root, viaLink);
    assert.equal((await readApplicationPackages(viaLink))[0].id, f.manifest.id);

    const apps = path.join(f.root, "subsystems/web-runtime/apps");
    const outside = await mkdtemp("/tmp/appmage-package-manifest-outside-");
    try {
      await rm(f.base, { recursive: true, force: true });
      const real = path.join(outside, "calculator");
      await mkdir(path.join(real, "src/client/components"), { recursive: true });
      await mkdir(path.join(real, "docs"), { recursive: true });
      await writeFile(path.join(real, "src/client/components/Calculator.js"), "\n");
      await writeFile(path.join(real, "src/client/calculator-layout.js"), "\n");
      await writeFile(path.join(real, "docs/index.md"), "# Calculator\n");
      await writeFile(path.join(real, "app.json"), JSON.stringify(f.manifest));
      await symlink(real, path.join(apps, "calculator"));
      assert.deepEqual(await readApplicationPackages(f.root), []);
    } finally { await rm(outside, { recursive: true, force: true }); }
  } finally { await rm(linkParent, { recursive: true, force: true }); await f.close(); }
});

// TASK-640: "show me the wallet" opened a second Wallet window and the one in front of the person
// stayed behind (2026-12-07 test laptop, g.app.wallet.focus): an app with no launch policy gets a new
// window on every launch. Every first-party windowed app says whether relaunching reuses its window.
test("every first-party windowed app declares a launch policy, so opening it again focuses it", async () => {
  const packages = await readApplicationPackages(path.resolve(import.meta.dirname, "../.."));
  const missing = packages.filter(p => p.registry?.launchMode === "component" && !["singleton", "shared"].includes(p.registry.launchPolicy)).map(p => p.id);
  assert.deepEqual(missing, []);
});
test("search words are lists of words per language", async () => {
  const f = await fixture();
  try {
    f.manifest.searchWords = { es: ["calcular"], ar: ["حساب"] }; await f.save();
    assert.deepEqual((await readApplicationPackages(f.root))[0].registry.searchWords, f.manifest.searchWords);
    for (const words of [["calcular"], { Spanish: ["calcular"] }, { es: "calcular" }, { es: [""] }]) {
      f.manifest.searchWords = words; await f.save();
      await assert.rejects(readApplicationPackages(f.root), /INVALID_APP_SEARCH_WORDS/);
    }
  } finally { await f.close(); }
});
