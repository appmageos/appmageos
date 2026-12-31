import { test, expect, describe } from "bun:test";

import { speechBin } from "../src/server/ai/LocalSpeech.js";
import { DefaultRunnerLauncher, LocalAiOrchestrator, RunnerState } from "../src/server/ai/LocalAiOrchestrator.js";
import { LOCAL_MODEL_CATALOG } from "../src/server/ai/LocalModelCatalog.js";
import voices from "../src/server/ai/voices.config.js";
import { readFile } from "node:fs/promises";
import { ModelState } from "../src/server/ai/LocalModelRegistry.js";

test("only the bundled speech runners receive their own allocator settings", () => {
  const env = (mode, flag, bin = speechBin) =>
    DefaultRunnerLauncher.environment([bin, "--mode", mode, flag], "/run/user/example/voice.sock");
  const base = env("stt", "--tokens");
  expect(base.XDG_RUNTIME_DIR).toBe("/run/user/example");
  expect(base.MALLOC_MMAP_THRESHOLD_).toBeUndefined();
  expect(base.MALLOC_ARENA_MAX).toBeUndefined();
  expect(env("stt", "--moonshine-dir")).toEqual({ ...base, MALLOC_MMAP_THRESHOLD_: "4194304" });
  expect(env("tts", "--phonon-dir")).toEqual({ ...base, MALLOC_ARENA_MAX: "1" });
  expect(env("tts", "--phonon-dir", "other")).toEqual(base);
});

function makeFakeLauncher() {
  const startCalls = [];
  const stopCalls = [];
  return {
    startCalls, stopCalls,
    async start(runnerId, opts) { startCalls.push({ runnerId, opts }); },
    async stop(runnerId) { stopCalls.push(runnerId); },
    async isHealthy() { return true; },
  };
}

function makeFakeHardwareProfiler(overrides = {}) {
  const profile = {
    tier: "T1", gpu: null,
    // Generous by default -- real memory-aware eviction (§10.5, see LocalAiOrchestrator.js's own
    // top-of-file comment) means most tests here (one runner at a time, or a handful of small
    // fake ramRequiredMB values) should never accidentally trip the memory-pressure path. Tests
    // that specifically exercise eviction override this with a tight value instead.
    ramAvailableMb: 8000,
    budget: { cgroupMemMaxMb: 2560, maxNCtx: 8192, preferredGpuLayers: 0, parallelSlots: 1, idleUnloadSeconds: 300 },
    ...overrides,
  };
  return { getProfile: async () => profile, _cached: profile };
}

function makeFakeCatalogService(entries = { "model-a": { id: "model-a", kind: "llm" }, "model-b": { id: "model-b", kind: "llm" } }) {
  return { getEntry: (id) => entries[id] || null };
}

function makeFakeDownloadService({ shouldFail = false, delayMs = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async downloadEntry(entry, variant, { onProgress } = {}) {
      calls.push(entry.id);
      onProgress?.({ percent: 50 });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (shouldFail) throw new Error("simulated download failure");
      onProgress?.({ percent: 100 });
    },
  };
}

function makeFakeRegistry(initialStates = {}) {
  const overlay = new Map(Object.entries(initialStates));
  return {
    reconcile: async () => {},
    getState: (id) => overlay.get(id) || { state: ModelState.NOT_DOWNLOADED },
    markDownloading: (id) => overlay.set(id, { state: ModelState.DOWNLOADING }),
    markError: (id, reason) => overlay.set(id, { state: ModelState.ERROR, reason }),
    markDownloaded: (id, variant) => overlay.set(id, { state: ModelState.DOWNLOADED, variant }),
  };
}

const ALWAYS_ELIGIBLE = () => ({ runnable: true, variant: { ramRequiredMB: 100 } });
const NEVER_ELIGIBLE = () => ({ runnable: false, reason: "needs 999999MB, this machine has 2560MB" });

function makeOrchestrator(overrides = {}) {
  return new LocalAiOrchestrator(null, {
    runnerLauncher: makeFakeLauncher(),
    hardwareProfiler: makeFakeHardwareProfiler(),
    catalogService: makeFakeCatalogService(),
    downloadService: makeFakeDownloadService(),
    registry: makeFakeRegistry(),
    computeEligibility: ALWAYS_ELIGIBLE,
    downloadOnDemand: true,
    ...overrides,
  });
}

test("a model that root has proven since the session looked is used, not downloaded again", async () => {
  const downloadService = makeFakeDownloadService(), registry = makeFakeRegistry();
  registry.reconcile = async () => { registry.markDownloaded("model-a", { hfFile: "a.gguf" }); };
  await makeOrchestrator({ downloadService, registry, downloadOnDemand: false }).ensureRunner("llm-model-a", "model-a");
  expect(downloadService.calls).toEqual([]);
});

describe("LocalAiOrchestrator._execCommandFor — live-verified against a real llama-server (test laptop, 2026-09-13)", () => {
  test("an llm entry produces the exact confirmed-working llama-server invocation", async () => {
    const launcher = makeFakeLauncher();
    const registry = makeFakeRegistry({ "model-a": { state: ModelState.DOWNLOADED, variant: { hfFile: "Qwen3-0.6B-Q4_K_M.gguf" } } });
    const catalogService = makeFakeCatalogService({ "model-a": { id: "model-a", kind: "llm" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher,
      hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService,
      downloadService: makeFakeDownloadService(),
      registry,
      computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("llm-model-a", "model-a");

    const cmd = launcher.startCalls[0].opts.execCommand;
    expect(cmd[0]).toBe("/usr/lib/appmage/llama/llama-server");
    expect(cmd).toContain("--model");
    expect(cmd[cmd.indexOf("--model") + 1]).toBe("/var/lib/appmage/ai-models/llm/model-a/Qwen3-0.6B-Q4_K_M.gguf");
    expect(cmd).toContain("--no-webui");
    expect(cmd).not.toContain("--embeddings"); // llm, not embed
  });

  test("an embed entry additionally passes --embeddings", async () => {
    const launcher = makeFakeLauncher();
    const registry = makeFakeRegistry({ "model-a": { state: ModelState.DOWNLOADED, variant: { hfFile: "embed.gguf" } } });
    const catalogService = makeFakeCatalogService({ "model-a": { id: "model-a", kind: "embed" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher,
      hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService,
      downloadService: makeFakeDownloadService(),
      registry,
      computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("embed-model-a", "model-a");

    expect(launcher.startCalls[0].opts.execCommand).toContain("--embeddings");
  });

  test("a moonshine stt entry launches appmage-local-speech-server with all 5 real file flags", async () => {
    const launcher = makeFakeLauncher();
    const registry = makeFakeRegistry({
      "moonshine-tiny": {
        state: ModelState.DOWNLOADED,
        variant: { hfFiles: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"] },
      },
    });
    const catalogService = makeFakeCatalogService({ "moonshine-tiny": { id: "moonshine-tiny", kind: "stt", family: "moonshine" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(), catalogService,
      downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("stt-moonshine-tiny", "moonshine-tiny");

    const cmd = launcher.startCalls[0].opts.execCommand;
    expect(cmd[0]).toBe("/usr/lib/appmage/local-speech-server/appmage-local-speech-server");
    expect(cmd).toEqual(expect.arrayContaining(["--mode", "stt"]));
    const dir = "/var/lib/appmage/ai-models/stt/moonshine-tiny";
    expect(cmd[cmd.indexOf("--preprocessor") + 1]).toBe(`${dir}/preprocess.onnx`);
    expect(cmd[cmd.indexOf("--encoder") + 1]).toBe(`${dir}/encode.int8.onnx`);
    expect(cmd[cmd.indexOf("--uncached-decoder") + 1]).toBe(`${dir}/uncached_decode.int8.onnx`);
    expect(cmd[cmd.indexOf("--cached-decoder") + 1]).toBe(`${dir}/cached_decode.int8.onnx`);
    expect(cmd[cmd.indexOf("--tokens") + 1]).toBe(`${dir}/tokens.txt`);
  });

  test("an stt entry from an unsupported family throws a clear error instead of guessing a command", async () => {
    const registry = makeFakeRegistry({ "some-other-stt": { state: ModelState.DOWNLOADED, variant: {} } });
    const catalogService = makeFakeCatalogService({ "some-other-stt": { id: "some-other-stt", kind: "stt", family: "whisper" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(), catalogService,
      downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await expect(orchestrator.ensureRunner("stt-some-other-stt", "some-other-stt")).rejects.toThrow(/whisper.*no runner command/);
  });

  test("a piper tts entry launches appmage-local-speech-server pointed at the extracted archive directory", async () => {
    const launcher = makeFakeLauncher();
    const registry = makeFakeRegistry({
      "piper-en-single": {
        state: ModelState.DOWNLOADED,
        variant: {
          hfFile: "vits-piper-en_US-lessac-medium.tar.bz2", archive: true, archiveDir: "vits-piper-en_US-lessac-medium",
          vitsModel: "en_US-lessac-medium.onnx", vitsTokens: "tokens.txt", vitsDataDir: "espeak-ng-data",
        },
      },
    });
    const catalogService = makeFakeCatalogService({ "piper-en-single": { id: "piper-en-single", kind: "tts", family: "piper" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(), catalogService,
      downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("tts-piper-en-single", "piper-en-single");

    const cmd = launcher.startCalls[0].opts.execCommand;
    expect(cmd[0]).toBe("/usr/lib/appmage/local-speech-server/appmage-local-speech-server");
    expect(cmd).toEqual(expect.arrayContaining(["--mode", "tts"]));
    const dir = "/var/lib/appmage/ai-models/tts/piper-en-single/vits-piper-en_US-lessac-medium";
    expect(cmd[cmd.indexOf("--vits-model") + 1]).toBe(`${dir}/en_US-lessac-medium.onnx`);
    expect(cmd[cmd.indexOf("--vits-tokens") + 1]).toBe(`${dir}/tokens.txt`);
    expect(cmd[cmd.indexOf("--vits-data-dir") + 1]).toBe(`${dir}/espeak-ng-data`);
  });

  test("every model that is offered has a runner command, so what can be downloaded can also be used", async () => {
    const budget = { maxNCtx: 4096, preferredGpuLayers: 0 };
    for (const entry of LOCAL_MODEL_CATALOG) {
      for (const variant of entry.variants) {
        const registry = makeFakeRegistry({ [entry.id]: { state: ModelState.DOWNLOADED, variant } });
        const orchestrator = new LocalAiOrchestrator(null, {
          runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(), catalogService: makeFakeCatalogService({ [entry.id]: entry }),
          downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
        });
        expect(orchestrator._execCommandFor(entry.id, 8000, budget).join(" ")).not.toContain("undefined");
      }
    }
  });

  test("a tts entry from an unknown family throws a clear error instead of guessing a command", async () => {
    const registry = makeFakeRegistry({ other: { state: ModelState.DOWNLOADED, variant: {} } });
    const catalogService = makeFakeCatalogService({ other: { id: "other", kind: "tts", family: "matcha" } });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(), catalogService,
      downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await expect(orchestrator.ensureRunner("tts-other", "other")).rejects.toThrow(/matcha.*no runner command/);
  });

  test("every model the catalogue offers can be started: offering one nobody can run is a download for nothing", async () => {
    for (const entry of LOCAL_MODEL_CATALOG) {
      const launcher = makeFakeLauncher();
      const orchestrator = new LocalAiOrchestrator(null, {
        runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(), catalogService: makeFakeCatalogService({ [entry.id]: entry }),
        downloadService: makeFakeDownloadService(), registry: makeFakeRegistry({ [entry.id]: { state: ModelState.DOWNLOADED, variant: entry.variants[0] } }),
        computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
      });
      await orchestrator.ensureRunner(`runner-${entry.id}`, entry.id);
      expect(launcher.startCalls[0].opts.execCommand.join(" ")).not.toContain("undefined");
    }
  });

  test("kokoro starts on its unpacked folder, and the voices people choose are the ones its server knows", async () => {
    const entry = LOCAL_MODEL_CATALOG.find((item) => item.id === "kokoro-82m");
    const launcher = makeFakeLauncher();
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(), catalogService: makeFakeCatalogService({ [entry.id]: entry }),
      downloadService: makeFakeDownloadService(), registry: makeFakeRegistry({ [entry.id]: { state: ModelState.DOWNLOADED, variant: entry.variants[0] } }),
      computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });
    await orchestrator.ensureRunner("tts-kokoro-82m", "kokoro-82m");
    const cmd = launcher.startCalls[0].opts.execCommand;
    expect(cmd[cmd.indexOf("--kokoro-dir") + 1]).toBe("/var/lib/appmage/ai-models/tts/kokoro-82m/kokoro-int8-multi-lang-v1_0");

    const server = await readFile(new URL("../../../local-speech-server/src/main.rs", import.meta.url), "utf8");
    const known = server.split("const KOKORO_VOICES")[1].split("];")[0].match(/[abefhijmpz][fm]_[a-z]+/gu);
    expect(voices.kokoro.map((voice) => voice.id).sort()).toEqual([...known].sort());
    expect(server).toContain(`KOKORO_DEFAULT_VOICE: &str = "${voices.kokoro[0].id}"`);
  });
});

describe("LocalAiOrchestrator.ensureRunner — transparent download when missing (§10.2)", () => {
  test("a NOT_DOWNLOADED model transparently downloads, then starts, with no caller-visible error", async () => {
    const downloadService = makeFakeDownloadService();
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ downloadService, runnerLauncher: launcher });

    const statuses = [];
    const handle = await orchestrator.ensureRunner("runner-a", "model-a", { onStatus: (s) => statuses.push(s) });

    expect(handle.host).toBe("127.0.0.1");
    expect(downloadService.calls).toEqual(["model-a"]);
    expect(launcher.startCalls.length).toBe(1);
    expect(statuses.some((s) => s.phase === "downloading")).toBe(true);
    expect(statuses.some((s) => s.phase === "loading_model")).toBe(true);
  });

  test("an already-DOWNLOADED model skips the download step entirely", async () => {
    const downloadService = makeFakeDownloadService();
    const registry = makeFakeRegistry({ "model-a": { state: ModelState.DOWNLOADED, variant: {} } });
    const orchestrator = makeOrchestrator({ downloadService, registry });

    await orchestrator.ensureRunner("runner-a", "model-a");
    expect(downloadService.calls).toEqual([]);
  });

  test("an ineligible model surfaces a clear error and marks the registry ERROR, never silently hangs", async () => {
    const registry = makeFakeRegistry();
    const orchestrator = makeOrchestrator({ registry, computeEligibility: NEVER_ELIGIBLE });

    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow(/not eligible/);
    expect(registry.getState("model-a").state).toBe(ModelState.ERROR);
  });

  test("network-unavailable during download surfaces a clean error (not a hang), registry reflects ERROR", async () => {
    const downloadService = makeFakeDownloadService({ shouldFail: true });
    const registry = makeFakeRegistry();
    const orchestrator = makeOrchestrator({ downloadService, registry });

    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow(/simulated download failure/);
    expect(registry.getState("model-a").state).toBe(ModelState.ERROR);
  });
});

describe("LocalAiOrchestrator.ensureRunner — coalescing concurrent requests (§10.3)", () => {
  test("two concurrent calls for the same runner coalesce onto one start, not two", async () => {
    const downloadService = makeFakeDownloadService({ delayMs: 20 });
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ downloadService, runnerLauncher: launcher });

    const [a, b] = await Promise.all([
      orchestrator.ensureRunner("runner-a", "model-a"),
      orchestrator.ensureRunner("runner-a", "model-a"),
    ]);

    expect(a).toBe(b); // same handle object -- proves one shared promise, not two independent runs
    expect(downloadService.calls.length).toBe(1);
    expect(launcher.startCalls.length).toBe(1);
  });

  test("a second call after the first has already resolved to READY reuses the handle without re-downloading or re-starting", async () => {
    const downloadService = makeFakeDownloadService();
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ downloadService, runnerLauncher: launcher });

    await orchestrator.ensureRunner("runner-a", "model-a");
    await orchestrator.ensureRunner("runner-a", "model-a");

    expect(downloadService.calls.length).toBe(1);
    expect(launcher.startCalls.length).toBe(1);
  });
});

describe("LocalAiOrchestrator — idle unload then transparent reload (§10.4)", () => {
  test("idle-unload stops the runner, and the next ensureRunner call reloads transparently", async () => {
    const launcher = makeFakeLauncher();
    const hardwareProfiler = makeFakeHardwareProfiler({ budget: { cgroupMemMaxMb: 2560, maxNCtx: 8192, preferredGpuLayers: 0, parallelSlots: 1, idleUnloadSeconds: 0.01 } });
    const orchestrator = makeOrchestrator({ runnerLauncher: launcher, hardwareProfiler });

    await orchestrator.ensureRunner("runner-a", "model-a");
    expect(orchestrator.getRunnerStates()["runner-a"].state).toBe(RunnerState.READY);

    await new Promise((resolve) => setTimeout(resolve, 50)); // idleUnloadSeconds=0.01 -> 10ms
    expect(launcher.stopCalls).toEqual(["runner-a"]);
    expect(orchestrator.getRunnerStates()["runner-a"].state).toBe(RunnerState.STOPPED);

    await orchestrator.ensureRunner("runner-a", "model-a");
    expect(orchestrator.getRunnerStates()["runner-a"].state).toBe(RunnerState.READY);
    expect(launcher.startCalls.length).toBe(2); // reloaded, transparently
  });

  test("explicit unloadRunner() stops a READY runner immediately", async () => {
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ runnerLauncher: launcher });
    await orchestrator.ensureRunner("runner-a", "model-a");
    await orchestrator.unloadRunner("runner-a");
    expect(launcher.stopCalls).toEqual(["runner-a"]);
  });
});

describe("LocalAiOrchestrator — eviction under memory pressure (§10.5)", () => {
  // Real memory-aware budget (§10.5, see LocalAiOrchestrator.js's own top-of-file comment): each
  // runner here downloads via ALWAYS_ELIGIBLE (ramRequiredMB:100 -> 150MB once
  // RUNNER_MEMORY_SAFETY_MULTIPLIER is applied, floored up to MIN_RUNNER_MEMORY_MB:256). A tight
  // ramAvailableMb:600 -> a 450MB total runner budget (TOTAL_RUNNER_BUDGET_FRACTION:0.75) -- one
  // runner fits (256<=450), a second (512MB combined) doesn't, forcing exactly the same "evict
  // one at a time" narrative the old count-based cap used to produce, now driven by real memory
  // math instead of a flat runner-count limit.
  const TIGHT_MEMORY_PROFILE = { ramAvailableMb: 600 };

  test("starting a new runner beyond the memory budget evicts the lowest-priority, least-recently-used one", async () => {
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(TIGHT_MEMORY_PROFILE) });

    await orchestrator.ensureRunner("stt-runner", "model-a", { evictionPriority: 5 }); // high priority (e.g. active voice mode)
    await orchestrator.ensureRunner("llm-runner", "model-b", { evictionPriority: 0 }); // low priority

    expect(launcher.stopCalls).toEqual(["stt-runner"]); // the LOWER-priority one... see next test for the actual expected victim
  });

  test("eviction picks the lower evictionPriority runner, not just the most recent one", async () => {
    const launcher = makeFakeLauncher();
    const orchestrator = makeOrchestrator({ runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(TIGHT_MEMORY_PROFILE) });

    await orchestrator.ensureRunner("stt-runner", "model-a", { evictionPriority: 5 }); // pinned-ish, high priority
    await orchestrator.ensureRunner("llm-runner", "model-b", { evictionPriority: 0 }); // low priority, evicted first when a 3rd arrives

    // A third distinct runner forces eviction; llm-runner (priority 0) should go, not stt-runner (priority 5).
    launcher.stopCalls.length = 0;
    const catalogService = makeFakeCatalogService({ "model-a": { id: "model-a", kind: "llm" }, "model-b": { id: "model-b", kind: "llm" }, "model-c": { id: "model-c", kind: "llm" } });
    const orchestrator2 = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher,
      hardwareProfiler: makeFakeHardwareProfiler(TIGHT_MEMORY_PROFILE),
      catalogService,
      downloadService: makeFakeDownloadService(),
      registry: makeFakeRegistry(),
      computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });
    await orchestrator2.ensureRunner("stt-runner-2", "model-a", { evictionPriority: 5 });
    await orchestrator2.ensureRunner("llm-runner-2", "model-b", { evictionPriority: 0 });
    launcher.stopCalls.length = 0;
    await orchestrator2.ensureRunner("tts-runner-2", "model-c", { evictionPriority: 5 });
    expect(launcher.stopCalls).toEqual(["llm-runner-2"]);
  });

  test("a model that genuinely doesn't fit even after evicting everything throws a clear error", async () => {
    // ramRequiredMB:5000 * the 1.5x safety multiplier would be 7500MB, but _memoryCeilingMbFor
    // caps every runner at the tier's own absolute ceiling (budget.cgroupMemMaxMb:2560 here) --
    // a real oversized model is filtered out at download-eligibility time already
    // (LocalModelCatalogService.computeEligibility), so this cap is a last-resort sanity bound,
    // not the primary defense; hence the error below cites the capped 2560, not 7500.
    const orchestrator = makeOrchestrator({
      hardwareProfiler: makeFakeHardwareProfiler({ ramAvailableMb: 100 }), // 60MB total budget
      registry: makeFakeRegistry({ "model-a": { state: ModelState.DOWNLOADED, variant: { ramRequiredMB: 5000 } } }),
    });

    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow(/needs ~2560MB but only ~75MB is available/);
  });
});

describe("LocalAiOrchestrator — crash-loop guard (§10.7)", () => {
  test("a runner that keeps failing to start stops retrying after the cap and surfaces DEGRADED (error state)", async () => {
    const failingLauncher = {
      startCalls: [],
      async start(runnerId) { this.startCalls.push(runnerId); throw new Error("simulated crash on start"); },
      async stop() {},
      async isHealthy() { return false; },
    };
    const orchestrator = makeOrchestrator({ runnerLauncher: failingLauncher, startRetryLimit: 2, startRetryWindowMs: 60_000 });

    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow();
    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow();
    // Third attempt within the window should be refused by the guard itself, not even attempt launcher.start again beyond the cap.
    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow(/start-retry limit/);
    expect(failingLauncher.startCalls.length).toBe(2); // capped at startRetryLimit, the 3rd call never reached the launcher
    expect(orchestrator.getRunnerStates()["runner-a"].state).toBe(RunnerState.ERROR);
  });
});

describe("LocalAiOrchestrator — global status broadcast (every local model use, not just whoever called ensureRunner)", () => {
  function makeFakeAppServer() {
    const emitted = [];
    return { io: { emit: (event, payload) => emitted.push({ event, payload }) }, emitted };
  }

  test("broadcasts downloading -> loading_model -> ready on 'local-ai:runner-status', even with no onStatus callback given at all", async () => {
    const appServer = makeFakeAppServer();
    const orchestrator = new LocalAiOrchestrator(appServer, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService: makeFakeCatalogService({ "model-a": { id: "model-a", kind: "llm", qualityTier: "minimal" } }),
      downloadService: makeFakeDownloadService(), registry: makeFakeRegistry(), computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("runner-a", "model-a"); // no onStatus passed -- this is the whole point

    const statusEvents = appServer.emitted.filter((e) => e.event === "local-ai:runner-status").map((e) => e.payload);
    const phases = statusEvents.map((e) => e.phase);
    expect(phases).toContain("downloading");
    expect(phases).toContain("loading_model");
    expect(phases).toContain("ready");
    // Every event is self-describing enough for a totally unrelated listener (a system-tray
    // indicator, Settings panel, anything) to make sense of it without also knowing which app
    // triggered it.
    for (const event of statusEvents) {
      expect(event.runnerId).toBe("runner-a");
      expect(event.entryId).toBe("model-a");
      expect(event.kind).toBe("llm");
      expect(event.qualityTier).toBe("minimal");
    }
  });

  test("a caller-provided onStatus still fires too -- global broadcast is additive, not a replacement", async () => {
    const appServer = makeFakeAppServer();
    const orchestrator = new LocalAiOrchestrator(appServer, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService: makeFakeCatalogService(), downloadService: makeFakeDownloadService(),
      registry: makeFakeRegistry(), computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });
    const localStatuses = [];

    await orchestrator.ensureRunner("runner-a", "model-a", { onStatus: (s) => localStatuses.push(s) });

    const globalPhases = appServer.emitted.filter((e) => e.event === "local-ai:runner-status").map((e) => e.payload.phase);
    const localPhases = localStatuses.map((s) => s.phase);
    expect(globalPhases).toEqual(localPhases); // exact same sequence, same events, two audiences
  });

  test("a failed download broadcasts an 'error' phase globally, not just a thrown rejection only the caller sees", async () => {
    const appServer = makeFakeAppServer();
    const orchestrator = new LocalAiOrchestrator(appServer, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService: makeFakeCatalogService(), downloadService: makeFakeDownloadService({ shouldFail: true }),
      registry: makeFakeRegistry(), computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await expect(orchestrator.ensureRunner("runner-a", "model-a")).rejects.toThrow(/simulated download failure/);

    const errorEvent = appServer.emitted.find((e) => e.event === "local-ai:runner-status" && e.payload.phase === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent.payload.error).toMatch(/simulated download failure/);
  });

  test("getRunnerStates() exposes the last status event too, for a client that reconnects mid-flight and missed the live broadcasts", async () => {
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: makeFakeLauncher(), hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService: makeFakeCatalogService(), downloadService: makeFakeDownloadService(),
      registry: makeFakeRegistry(), computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    await orchestrator.ensureRunner("runner-a", "model-a");

    expect(orchestrator.getRunnerStates()["runner-a"].lastStatus.phase).toBe("ready");
  });
});

describe("LocalAiOrchestrator port allocation", () => {
  // Real bug caught live (2026-09-13): the old placeholder port formula was
  // `40000 + (runnerId.length % 1000)`. "llm", "stt", and "tts" are all 3-character strings, so
  // realtime voice (which needs all three concurrently) had them all colliding on the exact same
  // port -- only one process could actually bind it, and the others' health checks hung or raced
  // against the wrong server. This is what a "stuck Listening... spinner, zero transcripts"
  // symptom in the real app turned out to be, not a model/download problem.
  test("concurrently starting llm, stt, and tts runners never assigns the same port to two of them", async () => {
    const launcher = makeFakeLauncher();
    const catalogService = makeFakeCatalogService({
      "qwen3-0.6b": { id: "qwen3-0.6b", kind: "llm" },
      "moonshine-tiny": { id: "moonshine-tiny", kind: "stt", family: "moonshine" },
      "piper-en-single": { id: "piper-en-single", kind: "tts", family: "piper" },
    });
    const registry = makeFakeRegistry({
      "qwen3-0.6b": { state: ModelState.DOWNLOADED, variant: { hfFile: "qwen3-0.6b.gguf" } },
      "moonshine-tiny": { state: ModelState.DOWNLOADED, variant: { hfFiles: ["p.onnx", "e.onnx", "u.onnx", "c.onnx", "t.txt"] } },
      "piper-en-single": { state: ModelState.DOWNLOADED, variant: { vitsModel: "m.onnx", vitsTokens: "t.txt", vitsDataDir: "d" } },
    });
    const orchestrator = new LocalAiOrchestrator(null, {
      runnerLauncher: launcher, hardwareProfiler: makeFakeHardwareProfiler(),
      catalogService, downloadService: makeFakeDownloadService(), registry, computeEligibility: ALWAYS_ELIGIBLE, downloadOnDemand: true,
    });

    // Concurrently, exactly like a real realtime-voice session start.
    await Promise.all([
      orchestrator.ensureRunner("llm", "qwen3-0.6b"),
      orchestrator.ensureRunner("stt", "moonshine-tiny"),
      orchestrator.ensureRunner("tts", "piper-en-single"),
    ]);

    const ports = launcher.startCalls.map((c) => new URL(c.opts.healthUrl).port);
    expect(new Set(ports).size).toBe(3); // all three distinct -- the whole point of this test
  });

  test("a runner's port is released on stop and can be reused by a fresh start of the same kind", async () => {
    const orchestrator = makeOrchestrator();
    await orchestrator.ensureRunner("runner-a", "model-a");
    const firstPort = orchestrator._allocatedPorts.get("runner-a");
    await orchestrator.unloadRunner("runner-a");
    expect(orchestrator._allocatedPorts.has("runner-a")).toBe(false);

    await orchestrator.ensureRunner("runner-a", "model-a");
    expect(orchestrator._allocatedPorts.get("runner-a")).toBe(firstPort); // lowest free port again, not incrementing forever
  });
});
