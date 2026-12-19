import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { generateApplicationDocs } from "../lib/app-package-docs.mjs";
import { installAppPackageLinks } from "../install-app-package-links.mjs";
test("App Markdown has one authored source, namespaced links and drift detection", async () => {
  const root = await mkdtemp("/tmp/appmage-package-docs-test-");
  try {
    const docs = path.join(root, "subsystems/web-runtime/apps/notes/docs"); await mkdir(docs, { recursive: true });
    const header = "---\ntitle: Notes\ndescription: Notes\nguide: user\nversion: 0.2.0\nlast_updated: 2026-10-14\n---\n";
    await writeFile(path.join(docs, "index.md"), `${header}\n[Usage](usage.md)\n`);
    await writeFile(path.join(docs, "usage.md"), `${header}\n[Overview](index.md)\n`);
    const packages = [{ package: "notes" }];
    await generateApplicationDocs(root, packages);
    assert.match(await readFile(path.join(root, "project/docs/user/apps/notes.md"), "utf8"), /\[Usage\]\(notes\/usage.md\)/u);
    assert.match(await readFile(path.join(root, "project/docs/user/apps/notes/usage.md"), "utf8"), /\[Overview\]\(\.\.\/notes.md\)/u);
    await generateApplicationDocs(root, packages, { check: true });
    await writeFile(path.join(docs, "usage.md"), `${header}\nChanged\n`);
    await assert.rejects(generateApplicationDocs(root, packages, { check: true }), /APP_PUBLICATION_DOCS_STALE/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Image staging links only local platform libraries and is repeatable", async () => {
  const root = await mkdtemp("/tmp/appmage-package-link-test-");
  try {
    const app = path.join(root, "apps/notes"), sdk = path.join(root, "packages/app-sdk");
    await mkdir(app, { recursive: true }); await mkdir(sdk, { recursive: true });
    await writeFile(path.join(app, "app.json"), "{}");
    await writeFile(path.join(app, "package.json"), JSON.stringify({ dependencies: { "@appmage/app-sdk": "file:../../packages/app-sdk" } }));
    await installAppPackageLinks(root); await installAppPackageLinks(root);
    const { realpath } = await import("node:fs/promises");
    assert.equal(await realpath(path.join(app, "node_modules/@appmage/app-sdk")), sdk);
    await writeFile(path.join(app, "package.json"), JSON.stringify({ dependencies: { "@appmage/outside": "file:../../" } }));
    await assert.rejects(installAppPackageLinks(root), /PLATFORM_PACKAGE_LINK_ESCAPE/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
