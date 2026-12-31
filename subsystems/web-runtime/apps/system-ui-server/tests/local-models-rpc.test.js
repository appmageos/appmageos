import test from "node:test";
import assert from "node:assert/strict";
import LocalModelsRpc from "../src/server/rpc/LocalModelsRpc.js.transpiled.mjs";
import { LocalAiHardwareProfiler } from "../src/server/ai/LocalAiHardwareProfiler.js";

// Fakes shaped exactly like LocalAiOrchestrator's own fields (hardwareProfiler, catalogService,
// downloadService, registry) -- see LocalAiOrchestrator.js's constructor -- so these tests catch
// a real wiring drift (a renamed/missing field) rather than only testing against themselves.
function fakeOrchestrator({ profile, states = {}, downloadImpl = async () => {}, deleteImpl = async () => {} } = {}) {
  const registryState = { ...states };
  const emitted = [];
  return {
    orchestrator: {
      hardwareProfiler: { getProfile: async () => profile },
      registry: {
        getState: (id) => registryState[id] || { state: "not-downloaded" },
        markDownloading: (id, phase = "downloading") => { registryState[id] = { state: "downloading", phase }; },
        markDownloaded: (id, variant) => { registryState[id] = { state: "downloaded", variant }; },
        markNotDownloaded: (id) => { delete registryState[id]; },
        markError: (id, reason, code = null) => { registryState[id] = { state: "error", reason, ...(code ? { code } : {}) }; },
        reconcile: async () => {},
      },
      downloadService: { downloadEntry: downloadImpl, deleteEntry: deleteImpl },
    },
    registryState,
    emitted,
  };
}

function rpcWith(orchestrator, emitted = []) {
  const appServer = {
    getService: async (name) => {
      assert.equal(name, "AIInferenceService");
      return { localOrchestrator: orchestrator };
    },
    io: { emit: (event, payload) => emitted.push({ event, payload }) },
  };
  return new LocalModelsRpc(null, appServer);
}

// T1-like profile: enough RAM for the small models, not for the huge ones.
const T1_PROFILE = { tier: "T1", ramAvailableMb: 4744, cpuCores: 12, gpu: null, budget: LocalAiHardwareProfiler.getBudget("T1") };

test("list() reports eligibility and install state per catalog entry, plus a hardware summary", async () => {
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, states: { "qwen3-1.7b": { state: "downloaded", variant: { quant: "Q4_K_M", ramRequiredMB: 1300 } } } });
  const rpc = rpcWith(orchestrator);
  const { hardware, models, defaultSet } = await rpc.list();

  assert.equal(hardware.tier, "T1");
  assert.equal(defaultSet.llm, "lfm2.5-1.2b-instruct"); // T1's real hardware-tier default (2026-09-15: beat qwen3-1.7b in a live test laptop benchmark), per LocalModelCatalogService
  const qwen17 = models.find((m) => m.id === "qwen3-1.7b");
  assert.equal(qwen17.state, "downloaded");
  assert.equal(qwen17.runnable, true);

  const qwen32 = models.find((m) => m.id === "qwen3-32b");
  assert.equal(qwen32.state, "not-downloaded");
  assert.equal(qwen32.runnable, false);
  assert.match(qwen32.eligibilityReason, /MB/);
});

test("download() refuses -- and never starts a transfer -- for a model this machine can't run", async () => {
  let called = false;
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, downloadImpl: async () => { called = true; } });
  const rpc = rpcWith(orchestrator);

  await assert.rejects(() => rpc.download({ id: "qwen3-32b" }), /can't run/);
  assert.equal(called, false);
});

test("download() starts a background transfer for an eligible model and streams status over the socket", async () => {
  let resolveDownload;
  const downloadImpl = () => new Promise((resolve) => { resolveDownload = resolve; });
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, downloadImpl });
  const emitted = [];
  const rpc = rpcWith(orchestrator, emitted);

  const result = await rpc.download({ id: "qwen3-1.7b" });
  assert.equal(result.started, true);
  assert.equal(orchestrator.registry.getState("qwen3-1.7b").state, "downloading");
  assert.deepEqual(emitted[0], { event: "local-ai:model-download-status", payload: { id: "qwen3-1.7b", state: "downloading", percent: 0 } });

  resolveDownload();
  await new Promise((r) => setTimeout(r, 0)); // let the .then() microtask run
  assert.equal(orchestrator.registry.getState("qwen3-1.7b").state, "downloaded");
});

test("download() is a no-op (doesn't restart the transfer) if already downloading", async () => {
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, states: { "qwen3-1.7b": { state: "downloading" } } });
  const rpc = rpcWith(orchestrator);
  const result = await rpc.download({ id: "qwen3-1.7b" });
  assert.equal(result.started, false);
});

test("deleteModel() removes files and reconciles back to not-downloaded", async () => {
  let deletedEntry = null;
  const { orchestrator } = fakeOrchestrator({
    profile: T1_PROFILE,
    states: { "qwen3-1.7b": { state: "downloaded" } },
    deleteImpl: async (entry) => { deletedEntry = entry; },
  });
  orchestrator.registry.reconcile = async () => { orchestrator.registry.getState = () => ({ state: "not-downloaded" }); };
  const rpc = rpcWith(orchestrator);

  const result = await rpc.deleteModel({ id: "qwen3-1.7b" });
  assert.equal(deletedEntry.id, "qwen3-1.7b");
  assert.equal(result.ok, true);
  assert.equal(result.state, "not-downloaded");
});

test("deleteModel() refuses while a download is in progress", async () => {
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, states: { "qwen3-1.7b": { state: "downloading" } } });
  const rpc = rpcWith(orchestrator);
  await assert.rejects(() => rpc.deleteModel({ id: "qwen3-1.7b" }), /downloading/);
});

test("download()/deleteModel() reject an unknown model id", async () => {
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE });
  const rpc = rpcWith(orchestrator);
  await assert.rejects(() => rpc.download({ id: "not-a-real-model" }), /Unknown model id/);
  await assert.rejects(() => rpc.deleteModel({ id: "not-a-real-model" }), /Unknown model id/);
});

// Settings shows "Waiting for the internet connection" while a download pauses for the
// network, and words a failure from its code, never from tool output.
test("a download waiting for the network is listed as such, and a failure carries its code", async () => {
  let report;
  let fail;
  const downloadImpl = (_entry, _variant, { onProgress }) => new Promise((_resolve, reject) => { report = onProgress; fail = reject; });
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, downloadImpl });
  const emitted = [];
  const rpc = rpcWith(orchestrator, emitted);

  await rpc.download({ id: "qwen3-1.7b" });
  report({ phase: "waiting-for-network", percent: 40, fileIndex: 0, totalFiles: 1 });
  let row = (await rpc.list()).models.find((m) => m.id === "qwen3-1.7b");
  assert.equal(row.state, "downloading");
  assert.equal(row.phase, "waiting-for-network");
  assert.equal(emitted.at(-1).payload.phase, "waiting-for-network");

  report({ phase: "downloading", percent: 41, fileIndex: 0, totalFiles: 1 });
  row = (await rpc.list()).models.find((m) => m.id === "qwen3-1.7b");
  assert.equal(row.phase, "downloading");

  fail(Object.assign(new Error("There is not enough free disk space."), { code: "disk-full" }));
  await new Promise((r) => setTimeout(r, 0));
  row = (await rpc.list()).models.find((m) => m.id === "qwen3-1.7b");
  assert.equal(row.state, "error");
  assert.equal(row.errorCode, "disk-full");
  assert.equal(row.errorReason, "There is not enough free disk space.");
});

test("cancelDownload() stops a running or waiting download and the model goes back to not downloaded", async () => {
  let fail;
  const cancels = [];
  const downloadImpl = () => new Promise((_resolve, reject) => { fail = reject; });
  const { orchestrator } = fakeOrchestrator({ profile: T1_PROFILE, downloadImpl });
  orchestrator.downloadService.cancelEntry = (id) => { cancels.push(id); fail(Object.assign(new Error("The download was cancelled."), { code: "cancelled" })); return true; };
  const emitted = [];
  const rpc = rpcWith(orchestrator, emitted);

  assert.deepEqual(await rpc.cancelDownload({ id: "qwen3-1.7b" }), { cancelled: false, reason: "not-downloading" });
  await rpc.download({ id: "qwen3-1.7b" });
  assert.deepEqual(await rpc.cancelDownload({ id: "qwen3-1.7b" }), { cancelled: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(cancels, ["qwen3-1.7b"]);
  assert.equal(orchestrator.registry.getState("qwen3-1.7b").state, "not-downloaded");
  assert.equal(emitted.at(-1).payload.state, "not-downloaded");
});

test("a model that is no longer offered is neither listed nor downloaded, but one already here stays listed and can be deleted", async () => {
  let downloads = 0, deleted = null;
  const make = (states) => fakeOrchestrator({ profile: T1_PROFILE, states, downloadImpl: async () => { downloads += 1; }, deleteImpl: async (entry) => { deleted = entry.id; } }).orchestrator;
  assert.ok(!(await rpcWith(make({})).list()).models.some((m) => m.id === "piper-en-single"));
  await assert.rejects(() => rpcWith(make({})).download({ id: "piper-en-single" }), /no longer offered/);
  assert.equal(downloads, 0);

  const rpc = rpcWith(make({ "piper-en-single": { state: "downloaded" } }));
  const { models, defaultSet } = await rpc.list();
  assert.deepEqual(models.find((m) => m.id === "piper-en-single").retired, { replacedBy: "piper-en-ljspeech" });
  assert.equal(defaultSet.tts, "piper-en-ljspeech");
  assert.equal(models.find((m) => m.id === "piper-en-ljspeech").retired, null);
  await rpc.deleteModel({ id: "piper-en-single" });
  assert.equal(deleted, "piper-en-single");
});

test("list() tells the licence, the training data and the limits of every model, and names the built-in ones", async () => {
  const { models, builtIn } = await rpcWith(fakeOrchestrator({ profile: T1_PROFILE }).orchestrator).list();
  for (const { id, rights } of [...models, ...builtIn]) assert.ok(rights?.license && rights.source && rights.data.about && Array.isArray(rights.limits), id);
  assert.deepEqual(models.find((m) => m.id === "lfm2.5-1.2b-instruct").rights.limits.map((limit) => limit.kind), ["revenue"]);
  assert.deepEqual(models.find((m) => m.id === "piper-en-ljspeech").rights.limits, []);
  assert.ok(builtIn.some((m) => m.id === "silero-vad"));
});
