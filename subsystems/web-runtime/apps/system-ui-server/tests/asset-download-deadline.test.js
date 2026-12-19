// An Asset Engine download poll has a deadline, and a source the worker could not reach
// is OFFLINE (the NetworkGate's own code, so experiences still fail fast with stage "network").
import test from "node:test";
import assert from "node:assert/strict";
import AssetEngineService from "../src/server/services/AssetEngineService.js";

function serviceWith(script) {
  const service = Object.create(AssetEngineService.prototype);
  service._downloadStatus = new Map();
  service._pollIntervalMs = 1;
  service._stallMs = 40;
  service._root1 = async () => ({
    create: async () => ({ ok: true, jobId: "job-1" }),
    get: async () => ({ ok: true, job: { jobId: "job-1", ...script() } }),
    cancel: async () => ({ ok: true }),
  });
  return service;
}

const outcome = (promise) => Promise.race([
  promise.then(() => "resolved", (e) => e),
  new Promise((resolve) => setTimeout(() => resolve("still polling"), 1500)),
]);

test("a job that never changes ends as a stalled download failure instead of polling forever", async () => {
  const error = await outcome(serviceWith(() => ({ state: "running", progress: 5, generation: 3 }))._downloadViaDownloadManager("appmage-search:a", { downloadUrl: "https://example.test/a" }));
  assert.equal(error?.code, "DOWNLOAD_FAILED");
  assert.equal(error.reason, "stalled");
});

test("the worker's network-unavailable is OFFLINE, with a plain message", async () => {
  const error = await outcome(serviceWith(() => ({ state: "failed", phase: "waiting-for-network", reason: "network-unavailable" }))._downloadViaDownloadManager("appmage-search:a", { downloadUrl: "https://example.test/a" }));
  assert.equal(error?.code, "OFFLINE");
  assert.doesNotMatch(error.message, /https?:/);
});
