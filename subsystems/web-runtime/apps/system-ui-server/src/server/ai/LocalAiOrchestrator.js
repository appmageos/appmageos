// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalAiOrchestrator.js
//
// Phase 2 core (local-ai-engine-architecture.md §10): the ensureRunner() state machine that
// makes model load/unload/download-on-demand fully transparent to callers. Every
// LocalAIProvider method funnels through ensureRunner(); nothing above this ever sees
// "not loaded" as a concept.
//
// `runnerLauncher` is injected (real implementation: DefaultRunnerLauncher, below, shells out to
// `systemctl --user`/`systemd-run --user --scope` per §2 -- the resource ceiling lives on the
// runner's own transient scope, never on user-session-server@%i itself). Tests inject a fake.

import { speechBin, speechFolder, speechHealthy, speechSocket } from "./LocalSpeech.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { BaseClass, SharedStores, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ModelState } from "./LocalModelRegistry.js";
import { LocalModelCatalogService } from "./LocalModelCatalogService.js";

const execFileAsync = promisify(execFile);

export const RunnerState = Object.freeze({
  STOPPED: "stopped",
  STARTING: "starting",
  READY: "ready",
  STOPPING: "stopping",
  ERROR: "error",
});

const DEFAULT_START_RETRY_LIMIT = 2;
const DEFAULT_START_RETRY_WINDOW_MS = 60_000;
const PORT_RANGE_BASE = 40000; // see _allocatePort()'s own header comment for why this replaced a length-hash placeholder

// Real bug fixed here, called out directly by the user (2026-09-14): every runner -- a 60MB
// piper TTS model included -- was getting the SAME flat tier-wide `budget.cgroupMemMaxMb`
// ceiling (2560MB on T1) sized for the LLM. That made "how much memory would N concurrent
// runners need" look far worse than reality (3 x 2560MB = 7.68GB "needed" on a 7.1GB machine,
// when the real T1 default set -- qwen3-1.7b + moonshine-base + piper-en-single -- needs
// roughly 1.6GB combined) and is what drove the earlier (wrong) call to gate realtime voice
// behind a hardware tier at all. Fixed: each runner's ceiling now comes from its OWN catalog
// variant's `ramRequiredMB` (already tracked per-model in LocalModelCatalog.js, just never
// wired into the actual cgroup ceiling), not a one-size-fits-all tier constant.
// Exported: AIInferenceService.js's computeLocalBackendCapabilities() reuses these same two
// constants to estimate whether the default LLM+STT+TTS set fits in available memory at all
// (the real basis for whether to advertise realtime-voice capability), so that estimate can
// never silently drift out of sync with what this orchestrator will actually enforce at runtime.
export const RUNNER_MEMORY_SAFETY_MULTIPLIER = 1.5; // headroom for KV-cache/context buffers, ONNX runtime overhead, etc. -- real weight size is a floor, not the whole story.
const MIN_RUNNER_MEMORY_MB = 256;
// Fraction of currently-available RAM this orchestrator will let AI runners collectively claim
// -- the rest stays free for the OS, desktop shell, and whatever else the user is running.
// `ramAvailableMb` (LocalAiHardwareProfiler.js's mem.available_mb reading) is already what's
// left over AFTER everything currently running -- it is not total RAM -- so reserving another
// large slice on top of it is double-conservative; 0.75 still leaves a real quarter of it free.
// Tunable; not yet validated against a stress test (§13-worthy follow-up).
export const TOTAL_RUNNER_BUDGET_FRACTION = 0.75;

/**
 * Real production runner launcher (§2): one `appmage-ai-runner@<runnerId>` per model, started
 * via a per-model transient `systemd-run --user --scope -p MemoryMax=...` rather than a fixed
 * template unit, since the ceiling is dynamic per hardware tier/model (§10, resolved open
 * question -- decided over the alternative of a drop-in on user-session-server@%i itself).
 *
 * NOTE ON SCOPE: this class only shells out to systemd and returns a loopback host/port once the
 * runner's health endpoint responds. It does not itself vendor or invoke llama-server/
 * sherpa-onnx -- packaging those third-party runtime binaries into the OS image (mkosi.extra
 * build work, not application logic) is separate, larger scope not undertaken in this pass. This
 * launcher is real and correct for whatever ExecStart command it's given; wiring the actual
 * model-serving binaries into that command is tracked as follow-up work.
 */
export class DefaultRunnerLauncher {
  static environment(command, socket) {
    const extra = socket ? { XDG_RUNTIME_DIR: socket.slice(0, socket.lastIndexOf("/")) } : {};
    // Return large recognition buffers promptly and reuse one heap across synthesis workers.
    if (command[0] === speechBin && command[1] === "--mode") {
      if (command[2] === "stt" && command[3] === "--moonshine-dir") extra.MALLOC_MMAP_THRESHOLD_ = "4194304";
      if (command[2] === "tts" && command[3] === "--phonon-dir") extra.MALLOC_ARENA_MAX = "1";
    }
    return childEnvironment(extra);
  }

  async start(runnerId, { execCommand, memoryMaxMb, healthUrl, socket }) {
    const unitName = `appmage-ai-runner-${runnerId}`;
    // A transient scope survives a user-session-server restart even though the orchestrator's
    // OWN in-memory runner registry does not -- caught live (2026-09-13): every server restart
    // orphaned the previous session's still-running scope, and every start attempt after that
    // failed forever with "Unit ... was already loaded or has a fragment file" (systemd-run
    // refuses to reuse a live unit name), with the caller having no idea one already existed. A
    // stale unit here is never something to reuse blindly (its memory ceiling/exec command may
    // no longer match what THIS start wants), so it's stopped first -- best-effort, a genuinely
    // fresh runnerId has nothing to stop and this is a no-op.
    await execFileAsync("systemctl", ["--user", "stop", `${unitName}.scope`], { timeout: 5000 }).catch(() => {});
    // `systemd-run --scope` runs SYNCHRONOUSLY in the foreground by design (confirmed against
    // its own --help/man page) -- it does not return until the command it launched exits. Every
    // runner this orchestrator ever starts is a long-running daemon (llama-server,
    // local-speech-server) that never exits on its own, so `await execFileAsync("systemd-run",
    // [...])` never returned at all: this line hung forever, for every single runner start,
    // through the entire life of this class -- caught live (2026-09-13) only because a runner
    // that WAS healthy and serving on its port the whole time made it look like everything
    // downstream should have worked. The scope registers with systemd immediately regardless
    // (independent of the systemd-run CLI process's own foreground wait), so the fix is simply
    // not to await that wait: spawn it detached and unref'd, confirm the process itself actually
    // launched (the "spawn" event, not "exit"), then move straight to health-polling below.
    await new Promise((resolve, reject) => {
      const child = spawn("systemd-run", [
        "--user", "--scope", `--unit=${unitName}`,
        `-p`, `MemoryMax=${memoryMaxMb}M`,
        `-p`, `MemoryHigh=${Math.round(memoryMaxMb * 0.85)}M`,
        "--", ...execCommand,
      ], { env: DefaultRunnerLauncher.environment(execCommand, socket), stdio: "ignore", detached: true });
      child.once("spawn", () => { child.unref(); resolve(); });
      child.once("error", reject);
    });
    await this._waitForHealth(healthUrl, socket ? 8000 : 30000, socket ? 80 : 500, socket);
  }

  async _waitForHealth(healthUrl, timeoutMs = 30_000, intervalMs = 500, socket = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (socket ? await speechHealthy(socket) : (await fetch(healthUrl, { signal: AbortSignal.timeout(2000) })).ok) return;
      } catch { /* not up yet */ }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Runner ${healthUrl} did not become healthy within ${timeoutMs}ms`);
  }

  async stop(runnerId) {
    const unitName = `appmage-ai-runner-${runnerId}.scope`;
    await execFileAsync("systemctl", ["--user", "stop", unitName], { timeout: 5000 }).catch(() => {});
  }

  async isHealthy(runnerId, healthUrl) {
    try {
      const res = await fetch(healthUrl);
      return res.ok;
    } catch {
      return false;
    }
  }
}

export class LocalAiOrchestrator extends BaseClass {
  constructor(appServer, {
    runnerLauncher,
    hardwareProfiler,
    catalogService,
    downloadService,
    registry,
    computeEligibility = LocalModelCatalogService.computeEligibility,
    now = () => Date.now(),
    startRetryLimit = DEFAULT_START_RETRY_LIMIT,
    startRetryWindowMs = DEFAULT_START_RETRY_WINDOW_MS,
    // First-run spec §3: downloading a model is an explicit step in Settings › AI
    // Models (LocalModelsRpc.download), never a side effect of a message, a voice call or a
    // lookup. Off in the product; only tests of the download path turn it on.
    downloadOnDemand = false,
  }) {
    super(appServer);
    this.launcher = runnerLauncher;
    this.hardwareProfiler = hardwareProfiler;
    this.catalogService = catalogService;
    this.downloadService = downloadService;
    this.registry = registry;
    this.computeEligibility = computeEligibility;
    this._now = now;
    this._startRetryLimit = startRetryLimit;
    this._startRetryWindowMs = startRetryWindowMs;
    this.downloadOnDemand = downloadOnDemand === true;

    this._runners = new Map(); // runnerId -> { state, handle, lastUsedAt, evictionPriority, entryId, startAttempts: number[] }
    this._inFlight = new Map(); // runnerId -> Promise<handle>
    this._idleTimers = new Map(); // runnerId -> Timer
    // §10.8's own getRunnerStates() introspection, extended with the last global status event
    // (downloading %/loading_model/ready/error) each runner ever emitted -- so a client that
    // connects/reconnects mid-download (missed the live socket events) can still ask "what's
    // happening right now" instead of only ever seeing state flip straight to READY or ERROR.
    this._lastStatusByRunner = new Map(); // runnerId -> the last _emitStatus() event
    this._allocatedPorts = new Map(); // runnerId -> port, see _allocatePort()
  }

  _runnerRecord(runnerId) {
    if (!this._runners.has(runnerId)) {
      this._runners.set(runnerId, { state: RunnerState.STOPPED, handle: null, lastUsedAt: 0, evictionPriority: 0, entryId: null, startAttempts: [], memoryMb: 0 });
    }
    return this._runners.get(runnerId);
  }

  /** The actual per-runner cgroup ceiling: derived from THIS model's own catalog variant
   * (`ramRequiredMB`), not a flat tier-wide number -- see this file's own top-of-file comment
   * for why that distinction matters. `budget.cgroupMemMaxMb` is kept only as an upper sanity
   * cap (e.g. a corrupt/missing ramRequiredMB never lets a runner claim more than its tier's
   * own absolute ceiling). */
  _memoryCeilingMbFor(entryId, budget) {
    const variant = this.registry.getState(entryId)?.variant;
    const raw = variant?.ramRequiredMB;
    const estimated = Number.isFinite(raw) ? Math.ceil(raw * RUNNER_MEMORY_SAFETY_MULTIPLIER) : budget.cgroupMemMaxMb;
    return Math.min(Math.max(estimated, MIN_RUNNER_MEMORY_MB), budget.cgroupMemMaxMb);
  }

  getRunnerStates() {
    const out = {};
    for (const [id, record] of this._runners) {
      out[id] = { state: record.state, lastUsedAt: record.lastUsedAt, entryId: record.entryId, lastStatus: this._lastStatusByRunner.get(id) || null };
    }
    return out;
  }

  /**
   * The single choke point every LocalAIProvider method calls (§10.1). Walks
   * download-if-missing -> start-if-stopped -> ready, coalescing concurrent callers (§10.3),
   * evicting other runners under memory pressure if needed (§10.5), and applying the crash-loop
   * guard (§10.7). Resolves to a ready runner handle or throws only after recovery is exhausted.
   */
  async ensureRunner(runnerId, entryId, { evictionPriority = 0, onStatus = () => {} } = {}) {
    const existingInFlight = this._inFlight.get(runnerId);
    if (existingInFlight) return existingInFlight;

    const promise = this._ensureRunnerUnguarded(runnerId, entryId, { evictionPriority, onStatus })
      .finally(() => this._inFlight.delete(runnerId));
    this._inFlight.set(runnerId, promise);
    return promise;
  }

  /**
   * Every local model use goes through ensureRunner() no matter which app triggered it (Agent
   * app chat, avatar chat, realtime voice, a skill, embeddings, anything) -- this orchestrator is
   * the one real choke point. The per-call `onStatus` callback threaded through by a caller
   * (AIAgentService.converse's threadId-scoped `agent:model-status`, CustomRealtimeVoiceEngine's
   * per-session `model_status` event) only reaches THAT one caller's own UI, which is correct for
   * gating a specific chat bubble or voice status badge -- but it means nothing outside that one
   * caller ever learns a model is downloading/loading/failed at all. Per explicit direction:
   * download/start/failure status is global or it isn't real status -- a Settings panel, a
   * system-tray indicator, or a totally different feature calling into local-ai-engine later
   * should all be able to observe it, not just whichever app happened to pass an onStatus this
   * one time. So every status transition here is broadcast on the global "local-ai:runner-status"
   * socket event (not threadId-scoped) IN ADDITION TO the caller's own onStatus callback -- same
   * event shape, same moment, two audiences.
   */
  _emitStatus(runnerId, entryId, event) {
    this._lastStatusByRunner.set(runnerId, event);
    const entry = this.catalogService.getEntry(entryId);
    const globalEvent = { runnerId, entryId, kind: entry?.kind, qualityTier: entry?.qualityTier, ...event };
    this.appServer?.io?.emit("local-ai:runner-status", globalEvent);
    return globalEvent;
  }

  async _ensureRunnerUnguarded(runnerId, entryId, { evictionPriority, onStatus }) {
    const record = this._runnerRecord(runnerId);
    record.entryId = entryId;
    record.evictionPriority = evictionPriority;
    const emit = (event) => onStatus(this._emitStatus(runnerId, entryId, event));

    if (record.state === RunnerState.READY && record.handle?.socket) {
      // Speech runners own their idle exit. A cached record may outlive its socket.
      if (await speechHealthy(record.handle.socket)) {
        record.lastUsedAt = this._now();
        return record.handle;
      }
      record.state = RunnerState.STOPPED;
      record.handle = null;
    }
    if (record.state === RunnerState.READY && record.handle) {
      record.lastUsedAt = this._now();
      const profile = await this.hardwareProfiler.getProfile();
      this._resetIdleTimer(runnerId, profile.budget.idleUnloadSeconds);
      return record.handle;
    }

    try {
      // 1. Download if missing (§10.2) -- transparent, same DownloadManager flow as
      // manual/first-boot.
      let modelState = this.registry.getState(entryId);
      if (modelState.state === ModelState.NOT_DOWNLOADED) {
        // Root may have proven it, or another account installed it, since this session looked.
        await this.registry.reconcile();
        modelState = this.registry.getState(entryId);
      }
      if (modelState.state !== ModelState.DOWNLOADED && (!this.downloadOnDemand || this.catalogService.getEntry(entryId)?.bundled)) {
        // Not an engine error: the registry keeps the model's real state (not downloaded).
        throw Object.assign(new Error(`The on-device model '${entryId}' is not downloaded. Download it in Settings › AI Models.`), { code: "LOCAL_MODEL_NOT_DOWNLOADED", keepState: true });
      }
      if (modelState.state !== ModelState.DOWNLOADED) {
        this.registry.markDownloading(entryId);
        emit({ type: "status", phase: "downloading", percent: 0 });
        const entry = this.catalogService.getEntry(entryId);
        const profile = await this.hardwareProfiler.getProfile();
        const eligibility = this.computeEligibility(entry, profile);
        if (!eligibility.runnable) {
          this.registry.markError(entryId, eligibility.reason);
          throw new Error(`Model '${entryId}' is not eligible on this machine: ${eligibility.reason}`);
        }
        await this.downloadService.downloadEntry(entry, eligibility.variant, {
          onProgress: (p) => emit({ type: "status", phase: "downloading", percent: p.percent }),
        });
        this.registry.markDownloaded(entryId, eligibility.variant);
      }

      // 2. Evict under pressure before starting a new runner (§10.5).
      const kind = this.catalogService.getEntry(entryId)?.kind;
      if (kind === "stt" || kind === "tts") {
        for (const [id, other] of this._runners) {
          if (id !== runnerId && other.handle?.socket === speechSocket(kind)) await this._stopRunner(id);
        }
      }
      await this._evictIfNeeded(runnerId, entryId);

      // 3. Start (§10.1/§10.7 crash-loop guard).
      emit({ type: "status", phase: "loading_model", percent: null });
      record.state = RunnerState.STARTING;
      const handle = await this._startWithCrashGuard(runnerId, entryId);
      record.state = RunnerState.READY;
      record.handle = handle;
      record.lastUsedAt = this._now();
      const profile = await this.hardwareProfiler.getProfile();
      if (!handle.socket) this._resetIdleTimer(runnerId, profile.budget.idleUnloadSeconds);
      emit({ type: "status", phase: "ready", percent: 100 });
      return handle;
    } catch (error) {
      if (!this.catalogService.getEntry(entryId)?.bundled && !error?.keepState && this.registry.getState(entryId)?.state !== ModelState.ERROR) this.registry.markError(entryId, error.message);
      record.state = RunnerState.ERROR;
      emit({ type: "status", phase: "error", error: error.message });
      throw error;
    }
  }

  /** Real port allocation, replacing the `40000 + (runnerId.length % 1000)` placeholder --
   * caught live (2026-09-13): "llm", "stt", and "tts" are all 3-character strings, so every
   * realtime voice session (which needs all three concurrently) had them all colliding on the
   * exact same port. Only one could actually bind; the others' health checks then either hung
   * against a port nothing was listening on, or raced against a completely unrelated model's
   * server -- the voice UI's stuck "Listening..." spinner with zero transcripts was this bug,
   * not a model/download problem. Sticky per runnerId (reused across ensureRunner() calls while
   * the runner stays resident) and released in _stopRunner() so a restarted runner of the same
   * kind gets a free port rather than colliding with its own still-draining predecessor. */
  _allocatePort(runnerId) {
    const existing = this._allocatedPorts.get(runnerId);
    if (existing) return existing;
    const inUse = new Set(this._allocatedPorts.values());
    let port = PORT_RANGE_BASE;
    while (inUse.has(port)) port++;
    this._allocatedPorts.set(runnerId, port);
    return port;
  }

  async _startWithCrashGuard(runnerId, entryId) {
    const record = this._runnerRecord(runnerId);
    const cutoff = this._now() - this._startRetryWindowMs;
    record.startAttempts = record.startAttempts.filter((t) => t > cutoff);
    if (record.startAttempts.length >= this._startRetryLimit) {
      throw new Error(`Runner '${runnerId}' hit its start-retry limit (${this._startRetryLimit} within ${this._startRetryWindowMs}ms) -- refusing to crash-loop.`);
    }
    record.startAttempts.push(this._now());

    const profile = await this.hardwareProfiler.getProfile();
    const budget = profile.budget;
    const memoryMb = this._memoryCeilingMbFor(entryId, budget);
    record.memoryMb = memoryMb;
    const kind = this.catalogService.getEntry(entryId)?.kind;
    const socket = kind === "stt" || kind === "tts" ? speechSocket(kind) : null;
    // Keep the launcher's unique health identifiers for all runners. Speech
    // never binds this port and health polling uses only its private socket.
    const port = this._allocatePort(runnerId);
    const healthUrl = `http://127.0.0.1:${port}/health`;
    await this.launcher.start(runnerId, {
      execCommand: this._execCommandFor(entryId, port, budget),
      memoryMaxMb: memoryMb, socket,
      healthUrl,
    });
    return socket ? { socket } : { host: "127.0.0.1", port };
  }

  /**
   * Live-verified command construction against a real llama-server (b10930, 2026-09-13, on a
   * test laptop): binary path, model path convention, and flags below are the exact ones
   * confirmed working end-to-end (model load, /health, /v1/chat/completions) -- not a guess.
   * `--n-gpu-layers 0` for CPU-only tiers is deliberate: Vulkan offload did not actually engage
   * on the test laptop test despite the reported ICD presence (§13-worthy open finding, GPU-vram
   * detection says "available" but the runtime didn't use it) -- CPU-only is what was proven to
   * work, so that's what a T0/T1 tier gets until that gap is chased down.
   *
   * STT/TTS launch `appmage-local-speech-server` (subsystems/web-runtime/local-speech-server), a
   * real Rust binary using the same sherpa-onnx crate wakeword-server already proves works in
   * this OS -- built and unit-tested this pass, but NOT yet live-run against real downloaded
   * model files (that's the test-machine verification step this is headed for next). File-path
   * assumptions (moonshine's flat per-file layout, piper's archive-extracted directory layout)
   * are documented next to their catalog entries in LocalModelCatalog.js, flagged there as the
   * specific things to confirm on that first live run.
   */
  _execCommandFor(entryId, port, budget) {
    const entry = this.catalogService.getEntry(entryId);
    // Baked into the image at build time (scripts/fetch-llama-server.sh /
    // scripts/fetch-local-speech-server.sh, wired into build-os.sh) -- NOT under /var, which is
    // reserved for the mutable, per-machine-downloaded model *files*. The live test laptop test
    // (2026-09-13) placed the llama-server binary under /var/lib/appmage/bin/llama/ only as a
    // workaround for that specific machine's nearly-full root partition; this is the correct
    // path for a real build.
    const LLAMA_SERVER_BIN = "/usr/lib/appmage/llama/llama-server";
    const speech = [speechBin, "--mode", entry?.kind];
    const variant = this.registry.getState(entryId).variant;
    const entryDir = entry?.bundled ? speechFolder(entryId) : new SharedStores().modelFolder(String(entry?.kind), entryId);

    if (entry?.kind === "llm" || entry?.kind === "embed") {
      const fileName = variant?.hfFile || variant?.hfFiles?.[0];
      const cmd = [
        LLAMA_SERVER_BIN,
        "--model", `${entryDir}/${fileName}`,
        "--host", "127.0.0.1",
        "--port", String(port),
        "--ctx-size", String(budget.maxNCtx),
        "--n-gpu-layers", String(budget.preferredGpuLayers),
        "--no-webui",
      ];
      if (entry.kind === "embed") cmd.push("--embeddings");
      return cmd;
    }

    if (entry?.family === "moonshine-streaming") return [...speech, "--moonshine-dir", entryDir, "--threads", "2"];
    if (entry?.family === "phonon") return [...speech, "--phonon-dir", entryDir, "--threads", "2"];
    if (entry?.kind === "stt") {
      if (entry.family !== "moonshine") {
        throw new Error(`LocalAiOrchestrator: STT family '${entry.family}' has no runner command wired yet (only moonshine).`);
      }
      const [preprocessor, encoder, uncachedDecoder, cachedDecoder, tokens] = variant.hfFiles;
      return [
        ...speech,
        "--preprocessor", `${entryDir}/${preprocessor}`,
        "--encoder", `${entryDir}/${encoder}`,
        "--uncached-decoder", `${entryDir}/${uncachedDecoder}`,
        "--cached-decoder", `${entryDir}/${cachedDecoder}`,
        "--tokens", `${entryDir}/${tokens}`,
      ];
    }

    if (entry?.kind === "tts") {
      const extractedDir = variant.archive ? `${entryDir}/${variant.archiveDir}` : entryDir;
      if (entry.family === "kokoro") return [...speech, "--kokoro-dir", extractedDir];
      if (entry.family !== "piper") {
        throw new Error(`LocalAiOrchestrator: TTS family '${entry.family}' has no runner command wired yet (only piper and kokoro).`);
      }
      return [
        ...speech,
        "--vits-model", `${extractedDir}/${variant.vitsModel}`,
        "--vits-tokens", `${extractedDir}/${variant.vitsTokens}`,
        "--vits-data-dir", `${extractedDir}/${variant.vitsDataDir}`,
      ];
    }

    throw new Error(`LocalAiOrchestrator: no runner command for entry kind '${entry?.kind}'`);
  }

  /**
   * §10.5: before starting a NEW runner, evict resident runners under real memory pressure --
   * a byte-level budget check against `hardwareProfiler`'s actual available-RAM reading
   * (`ramAvailableMb`), not a flat tier-scaled runner-COUNT cap. The old count-based version
   * (`parallelSlots >= 2 ? 3 : 1`) is exactly what drove the earlier wrong call to gate realtime
   * voice behind a hardware tier at all: it capped T0/T1 at 1 resident runner regardless of
   * whether the actual models in play (a 60MB piper TTS model, say) would trivially fit
   * alongside the others. Now: sum each resident runner's OWN _memoryCeilingMbFor() ceiling
   * (not a flat number), add the prospective new runner's, and evict the lowest-priority /
   * oldest-used runners one at a time only until the total actually fits within
   * `ramAvailableMb * TOTAL_RUNNER_BUDGET_FRACTION`. If nothing is left to evict and it still
   * doesn't fit, this throws -- a genuine "this machine doesn't have room for this model"
   * case, not a false alarm from comparing worst-case ceilings that were never realistic.
   */
  async _evictIfNeeded(newRunnerId, newEntryId) {
    const profile = await this.hardwareProfiler.getProfile();
    const totalBudgetMb = (profile.ramAvailableMb ?? profile.budget.cgroupMemMaxMb) * TOTAL_RUNNER_BUDGET_FRACTION;
    const newRunnerMb = this._memoryCeilingMbFor(newEntryId, profile.budget);

    const readyRunners = () => [...this._runners.entries()].filter(([id, r]) => id !== newRunnerId && r.state === RunnerState.READY);
    let currentTotalMb = newRunnerMb + readyRunners().reduce((sum, [, r]) => sum + (r.memoryMb || 0), 0);

    while (currentTotalMb > totalBudgetMb) {
      const candidates = readyRunners();
      if (candidates.length === 0) {
        throw new Error(`LocalAiOrchestrator: '${newEntryId}' needs ~${newRunnerMb}MB but only ~${Math.round(totalBudgetMb)}MB is available for AI runners on this machine, and nothing else is resident to evict.`);
      }
      const [victimId, victim] = candidates.sort(([, a], [, b]) => {
        if (a.evictionPriority !== b.evictionPriority) return a.evictionPriority - b.evictionPriority;
        return a.lastUsedAt - b.lastUsedAt;
      })[0];
      await this._stopRunner(victimId);
      currentTotalMb -= (victim.memoryMb || 0);
    }
  }

  _resetIdleTimer(runnerId, idleSeconds = 300) {
    const existing = this._idleTimers.get(runnerId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => this._stopRunner(runnerId).catch(() => {}), idleSeconds * 1000);
    if (typeof timer.unref === "function") timer.unref();
    this._idleTimers.set(runnerId, timer);
  }

  async _stopRunner(runnerId) {
    const record = this._runnerRecord(runnerId);
    if (record.state !== RunnerState.READY) return;
    record.state = RunnerState.STOPPING;
    await this.launcher.stop(runnerId);
    record.state = RunnerState.STOPPED;
    record.handle = null;
    const timer = this._idleTimers.get(runnerId);
    if (timer) clearTimeout(timer);
    this._idleTimers.delete(runnerId);
    this._allocatedPorts.delete(runnerId);
  }

  /** Explicit unload, e.g. from a Settings "stop this model now" action -- not just the idle path. */
  async unloadRunner(runnerId) {
    await this._stopRunner(runnerId);
  }
}
