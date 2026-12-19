import test from "node:test";
import assert from "node:assert/strict";
import { internetBlock, assertInternetForDownload, isStale } from "../src/server/assets/NetworkGate.js";
import AssetEngineService from "../src/server/services/AssetEngineService.js";

const stateWith = (state, extra = {}) => ({ operational: { "network.internet": { state, reason: "x", validUntil: Date.now() + 60_000, ...extra } } });

test("only a definite unavailable/blocked internet state stops a download", () => {
  assert.equal(internetBlock(stateWith("unavailable")).code, "OFFLINE");
  assert.match(internetBlock(stateWith("blocked")).message, /captive portal/);
  for (const ok of ["available", "degraded", "unknown"]) assert.equal(internetBlock(stateWith(ok)), null, ok);
  assert.equal(internetBlock(null), null);
  assert.equal(internetBlock({}), null);
});

test("assertInternetForDownload throws OFFLINE with details, and never blocks on a state-read failure", async () => {
  await assert.rejects(assertInternetForDownload({ getState: async () => stateWith("unavailable", { reason: "connectivity-none" }) }), e => e.code === "OFFLINE" && e.details.reason === "connectivity-none");
  await assertInternetForDownload({ getState: async () => { throw new Error("rootctl down"); } });
  await assertInternetForDownload(null);
});

test("a stale state is refreshed before deciding", async () => {
  let refreshed = 0;
  const stale = stateWith("available", { validUntil: Date.now() - 1 });
  assert.equal(isStale(stale), true);
  await assert.rejects(assertInternetForDownload({ getState: async () => stale, refresh: async () => { refreshed++; return stateWith("unavailable"); } }), e => e.code === "OFFLINE");
  assert.equal(refreshed, 1);
});

function serviceWith(platform, providerCalls) {
  const service = Object.create(AssetEngineService.prototype);
  const provider = {
    id: "appmage-search",
    describe: async () => ({ id: "appmage-search:a", sourceId: "a", source: "appmage-search", name: "a" }),
    resolve: async () => { providerCalls.push("resolve"); return { downloadUrl: "https://example.test/a" }; },
  };
  service._providerById = new Map([["appmage-search", provider]]);
  const upserts = [];
  const rows = new Map();
  service.index = { getById: async id => rows.get(id) || null, upsert: async row => { rows.set(row.id, row); upserts.push(row.localStatus); } };
  service._downloadStatus = new Map();
  service.appServer = { getService: async name => (name === "PlatformCapabilityService" ? platform : null) };
  service._root1 = async () => { providerCalls.push("root1"); throw new Error("must not reach the Download Manager"); };
  return { service, upserts };
}

test("download() offline: no provider resolve, no download job, asset not marked failed", async () => {
  const calls = [];
  const { service, upserts } = serviceWith({ getState: async () => stateWith("unavailable") }, calls);
  await assert.rejects(service.download("appmage-search:a"), e => e.code === "OFFLINE");
  assert.deepEqual(calls, []);
  assert.ok(!upserts.includes("downloading") && !upserts.includes("failed"), JSON.stringify(upserts));
});

test("download() with unknown connectivity still attempts the download", async () => {
  const calls = [];
  const { service } = serviceWith({ getState: async () => stateWith("unknown") }, calls);
  await assert.rejects(service.download("appmage-search:a"), /must not reach the Download Manager/);
  assert.deepEqual(calls, ["resolve", "root1"]);
});

// ---- exact-id requirement specs ({assetId}) ---------------------------------------------------------------------------------------
function requestHarness(platform, cachedRow) {
  const service = Object.create(AssetEngineService.prototype);
  const sent = [], searches = [], downloads = [];
  service.providers = [{ search: async (q) => { searches.push("seed"); return []; } }];
  service.index = { getById: async (id) => (cachedRow && id === cachedRow.id ? cachedRow : null), search: async () => { searches.push("index"); return []; } };
  service.search = async () => { searches.push("search"); return []; };
  service.download = async (id) => { downloads.push(id); return { localPath: `/objects/${id}`, contentHash: "h" }; };
  service.appServer = { getService: async (name) => (name === "PlatformCapabilityService" ? platform : null) };
  service._experienceRuntime = { sendRequest: async (sessionId, op, params) => { sent.push({ op, params }); } };
  return { service, sent, searches, downloads };
}
const requested = (spec) => ({ sessionId: "s1", payload: { logicalId: "organ-heart", spec } });

test("an {assetId} spec downloads exactly that asset and never word-searches", async () => {
  const { service, sent, searches, downloads } = requestHarness({ getState: async () => stateWith("available") });
  await service._handleAssetRequested(requested({ type: "model", assetId: "appmage-search:hra:VH_M_Heart.glb" }));
  assert.deepEqual(downloads, ["appmage-search:hra:VH_M_Heart.glb"]);
  assert.deepEqual(searches, []);
  assert.equal(sent.at(-1).op, "asset.notifyReady");
  assert.equal(sent.at(-1).params.ok, true);
});

test("an {assetId} spec that is not cached stops with OFFLINE when there is no internet", async () => {
  const { service, sent, downloads } = requestHarness({ getState: async () => stateWith("unavailable") });
  await service._handleAssetRequested(requested({ type: "model", assetId: "appmage-search:hra:VH_M_Heart.glb" }));
  assert.deepEqual(downloads, []);
  assert.equal(sent.at(-1).params.ok, false);
  assert.equal(sent.at(-1).params.error.code, "OFFLINE");
});

test("an {assetId} spec that is already cached works offline", async () => {
  const row = { id: "appmage-search:hra:VH_M_Heart.glb", localStatus: "cached", localObjectId: "abc" };
  const { service, sent, downloads } = requestHarness({ getState: async () => stateWith("unavailable") }, row);
  await service._handleAssetRequested(requested({ type: "model", assetId: row.id }));
  assert.deepEqual(downloads, [row.id]);
  assert.equal(sent.at(-1).params.ok, true);
});
