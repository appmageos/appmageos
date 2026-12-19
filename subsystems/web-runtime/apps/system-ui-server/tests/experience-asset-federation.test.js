import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { AppMageAssetProvider } from "../src/server/assets/providers/AppMageAssetProvider.js";
import { AssetIndexDatabase } from "../src/server/assets/AssetIndexDatabase.js";
import AssetEngineService from "../src/server/services/AssetEngineService.js";

// Regression coverage for the 2026-09-16 asset-federation pass:
// AppMageAssetProvider (Asset Engine's federated-search provider, talking
// to OSPortal's public /public/asset-search/... REST surface via
// OSPortalPublicClient) and the AssetIndexDatabase schema migration that
// added licensePolicy/acquisitionPolicy. No live OSPortal instance is used
// here -- a fake client stands in, matching PolyHavenProvider's own test
// posture (this repo has no existing PolyHavenProvider unit tests either;
// its correctness was proven live against real test hardware, same as
// this provider will be).

function fakeClient(impl) {
  return { getJson: impl };
}

test("AppMageAssetProvider.search: degrades to an empty array when OSPortal is unreachable, never throws", async () => {
  const provider = new AppMageAssetProvider({ client: fakeClient(async () => { throw new Error("network unreachable"); }) });
  const results = await provider.search({ text: "industrial robot arm" });
  assert.deepEqual(results, []);
});

test("AppMageAssetProvider.describe: degrades to null when OSPortal is unreachable, never throws", async () => {
  const provider = new AppMageAssetProvider({ client: fakeClient(async () => { throw new Error("network unreachable"); }) });
  const result = await provider.describe("some-source-id");
  assert.equal(result, null);
});

test("AppMageAssetProvider.resolve: propagates a failure instead of swallowing it (asymmetric error handling, matches PolyHavenProvider)", async () => {
  const provider = new AppMageAssetProvider({ client: fakeClient(async () => { throw new Error("network unreachable"); }) });
  await assert.rejects(provider.resolve("some-source-id"), /network unreachable/);
});

test("AppMageAssetProvider.search: builds the expected query string and normalizes results under its own namespace", async () => {
  const calls = [];
  const provider = new AppMageAssetProvider({
    client: fakeClient(async (pathAndQuery) => {
      calls.push(pathAndQuery);
      return {
        // OSPortal's AssetSearchService._addressable() always returns `id`
        // already namespaced as "<upstreamProvider>:<upstreamSourceId>" --
        // this mock matches that real shape (not a bare, unprefixed id),
        // which is exactly what the 2026-09-16 live-integration bug fix
        // below depends on being preserved.
        results: [
          { id: "polyhaven:damaged_concrete_floor", sourceId: "damaged_concrete_floor", source: "polyhaven", name: "Damaged Concrete Floor", type: "texture", license: "CC0", provenance: { provider: "polyhaven" } },
        ],
      };
    }),
  });
  const results = await provider.search({ text: "concrete floor", type: "texture", tags: ["industrial", "floor"], limit: 5 });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^\/public\/asset-search\/search\?/);
  assert.match(calls[0], /text=concrete\+floor/);
  assert.match(calls[0], /type=texture/);
  assert.match(calls[0], /tags=industrial%2Cfloor/);
  assert.match(calls[0], /limit=5/);

  assert.equal(results.length, 1);
  // Re-namespaced under THIS provider's id -- must never collide with
  // AppMageOS's own direct PolyHavenProvider entry for the same content.
  // Bug fix (2026-09-16, caught live against a real OSPortal instance):
  // this provider's OWN sourceId must be OSPortal's already-prefixed `id`
  // ("polyhaven:damaged_concrete_floor"), not the bare upstream
  // `entry.sourceId` -- losing the "polyhaven:" prefix here meant every
  // resolve()/describe() round-trip 404'd against OSPortal's own
  // provider-dispatch logic.
  assert.equal(results[0].id, "appmage-search:polyhaven:damaged_concrete_floor");
  assert.equal(results[0].source, "appmage-search");
  assert.equal(results[0].sourceId, "polyhaven:damaged_concrete_floor");
  assert.equal(results[0].provenance.provider, "appmage-search");
  assert.equal(results[0].provenance.upstreamSource, "polyhaven");
});

test("AssetEngineService.resolve/download: a federated sourceId containing its own colon (e.g. \"polyhaven:damaged_concrete_floor\") is passed to the provider whole, not truncated at the first colon", async () => {
  const service = Object.create(AssetEngineService.prototype);
  const resolveCalls = [];
  const describeCalls = [];
  const fakeProvider = {
    id: "appmage-search",
    async resolve(sourceId) {
      resolveCalls.push(sourceId);
      return { downloadUrl: "https://example.test/file.jpg" };
    },
    async describe(sourceId) {
      describeCalls.push(sourceId);
      return { id: `appmage-search:${sourceId}`, sourceId, source: "appmage-search", name: "x" };
    },
  };
  service.providers = [fakeProvider];
  service._providerById = new Map([["appmage-search", fakeProvider]]);
  service.index = { async getById() { return null; }, async upsert() {} };

  const fullId = "appmage-search:polyhaven:damaged_concrete_floor";
  const resolved = await service.resolve(fullId);
  assert.equal(resolveCalls[0], "polyhaven:damaged_concrete_floor");
  assert.equal(resolved.downloadUrl, "https://example.test/file.jpg");
});

test("AppMageAssetProvider.resolve: returns exactly the shape AssetEngineService.download() already expects from any provider", async () => {
  const provider = new AppMageAssetProvider({
    client: fakeClient(async () => ({ downloadUrl: "https://example.test/file.jpg", downloadSize: 12345, suggestedFileName: "file.jpg", contentHash: "abc123" })),
  });
  const resolved = await provider.resolve("some-source-id");
  assert.deepEqual(resolved, { downloadUrl: "https://example.test/file.jpg", downloadSize: 12345, suggestedFileName: "file.jpg", providerMd5: "abc123" });
});

test("AppMageAssetProvider.resolve: returns null (not a thrown error) when OSPortal has no download URL for this asset", async () => {
  const provider = new AppMageAssetProvider({ client: fakeClient(async () => ({})) });
  const resolved = await provider.resolve("some-source-id");
  assert.equal(resolved, null);
});

// ---- AssetIndexDatabase: licensePolicy/acquisitionPolicy migration ----

test("AssetIndexDatabase: a fresh index gets licensePolicy/acquisitionPolicy columns and round-trips them", async () => {
  const dbPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "appmage-asset-index-test-")), "index.db");
  const index = new AssetIndexDatabase(dbPath);
  try {
    await index.init();
    await index.upsert({
      id: "appmage-search:damaged_concrete_floor",
      source: "appmage-search",
      sourceId: "damaged_concrete_floor",
      name: "Damaged Concrete Floor",
      license: "CC0",
      licensePolicy: { commercialUse: true, derivativesAllowed: true, attributionRequired: false, shareAlike: false },
      acquisitionPolicy: "link-only",
      localStatus: "not_cached",
    });
    const row = await index.getById("appmage-search:damaged_concrete_floor");
    assert.equal(row.acquisitionPolicy, "link-only");
    assert.deepEqual(row.licensePolicy, { commercialUse: true, derivativesAllowed: true, attributionRequired: false, shareAlike: false });
  } finally {
    await index.close();
  }
});

test("AssetIndexDatabase: an asset with no licensePolicy/acquisitionPolicy (e.g. BuiltInSeedProvider/PolyHavenProvider today) still round-trips cleanly", async () => {
  const dbPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "appmage-asset-index-test-")), "index.db");
  const index = new AssetIndexDatabase(dbPath);
  try {
    await index.init();
    await index.upsert({ id: "seed:tree-conifer", source: "seed", sourceId: "tree-conifer", name: "Conifer Tree", localStatus: "not_cached" });
    const row = await index.getById("seed:tree-conifer");
    assert.equal(row.acquisitionPolicy, null);
    assert.equal(row.licensePolicy, null);
  } finally {
    await index.close();
  }
});

// ---- AssetEngineService.getLicense() surfaces the new fields ----

test("AssetEngineService.getLicense: surfaces licensePolicy/acquisitionPolicy alongside the existing license fields", async () => {
  const { default: AssetEngineService } = await import("../src/server/services/AssetEngineService.js");
  const dbPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "appmage-asset-engine-test-")), "index.db");
  const appServer = { getService: async () => ({}) };
  const service = new AssetEngineService(appServer, { indexDbPath: dbPath, providers: [] });
  await service.index.init();
  await service.index.upsert({
    id: "appmage-search:x", source: "appmage-search", sourceId: "x", name: "X",
    license: "CC-BY-4.0", licenseUrl: "https://example.test/license", attribution: "Some Creator",
    licensePolicy: { commercialUse: true, attributionRequired: true }, acquisitionPolicy: "cacheable",
    localStatus: "not_cached",
  });
  const license = await service.getLicense("appmage-search:x");
  assert.deepEqual(license, {
    license: "CC-BY-4.0", licenseUrl: "https://example.test/license", attribution: "Some Creator",
    licensePolicy: { commercialUse: true, attributionRequired: true }, acquisitionPolicy: "cacheable",
  });
  await service.index.close();
});
