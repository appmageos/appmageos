import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  CreatorAssetMetadataSchema,
  CreatorCoverageMatrixSchema,
  CreatorProjectManifestSchema
} from "../src/server/creator/CreatorSchemas.js";

test("tracked creator coverage inventory is versioned and honest about release blockers", async () => {
  const testDirectory = path.dirname(fileURLToPath(import.meta.url));
  const coveragePath = path.resolve(testDirectory, "../../../../../project/creator/coverage.yaml");
  const coverage = CreatorCoverageMatrixSchema.parse(parseYaml(await readFile(coveragePath, "utf8")));
  const essential = coverage.jobs.filter(job => job.priority === "essential");
  assert.ok(essential.length >= 9);
  assert.ok(essential.some(job => job.status !== "verified"));
  assert.equal(coverage.maturity, "draft");
});

test("creator projects require routines, docs, licenses, permissions, and sharing policy", () => {
  const manifest = {
    schemaVersion: 1, id: "org.example.app", title: "Example", version: "0.1.0",
    artifacts: [{ kind: "web-app", entrypoint: "src/index.js", targets: ["appmage"] }],
    framework: { id: "org.appmage.framework", version: "0.2" }, licenses: ["MIT"], permissions: [],
    architectures: ["any"], routines: { build: "org.example.build", test: "org.example.test", package: "org.example.package" },
    documentation: ["README.md"], sharing: { allowedProviders: [], defaultVisibility: "private" }
  };
  assert.equal(CreatorProjectManifestSchema.safeParse(manifest).success, true);
  for (const field of ["routines", "documentation", "licenses", "permissions", "sharing"]) {
    const candidate = { ...manifest };
    delete candidate[field];
    assert.equal(CreatorProjectManifestSchema.safeParse(candidate).success, false);
  }
});

test("asset metadata requires provenance, license, variants, and digest", () => {
  const asset = {
    schemaVersion: 1, id: "hero-icon", kind: "icon", role: "Application launcher icon", format: "svg",
    variants: [{ path: "assets/icon.svg", width: 128, height: 128 }],
    provenance: { kind: "created", source: "project source" }, license: "CC0-1.0",
    digest: `sha256:${"a".repeat(64)}`
  };
  assert.equal(CreatorAssetMetadataSchema.safeParse(asset).success, true);
  const noLicense = { ...asset };
  delete noLicense.license;
  assert.equal(CreatorAssetMetadataSchema.safeParse(noLicense).success, false);
});
