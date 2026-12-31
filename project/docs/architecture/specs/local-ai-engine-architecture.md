---
title: AppMageOS Local AI Engine Architecture
description: Frozen local inference architecture and phased hardware-aware integration requirements, with implementation gaps tracked separately.
guide: architecture
version: 0.2.0
last_updated: 2026-12-28
maturity: preview
document_stage: frozen-specification
---

# AppMageOS Local AI Engine — Architecture Specification (FROZEN)

Status: **frozen 2026-09-12 — implementation in progress (Phase 0).** Open items in §13 are
tracked follow-ups, not blockers to starting. Based on:
- Appbuilder's `AIGateway` (standalone) + its `AIGatewayServer` embedding, analyzed in-repo.
- AppMageOS's existing `AIBackendManager` / `AICapabilities` / `UserAiSettingsStore` / `TaskRunnerService` / `platform-capabilities` (Rust) code, read directly.
- `project/docs/architecture/research/` model-landscape research, Sept 2026
  (`project/docs/research_local_ai_2026.md` — move into `research/` once this spec is accepted).

This document proposes a **local AI engine** for AppMageOS: local LLM/STT/TTS (and optionally
image) inference that works out of the box, is hardware-aware, never OOMs the desktop, downloads
models transparently on first use, stores them once per machine (not per user), and plugs into the
AI agent exactly the way a cloud provider does today.

---

## 0. What already exists (verified in-repo, don't rebuild)

| Piece | File | Role for this spec |
|---|---|---|
| `AIBackendManager` | `subsystems/web-runtime/apps/system-ui-server/src/server/ai/AIBackendManager.js` | Already has `registerLocalBackend({id, name, providerId, capabilities, models, handler})` — this is the exact seam a local engine plugs into. `handler` must implement `chat/streamChat/analyzeImage/createEmbeddings/synthesizeSpeech/transcribeAudio`. `resolveBackend()` already does fixed/auto routing per activity and already prefers a healthy backend regardless of cloud vs. local. **No changes needed here** — we register one local backend at boot. |
| `AICapabilities.js` | same dir | `AI_CAPABILITIES`, `AI_ACTIVITIES`, `PROVIDER_CAPABILITY_MAP`, `DEFAULT_MODELS_PER_PROVIDER` — add a `local` provider entry here. |
| `UserAiSettingsStore` | same dir | Per-user (`~/.config/appmage/ai/settings.json`) + device-level (`/var/lib/appmage/ai-agent/settings.json`) settings, `routing` map per activity (`mode: auto|fixed`, `backendId`, `model`). Already supports a local backend id in `routing[activity].backendId` with zero changes. |
| `DownloadManager` (`org.appmage.Root1`) | `mkosi.extra/usr/lib/appmage/appmage_dbus_server/download_manager.py` | **The real, already-implemented, reusable system download subsystem** — job lifecycle, provider abstraction (http today, torrent/aria2/OCI/S3 planned), destination-class-constrained targets, atomic durable job records, transient `appmage-download-worker@<jobId>` transfer units. Its own design doc explicitly names "AI model downloads" as an intended consumer. **Model downloads must route through this, not a bespoke downloader** — see §5 (corrects the first draft, which had planned to port Appbuilder's `Downloader.js`). |
| `TaskRunnerService` | `.../server/services/TaskRunnerService.js` | The broader user-visible long-running-task UI layer (App Center already uses `runDownloadTask`); a possible future *consumer* of `DownloadManager` job state rather than a download mechanism in its own right — not where AI model downloads should be implemented. |
| `platform-capabilities` (Rust) | `subsystems/platform-capabilities/src/main.rs` | Currently emits a versioned capability snapshot (`cpu.avx2`, DRM render-node class, container/host classification) to a file. **Extend, don't replace**: add RAM/VRAM/GPU-vendor leaves to the same snapshot format so the AI engine (and anything else) can read one canonical hardware-facts file instead of re-detecting. |
| `AgentToolLoop` / `AgentToolRegistry` / tool exclusion list | `.../server/ai/tools/*` | Unaffected — the agent already talks to *a* backend via `AIBackendManager`; it doesn't know or care whether that backend is cloud or local. |

## 1. What Appbuilder's `AIGateway` gets right vs. what's missing

Confirmed by direct source read (full findings in the research-report artifact of this
session; keeping this doc self-contained with the load-bearing bits only):

**Reusable patterns:**
- Flat, type-partitioned model catalog (`llm`/`embed` = single GGUF file entries; `stt`/`tts` =
  directory-of-files entries) with `hfRepo`/`hfFiles`, `ramRequiredMB`, `rtf` metadata.
- `ModelRegistry` reconciling on-disk truth over persisted state at every boot (catches manual
  file placement, crashed downloads, deletions) — **directly portable design**.
- `Downloader`: atomic `.tmp` → `rename()`, per-file-set progress events throttled to
  percent-change/1s, idempotent per model key, skip-if-present. **Directly portable design.**
- Flat **shared** `models/` directory, not per-user — already matches the AppMageOS ask.
- `llama-server` (llama.cpp) + `sherpa-onnx` (Python) as the two inference backends underneath —
  validates the runtime choice research also converged on.

**Explicitly confirmed gaps (i.e., new work for AppMageOS, not portable):**
- **No hardware profiling anywhere.** `ramRequiredMB` is catalog metadata only; nothing reads
  `/proc/meminfo`, queries VRAM, or refuses to enable a model that won't fit. `--n-gpu-layers`
  defaults to `0` always. This is the core requirement and must be built fresh.
- **No quality-tier field.** Only a boolean `default: true/false` (suggested pick) and a free-text
  `notes` string — no machine-readable "this is a low-quality model" signal.
- **Single shared admin secret, no per-user model.** Everyone with the admin secret controls every
  model for the whole node; there's no concept of "any signed-in user can *run* inference, only an
  admin can install/remove models," which is exactly the split AppMageOS wants.
- **No GPU auto-detection.** GPU offload is a hand-set `--n-gpu-layers` per model in `.env`.

## 2. Component architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│ subsystems/platform-capabilities (Rust, existing binary, extended)       │
│  → adds ram.available_mb, gpu.vendor[], gpu.vram_mb[], gpu.vulkan       │
│  → snapshot file: /run/appmage/platform-capabilities.json (versioned)   │
└───────────────────────────────┬───────────────────────────────────────┘
                                 │ read at boot + on udev GPU/mem hotplug event
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LocalAiHardwareProfiler (new, Node, system-ui-server)                   │
│  → derives Tier (T0–T4) from the snapshot                               │
│  → exposes getTier(), getBudget() (cgroup mem ceiling, max n_ctx, etc.) │
└───────────────────────────────┬───────────────────────────────────────┘
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LocalModelCatalogService (new)                                          │
│  → catalog.json synced from osPortal (cached locally, versioned)       │
│  → per-entry: id, kind, family, quant variants[], qualityTier,          │
│    ramRequiredMB/vramRequiredMB per variant, hfRepo/files, license      │
│  → computeEligibility(entry, tier/budget) → runnable | blocked (why)   │
│  → computeDefaultSet(tier) → { llm, stt, tts } picks for first-run      │
└───────────────────────────────┬───────────────────────────────────────┘
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LocalModelCatalogService's download path (NOT a bespoke downloader —   │
│ see §5, corrected from the first draft)                                 │
│  → calls org.appmage.Root1 DownloadManager.create() over D-Bus, one     │
│    job per file, destinationClass: "ai-model-artifact" (new)           │
│  → real transfer runs in a transient appmage-download-worker@<jobId>   │
│    (already exists — not new work)                                    │
│  → on success: verify hash, move from cache into shared                │
│    /var/lib/appmage/ai-models/{llm,stt,tts,embed}/...                 │
│  → ModelRegistry-style disk-reconciliation at orchestrator boot        │
└───────────────────────────────┬───────────────────────────────────────┘
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LocalAiOrchestrator — module INSIDE user-session-server@%i (no new     │
│ daemon; runs where §2 requires: per-user, User=%i, already un-elevated)│
│  → does NOT fork/exec model processes as its own direct children —    │
│    it *triggers* each one as its own systemd --user unit, mirroring   │
│    DownloadManager's `appmage-download-worker@<jobId>` pattern (§5)   │
│  → `systemctl --user start appmage-ai-runner@<runnerId>` per active   │
│    model, where <runnerId> encodes {kind, modelId} — one llama-server │
│    runner (LLM/embed), one sherpa-onnx STT runner, one sherpa-onnx    │
│    TTS runner, started/stopped independently                          │
│  → resource ceiling lives ON THE RUNNER UNIT, not on                  │
│    user-session-server@%i itself (per review: "resource ceiling is    │
│    on the model runner") — via `systemd-run --user --scope            │
│    -p MemoryMax=<computed> -p MemoryHigh=<computed>` at start time,   │
│    since the ceiling is dynamic per hardware tier/model rather than a │
│    fixed value like the download worker's static 1G                  │
│  → idle-unload = `systemctl --user stop appmage-ai-runner@<runnerId>` │
│    after inactivity; pre-flight fit-check before every start          │
│  → each runner exposes an OpenAI-compatible HTTP surface on a         │
│    per-runner loopback port/socket under the session's runtime dir    │
│    (`$XDG_RUNTIME_DIR/appmage/ai/<runnerId>.sock`), not a new          │
│    system-wide port                                                    │
└───────────────────────────────┬───────────────────────────────────────┘
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LocalAIProvider (new, system-ui-server) — implements the              │
│ AIBackendManager handler contract                                      │
│  → registered via AIBackendManager.registerLocalBackend() at boot      │
│  → calls into LocalAiOrchestrator over the existing system-ui-server  │
│    ↔ user-session-server channel (same one AIBackendManager's         │
│    BaseClass import already crosses) — no new IPC mechanism           │
│  → chat/streamChat → POST /v1/chat/completions on the orchestrator    │
│  → transcribeAudio/startLiveTranscription → sherpa-onnx (Moonshine)   │
│    STT runner, WS/HTTP, native streaming + VAD events                 │
│  → synthesizeSpeech → sherpa-onnx (Kokoro/Piper) TTS runner, HTTP      │
│  → createEmbeddings → llama-server --embeddings                       │
└─────────────────────────────────────────────────────────────────────────┘
```

**Why not a new system-wide service (resolved, was an open question):** `user-session-server@%i`
already runs as `User=%i` — the real, unprivileged, logged-in user — with its own systemd unit,
its own XDG dirs, and its own lifecycle tied to the user's session (starts/stops with login,
already has `ProtectControlGroups=`/sandboxing tuned). That's precisely the privilege shape this
spec needs ("no admin privilege to run models, same as agent and others"). Standing up a second,
system-wide daemon would duplicate that lifecycle management, add a new attack surface/IPC
channel, and cut against "lean and mean." Orchestrating model child processes from inside the
per-user session server that already exists is strictly less new surface for the same result.
Model *files* stay shared/root-owned/read-only (§2); only the *process* that mmaps and serves
them is per-user, which is exactly the required split.

Per-user vs. shared split (a requirement, **corrected in §5** against the real
`DownloadManager`'s actual polkit policy rather than an assumed admin gate):
- **Model *files*** live once, shared, root-owned, read-only to users:
  `/var/lib/appmage/ai-models/{llm,embed,stt,tts}/...` (mirrors the existing
  `/var/lib/appmage/ai-agent/` convention already used by `UserAiSettingsStore`).
- **Adding a model** goes through the real `DownloadManager` (`org.appmage.Root1`, §5) under
  `org.appmage.download.create`: any signed-in person, no password. **Removing** one is for the
  account that added it or an administrator (`SharedModelRemove`), because everyone uses it.
- **Model *instantiation/inference*** (spawning/using an already-downloaded model) needs no
  elevation either — it's orchestrated from the user's own already-running, unprivileged
  `user-session-server@%i` (§2), which only ever reads the shared read-only model directory.

## 3. Hardware tiering

Extends `platform-capabilities`'s existing versioned-snapshot pattern (`cpu.avx2`, DRM class,
container classification) with new leaves rather than a separate mechanism:

```jsonc
// /run/appmage/platform-capabilities.json (extended)
{
  "generation": 7,
  "leaves": {
    "cpu.avx2": { "state": "available", "reason": "kernel-flag" },
    "cpu.cores": { "state": "available", "reason": "8" },
    "mem.available_mb": { "state": "available", "reason": "24576" },
    "gpu.0.vendor": { "state": "available", "reason": "nvidia" },      // 0x10de/0x1002/0x8086
    "gpu.0.vram_mb": { "state": "available", "reason": "8192" },
    "gpu.0.vulkan": { "state": "available", "reason": "yes" },
    "drm.render_node": { "state": "available", "reason": "card-and-render" }
  }
}
```

Detection order (per research): sysfs vendor ID (`/sys/class/drm/*/device/vendor`) for
vendor-neutral presence, then Vulkan device enumeration for a vendor-neutral VRAM figure
(works for NVIDIA/AMD/Intel without vendor SDKs), falling back to `nvidia-smi`/`rocm-smi` only
when installed for a more precise number. RAM via `/proc/meminfo` `MemAvailable` (not
`MemTotal`).

**Sub-1B viability for OS/desktop control (added after review):** Qwen3 ships a published **0.6B**
variant — same Apache-2.0 family as every other tier, so T0 doesn't need a different license/
prompt-template story. Sub-1B models are genuinely weak at *open-ended* tool-calling, but
AppMageOS's agent has a **bounded, known tool schema** (`run_shell_command`, `os_rpc_call`,
`avatar_control`, file ops, etc. — see `tools-and-permissions.md`), not general-purpose tool
discovery. The concrete technique that makes a tiny model viable here: **grammar-constrained
decoding** — llama-server already supports GBNF/JSON-schema-forced output (the existing
`AppMageGatewayProvider._sanitizeSchemaForLlama()` adapter code already round-trips tool schemas
through this path), so the decoder is structurally prevented from emitting invalid JSON or a
non-existent tool name regardless of model size. This converts "is the model smart enough to
free-form call tools" into "is the model smart enough to pick the right *one* of N known tools
and fill valid arguments" — a much easier bar for a 0.6B model to clear. Build this in as a
first-class technique for T0/T1, not just a hope that the small model behaves.

**Hard constraint driving T0 (added after review):** AppMageOS's own `/try` infra baseline
(desktop shell + wakeword activation + avatar, no agent) already runs at **~2.2GB**, on a
**4GB-RAM floor machine** (stretch target 5-6GB), and still needs headroom to launch a couple of
ordinary apps. That leaves roughly **~1–1.3GB total** for the *entire* resident LLM+STT+TTS
footprint at the true floor — ruling out the 2-3GB-class models (SmolLM3-3B, Phi-4-mini,
Whisper-small, and Kokoro's reported footprint) as T0 defaults. T0 must use the smallest
Qwen3 variant that still does usable tool-calling, the smallest Whisper size, and Piper (tens of
MB, not Kokoro) — see the two lowest tiers below. This is why the tier list is now six rows
instead of five, and why T0/T1 boundaries moved up from the original research draft.

| Tier | Definition | LLM default | STT default | TTS default | Embed default | Image gen | Target combined AI footprint |
|---|---|---|---|---|---|---|---|
| **T0 — Ultra-lean (the `/try` floor)** | No dGPU, ~4GB RAM total | **Qwen3-0.6B-Instruct**, Q4_K_M, grammar-constrained | **Moonshine tiny** (via sherpa-onnx, streaming+VAD) | **Piper**, public-domain voice (`piper-en-ljspeech`) | **all-MiniLM-L6-v2** (~22M, MIT) | Off | **~1–1.3GB** resident, aggressive idle-unload if still tight |
| **T1 — CPU-capable stretch** | No dGPU, 5–8GB RAM | **Qwen3-1.7B-Instruct**, Q4_K_M | Moonshine base (streaming+VAD) | Piper, same voice | all-MiniLM-L6-v2 or bge-small-en-v1.5 | Off | ~1.5–2GB |
| **T2 — CPU-generous / entry GPU** | 8–16GB RAM *or* 4–8GB VRAM (incl. AMD/Intel via Vulkan) | Qwen3-4B (CPU) or Qwen3-8B (GPU-offloaded), Q4_K_M | Moonshine base/medium-streaming | Piper, same voice (Kokoro-82M optional) | bge-small/base-en-v1.5 | Off / SD1.5 opt-in | ~3–5GB |
| **T3 — Mid GPU** | 8–16GB VRAM | Qwen3-14B, Q4_K_M/Q5_K_M | Moonshine medium-streaming | Piper, same voice (Kokoro-82M optional) | bge-base-en-v1.5 or mxbai-embed-large | SDXL-Turbo opt-in | budget-driven, GPU-resident |
| **T4 — High GPU** | 16GB+ VRAM | Qwen3-32B (or MoE), Q4–Q6 | Moonshine medium-streaming (or sherpa-onnx streaming Zipformer for max accuracy) | Piper, same voice (Kokoro-82M optional) / Qwen3-TTS or Orpheus-TTS (cloning/expressive, opt-in) | mxbai-embed-large | SDXL/FLUX.1-schnell opt-in | budget-driven, GPU-resident |

**Embedding model added to the default set** (was previously catalog-schema-only, not part of
`computeDefaultSet(tier)` — corrected per review: "we need by default a tts, stt, llm and an
embedding model"). **all-MiniLM-L6-v2** (22M params, MIT, ~90MB fp32 / ~25MB quantized) is the
standard tiny-embedding pick for T0/T1 — used everywhere as the default lightweight sentence
embedding model; scales to **bge-small/base/large-en-v1.5** (MIT) or **mxbai-embed-large**
(matching Appbuilder's own reference default, Apache 2.0) as headroom increases. This feeds
memory/RAG features and the agent's own semantic search, not just chat.

**STT changed from the first draft (whisper.cpp → Moonshine/sherpa-onnx) after a targeted
follow-up research pass, per explicit review feedback that batch-style STT is "useless" for this
use case:** Whisper is architecturally a batch/offline model bolted into pseudo-streaming via
chunking. **Moonshine** (Useful Sensors, MIT license) is purpose-built for streaming — bounded
latency via sliding-window attention — and its ~245M "medium streaming" variant reportedly
matches Whisper-large-v3 accuracy at ~1/6 the size; smaller tiny/base variants exist for T0/T1.
Crucially, it runs on **sherpa-onnx** — the same runtime the Appbuilder reference implementation
already uses for STT/TTS — which ships a **first-class integrated streaming-ASR + VAD pipeline**
(continuous audio in, incremental partial/final transcripts out, server-side utterance-boundary
detection), the same shape as the Deepgram adapter's live-transcription contract
(`AppMageGatewayProvider.startLiveTranscription` / `onTranscript`/`vad_stop` events) that
`AIBackendManager`'s STT-realtime capability already expects. This is a **net simplification**,
not an added runtime: STT and TTS both end up on one sherpa-onnx-based runner type (swap the
acoustic model from Whisper to Moonshine, keep Kokoro/Piper as-is for TTS on the same runtime),
rather than a separate whisper.cpp binary as the first draft proposed. **NVIDIA Parakeet/Nemotron
streaming** models were also real and viable but NeMo-native (a second runtime) — not adopted, to
keep one STT/TTS runtime family. **Kyutai Moshi/Mimi** (full-duplex speech-to-speech) is real but
architecturally replaces the whole STT+LLM+TTS pipeline with one model — too large a scope change
for this spec; worth a future dedicated spec, not a same-generation swap-in.

**LLM memory-compression watch item (Google's technique, addressed per review):**
**TurboQuant** (Google DeepMind/Research, ICLR 2026, arXiv:2504.19874) is real, peer-reviewed
KV-cache compression (16-bit → ~3-bit/element, ~6x memory reduction, near-lossless) — this is
almost certainly what "Google's new memory compression technique" refers to. It is **not yet
adoptable**: the llama.cpp PR adding the required cache types (`TBQ3_0`/`TBQ4_0`, `ggml-org/
llama.cpp` #21089) is open but **unmerged** as of the research cutoff, with no tagged release
support. **Verdict: watch item, not a Phase-2 dependency** — llama.cpp's KV-cache backend is
pluggable, so if/when #21089 merges into a tagged release, it's a drop-in upgrade (same GGUF
models, same runtime, just a `--cache-type-k/v` flag change) that would meaningfully raise every
tier's effective context-length-per-GB — track it, don't block on it. **Google's Titans
architecture** and **DMC (Dynamic Memory Compression)** were also checked and are **not
applicable**: Titans is a from-scratch training architecture with no open-weight/llama.cpp-runnable
release, and DMC requires continued pretraining of the base model — neither integrates into a
stock Qwen3 GGUF pipeline.

Notes:
- Qwen3's published size ladder (0.6B/1.7B/4B/8B/14B/30B-A3B-MoE/32B) is exactly granular enough
  to give T0/T1 real floor options while staying one family end-to-end — confirm exact 2026
  release naming/license at implementation time per §13.
- **The default voice is a public-domain Piper voice at every tier.** `piper-en-ljspeech` was trained on the LJ
  Speech recordings, `piper-en-norman` (a man's voice, optional) on LibriVox recordings. Kokoro-82M is optional and
  offered only as the converted package that our speech server can run.
- **Retired models.** `retired: { replacedBy }` in the catalogue takes a model out of the offer: it is no default, it is
  neither listed nor downloaded any more. A computer that has it goes on using it, nothing deletes it, and Settings
  says which default follows it. The first retired one is `piper-en-single`, whose recordings may only be used for
  research.
- Image generation is **opt-in plumbing only** at every tier (per review decision): catalog
  entries and a runtime child-process type exist, eligibility-gated same as everything else, but
  it is **never** part of the auto-downloaded default set — a user must explicitly enable it.

Rules:
- Tier = `max(GPU-derived capability, RAM-derived capability)` — a weak iGPU with 32GB RAM lands
  in T1, never gets force-promoted into a GPU tier it can't use.
- Re-evaluate at boot and on GPU/RAM hotplug (udev), not just at install time; manual override
  available in Settings for power users.
- Cap each model process's cgroup at ~60-70% of `mem.available_mb` (or VRAM equivalent), never
  100%, so the desktop compositor isn't starved.
- One model family (Qwen3) across T1–T4 to keep prompt-template/tool-schema code single-branch;
  Gemma3/Phi-4-mini only appear at T0 where Qwen3 doesn't have a small-enough variant.

## 4. Model catalog & osPortal sync

- Catalog schema (per entry), extending the Appbuilder shape with the two missing required
  fields (hardware fit + quality tier):

```jsonc
{
  "id": "qwen3-8b",
  "kind": "llm",                     // llm | embed | stt | tts | image
  "family": "qwen3",
  "license": "apache-2.0",
  "qualityTier": "standard",         // "minimal" | "standard" | "premium" — drives the
                                      // "your model is low-quality, connect a better one" UX
  "variants": [
    { "quant": "Q4_K_M", "ramRequiredMB": 6200, "vramRequiredMB": 5800,
      "hfRepo": "...", "hfFile": "qwen3-8b-q4_k_m.gguf" },
    { "quant": "Q5_K_M", "ramRequiredMB": 7400, "vramRequiredMB": 7000, "hfRepo": "...", "hfFile": "..." }
  ],
  "capabilities": ["chat", "tool-agent"],
  "contextMax": 131072,
  "notes": "Default LLM for T2/T3 tiers."
}
```

- **Rights.** Nobody gets a model with a limit on commercial use without choosing it. `ModelRights.js` records for
  every catalogue model, and for every model inside the image: its licence, what it was trained on, a link to where
  the publisher states each, and any limit. `scripts/check-model-rights.mjs` (image build and `just sync`) fails when
  a default or built-in model has a licence that limits commercial use, was trained on research-only data whose
  publisher doesn't exempt models, or has no source link. "Not published in detail" is recorded and shown, and doesn't
  fail. Exceptions are named in the script, each with what ends it.
- A model with a limit may be a choice: Settings › AI Models says the limit in its row, before the download, and lists
  the licences, training data and credits of all models. The image's
  `/usr/share/licenses/appmage-ai-models/NOTICE.txt` is made from the same record. The weekly source check opens every
  link.
- The catalog file itself is fetched/cached the same way the app/package catalog already comes
  from osPortal (`project/docs/architecture/specs/osportal-operator-interface-and-try-infrastructure.md`
  §`/operator/catalog` — reuse that sync/versioning mechanism rather than inventing a second one);
  ships with a **bundled fallback copy** in the image so first boot works fully offline for the
  tier-default set (models still need network to download, but eligibility/tiering never blocks
  on osPortal being reachable).
- `computeEligibility(entry, hwBudget)` returns `runnable | blocked` + a human reason
  ("needs 8GB VRAM, this machine has 4GB") — this is what disables the Download button in the UI
  rather than letting a user queue a download that will never run.

## 5. Download flow — routes through the real `DownloadManager`, not a bespoke downloader

**Correction from the first draft:** AppMageOS already has a production `DownloadManager` —
implemented as a module (`download_manager.py`) *inside* the already-running root `org.appmage.Root1`
D-Bus daemon (`mkosi.extra/usr/lib/appmage/appmage_dbus_server/download_manager.py`),
explicitly named in its own design doc
(`delta-upgrade-pipeline-latest.md` §5-8, line 22) as intended for "AI model downloads" alongside
App Center and Machines image downloads, with `torrent`/`aria2`/OCI/S3 providers **planned** as
future transfer providers on the same job abstraction. **Model downloads must use this, not a
ported copy of Appbuilder's `Downloader.js`.** Building a second, parallel download stack would
directly violate this doc's own "reuse existing infrastructure, do not duplicate capabilities"
rule (§6).

What it already gives us for free, verified by reading the source:
- Job lifecycle (`create/get/list/cancel/pause/resume`) over D-Bus, backed by a durable, atomic,
  root-owned `JobStore` (`jobs.py` — same `os.replace()`-atomic-write pattern the spec's first
  draft was going to reinvent for model files).
- Bytes move in a **transient `appmage-download-worker@<jobId>.service`** unit (systemd,
  `MemoryMax=1G`) that exits when done — no new resident process, matches the "lean and mean"
  goal directly.
- `http` provider already reports `supportsResume: true` (real byte-range resume, an improvement
  over Appbuilder's restart-from-zero `.tmp` discard) plus retry/backoff, mirrors, integrity
  checking (`expectedSha256`/`expectedBytes`), and network-metered policy — all things the
  first draft would have had to build from scratch.
- **Destination classes constrain where bytes can land** (§7 of the delta-upgrade doc):
  `user-cache`, `system-cache`, `app-artifact`, `machine-image` are D-Bus-callable today;
  `internal-update-target` is reachable only in-process by `UpdateEngine`. **New work for this
  spec: add an `ai-model-artifact` destination class** (base dir e.g.
  `/var/cache/appmage/downloads/ai-models/`), D-Bus-callable, alongside the existing four.
  The finished job's `path` names the file, in the account's own folder of the class.

Flow:
1. `LocalModelCatalogService` resolves which files a model needs (single GGUF for llm/embed,
   file-set for stt/tts) and, for each file, calls `org.appmage.Root1`'s `DownloadManager.create()`
   over D-Bus (the session server's one D-Bus client, `helpers/dbus.js`, same pattern `OSUpdateService.js` already uses to reach `Root1`) with
   `destinationClass: "ai-model-artifact"`, `provider: "http"`, **an osPortal-proxied source URL
   (§5.2 — not a raw HF URL)**, and `expectedSha256`/`expectedBytes` from the catalog for
   integrity verification.
2. Progress is polled via `DownloadManager.get(jobId)` (job records are file-backed, not
   signal-pushed — no D-Bus signal exists yet per source read) — this needs a small polling
   bridge from `LocalModelCatalogService` into whatever UI-facing progress mechanism Settings uses;
   worth building as **one reusable "system jobs" bridge** rather than one-off polling, since App
   Center and the OS-update UI will need the exact same bridge and neither has it wired yet either
   (its own commit message names the Settings UI as a remaining piece). This is
   an opportunity to build shared infrastructure, not a per-feature hack.
3. On every file's `succeeded` state, `LocalModelDownloadService` asks Root1 (`SharedModelAdd`) to put
   the file into `/var/lib/appmage/ai-models/{kind}/{id}/`, which only root writes ("Every file is
   proven" below).
4. **Registry reconciliation** at orchestrator boot: disk truth wins over persisted state
   (crash-safe), same design intent as Appbuilder's `ModelRegistry._reconcileAllModels()`, applied
   on top of the real `JobStore`/final-location truth instead of a bespoke state file.
5. **Authorization.** Adding a model needs no password (`org.appmage.download.create`, an active
   local session). Removing a shared model file is for the account that added it or an
   administrator. There is no polkit action of its own for models.

**Every file is proven.** Everyone on the computer uses a downloaded model, so the catalogue lists the SHA-256 of
each file and the repository revision it comes from. A file without a listed hash is not downloaded.

- Only root writes `/var/lib/appmage/ai-models`. A caller names a file of the catalogue and says where its copy is.
  Root reads that copy with the caller's rights, hashes it while copying, and gives it its name only when the hash
  is the listed one. It unpacks archives itself (`appmage_storage_server/shared_store.py`).
- Root takes the hashes from `/usr/lib/appmage/ai-models.json`, made from `LocalModelCatalog.js` by
  `scripts/generate-ai-model-list.mjs`. The security deny-list check fails when the two differ.
- The account that added a model, or an administrator, may delete it.
- Models and assets from an older version are read once after the update, at idle priority
  (`appmage-shared-store-check.service`). One that isn't what its name says is removed and can be downloaded again.
- Until root has read an entry, it is not there for anyone: programs ask `SharedStores` (runtime kit), which counts
  only root's own regular files with mode 0644, in folders only root changes. No other code reads these folders; the
  security deny-list check fails when some does. The same holds for the shared assets of Experiences.
- One shared asset has at most 5 minutes to be copied, so one account can't hold up the others.

### 5.1 Provisioning timing is a separate concern from the download mechanism (corrected)

**Reverted the EROFS-subsystem-artifact idea from the previous pass — a sysext baked for "the
default base image" doesn't actually buy anything a normal download doesn't, and adds a second
packaging/versioning pipeline for AI models to keep in sync with the catalog.** Every model,
including the tier's default set, goes through the **same** single mechanism: §5's
`DownloadManager`/`ai-model-artifact` flow, per file, verified and moved into
`/var/lib/appmage/ai-models/`. There is no separate "bundle" artifact type. What changes across
contexts is **when** that download is triggered, not **how**:

- **Normal end-user machine, no special provisioning:** the default set downloads exactly per
  §10.2 — transparently on first use, or during the first-boot bootstrap task (§11 Phase 3). This
  is the baseline behavior and needs nothing beyond what's already specified.
- **`/try` infra:** this is a **build-time, `/try`-infra-owned concern, out of this spec's
  scope** — whatever mechanism already prepackages the `/try` VM image (its own bake/provision
  step, not a new OS-level packaging format) can simply drop the tier's default model files
  directly onto the image's filesystem at build time, landing in the same
  `/var/lib/appmage/ai-models/` layout the runtime reconciliation (§5) already expects on boot —
  reconciliation sees them as already-present and skips the download, no special-casing needed on
  the runtime side. Coordinate with whoever owns the `/try` image-bake tooling; this spec only
  needs to guarantee the on-disk layout is stable and reconciliation-friendly, which it already
  does.
- **Real installer-driven installs:** an **installer-time opt-in step** (new, small scope
  addition) — once the installer has detected the machine's hardware tier (§3, same detection
  logic, just run earlier), offer the user a checkbox to pre-download the tier-appropriate AI
  model set during setup (while the installer already has network and the user is already
  waiting). Declining
  changes nothing — the same transparent first-use/first-boot path (§10.2) covers it later. This
  is purely "trigger the existing download earlier, with the user's install-time attention," not a
  new download mechanism.

### 5.2 Downloads proxy through osPortal — proposed as a general standard, not an AI-specific rule

Requirement: **no catalog-listed download should point straight at a third-party
origin (HuggingFace, etc.) from the client.** Every `DownloadManager` job's `sources` URL for a
catalog artifact should instead point at an **osPortal resolve endpoint**, which osPortal
answers one of two ways, entirely at its own discretion and invisibly to the client:
- **302 redirect** straight to the real origin (the simple, zero-storage-cost default) — the
  `http` provider already reports `supportsMirrors: true` and any HTTP client follows a redirect
  transparently, so **this needs zero new code in `download_manager.py` or the transfer worker**,
  only a URL-shape change in what `LocalModelCatalogService` passes as `sources`.
- **Serve the bytes directly from an osPortal-owned cache/object-store/CDN** instead of
  redirecting, for artifacts osPortal has decided are worth caching (popular models, unreliable
  or rate-limited upstream origins, etc.) — a purely operational decision on osPortal's side,
  **TBD on exact caching policy/eviction**, and never something the client needs to know about or
  branch on; same request shape either way.

This directly extends the control-plane/data-plane split `delta-upgrade-pipeline-latest.md` §20
already establishes for OS updates ("OSPortal handles... release metadata... data plane should
eventually be served by object storage/CDN/mirrors") — this is that same idea, generalized and
finally given a concrete shape, with AI model catalog downloads as the first concrete consumer.
**Explicit scope note: per the direction that this "must become a standard for anything OS-specific
or OS-controlled download,"** the resolve-endpoint contract itself (URL shape, artifact
addressing scheme, caching policy ownership) should **not** be designed as an AI-model-specific
detail buried in this spec — it belongs in a shared, cross-cutting convention (a short addition to
`osportal-operator-interface-and-try-infrastructure.md`, or its own small spec) that App
Center/Machines-image/OS-update downloads converge on too, since they're named as the same kind
of consumer already. This spec adopts the pattern and is a concrete first user of it, but does not
own its design.
- Catalog entries keep `hfRepo`/`hfFile` as the canonical artifact reference (§4) — that's what
  gets encoded into the osPortal resolve request (e.g. `hf:{repo}@{revision}/{file}`), not
  something the client uses to build a direct HF URL itself.
- Failure/offline handling is unchanged (§10.2): if osPortal itself is unreachable, that's a
  normal download failure surfaced through the same `ERROR`/`DEGRADED` path — no special-casing
  needed since it's just "the resolve request failed" from the client's point of view.

## 6. OOM safety (hard requirement: never OOM the desktop)

Layered defenses, cheapest/most-certain first:

1. **Catalog-declared footprint** (`ramRequiredMB`/`vramRequiredMB` per variant) is the first,
   coarse gate — a variant whose declared need exceeds the tier budget is never offered.
2. **Pre-flight GGUF-metadata + KV-cache estimate** before spawning: weights size (from GGUF
   tensor headers) + `kv_bytes ≈ 2 × n_layers × hidden_size × n_ctx × bytes_per_value` for the
   requested context length. Refuse/downgrade before calling llama.cpp if this exceeds budget.
3. **Quantization/offload fallback ladder**: Q5→Q4_K_M→Q4_K_S→... and reduce `n_gpu_layers`
   (partial offload) before falling back to CPU-only, rather than failing outright.
4. **mmap, no `--mlock`** on T0/T1 (lets the page cache reclaim under pressure); mlock only
   considered on T4 where headroom is generous.
5. **Explicit `n_ctx`/`n_gpu_layers` always computed**, never left at library defaults
   (`n_ctx=512` default is a known footgun) — capped per tier. **Confirmed by real hardware
   during Phase 0** (a desktop test machine: 8 cores, ~57.5GB available RAM, but only a
   modest 4GB GPU — `LocalAiHardwareProfiler` correctly computes `T4` via the RAM path, not the
   GPU path): the *tier* and the *real GPU VRAM figure* can diverge on real machines, so
   `n_gpu_layers` must always be computed from `profile.gpu.vramMb` (the actual detected figure),
   never inferred from the tier name alone — a T4 machine reached via RAM, not a 16GB+ card, would
   OOM its GPU if a Phase-2 consumer ever treated the tier-level `preferredGpuLayers` budget hint
   as sufficient on its own. Locked in as a regression test
   (`local-ai-hardware-profiler.test.js`, its real-hardware regression case).
6. **cgroup v2 `MemoryMax`/`MemoryHigh`** per inference child process — the last line of defense;
   the kernel reclaims/kills the confined process instead of a system-wide OOM lottery.
7. **Idle-model unload** after N minutes of inactivity (mmap makes reload fast if page cache is
   still warm) so an intermittently-used agent doesn't permanently pin RAM/VRAM.
8. **Concurrent-request accounting, not just single-request sizing** (gap found in review — the
   pre-flight math in point 2 was single-request only). Two chat threads hitting one already-`READY`
   LLM runner simultaneously each need their own KV-cache slot; llama-server's own `--parallel N`
   batching is the mechanism, but **N and the per-slot context must be sized into the *same*
   pre-flight budget check** (`total_kv = N × kv_bytes_per_slot`), not computed once at
   single-request granularity and then silently exceeded the moment a second request arrives.
   Concretely: `LocalAiOrchestrator` picks `--parallel` per tier (T0/T1 likely `--parallel 1`,
   accepting request queueing over risking a second concurrent context; higher tiers can afford
   `--parallel 2-4`), and that choice feeds directly into point 2's sizing math rather than being
   a separate, disconnected llama-server flag.

**Runner process sandboxing** (gap found in review — never made concrete for the *new*
`appmage-ai-runner@` units, only asserted in the abstract): mirror the real, already-hardened
`appmage-download-worker@.service` directive-for-directive
(`ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `NoNewPrivileges=yes`,
`RestrictNamespaces=yes`, `RestrictSUIDSGID=yes`, `LockPersonality=yes`,
`SystemCallArchitectures=native`, `ProtectKernelModules/Tunables/Logs=yes`,
`ProtectControlGroups=yes`, `ProtectClock=yes`, `ProtectHostname=yes`,
`ProtectProc=invisible`), with one deliberate **tightening**: `RestrictAddressFamilies=AF_UNIX`
only — **no `AF_INET`/`AF_INET6` at all**. A local inference process has no legitimate reason to
open a network socket; this is a concrete, checkable guarantee ("your local AI never phones
home"), stricter than the download worker (which needs `AF_INET`/`AF_INET6` to fetch bytes) and
worth stating as an explicit privacy property of the feature, not just an incidental sandboxing
default. Also explicitly pass llama-server `--no-webui` (already done in the Appbuilder reference,
§1) so its bundled web UI is never reachable even accidentally.

## 7. Settings UX — the AI Models manager panel + seamless Agent-panel blending

Full walkthrough, per explicit review request ("think through the entire UX").

### 7.1 Settings → AI → Models (new panel, admin-free per §5)

One list per kind (LLM / Embed / STT / TTS / Image-gen-opt-in), each row:

```
[Qwen3-4B-Instruct]  Standard quality  ●installed  ↳ in use by: Chat, Tool Agent
  Q4_K_M · 3.9GB on disk                              [Set as default] [Delete]

[Qwen3-8B]  Standard quality  ○ not downloaded · eligible (needs 5.8GB VRAM, you have 8GB)
                                                                          [Download]

[Qwen3-14B]  Premium quality  ⊘ blocked — needs 8GB VRAM, this machine has 4GB
                                                                    [Download] (disabled, tooltip explains why)
```

- **State machine per model** (mirrors `ModelRegistry`'s states, §1): `not-downloaded` →
  `downloading` (progress bar sourced from the `DownloadManager` job poll, §5) → `installed` /
  `error`. A model mid-download shows Cancel; a failed one shows the last error and Retry.
  Deleting an `installed` model that's currently routed-to for some activity warns first
  ("Chat and Tool Agent are using this model — pick a replacement or they'll fall back to Auto")
  rather than silently breaking routing.
- **Eligibility badge** (`computeEligibility()`, §4) is always shown, even for
  already-installed models, so a user who later removes a GPU or downgrades hardware sees why a
  model they own is now degraded/blocked rather than silently failing at runtime.
- **"In use by" list** reads live off `UserAiSettingsStore.routing` (which activities currently
  resolve to this model) — clicking it jumps to the Routing tab, not a separate concept.
- **Download trigger**: any signed-in user, no elevation prompt (§5's corrected polkit policy).
  A first-time download shows the same progress UI whether it was user-initiated from this panel
  or auto-triggered transparently by an agent request (§5 point 2) — one code path, two entry
  points.
- **Hardware summary strip** at the top of the panel: detected tier (T0-T4), RAM/VRAM figures,
  GPU vendor, with a "Force a different tier" override for power users (§3) — makes the "why did
  it pick this model" question self-answering instead of a support question.

### 7.2 Agent panel — must require zero new code to "blend in"

Verified directly in-repo: `OsAgentApp.js` already calls
`AiAgentRpc.listBackends({ healthyOnly: true, agentOnly: true })` to populate its per-thread
backend/model picker (`selectedThreadBackendId`), and `AiAgentRpc.chat({ backendId, model })`
already accepts an explicit backend override per message. **Once `LocalAIProvider` is registered
via `registerLocalBackend()` (§9) and reports `health: "healthy"`, it appears in this exact list
automatically** — no Agent-panel UI changes are in scope for this spec. This is the concrete
proof that "seamlessly blending in" is achievable by wiring the backend correctly rather than
touching agent UI code: the seam was already built generically enough to not care whether a
backend is cloud or local.
- The only *addition* here: surface `qualityTier` (§8 below) next to each model in that same
  picker dropdown, so a user picking "Qwen3-0.6B (Minimal quality)" for a thread understands the
  tradeoff before they hit send — same data source (`listBackends()`), one new field rendered.
- Default/auto-routed threads need no picker interaction at all — `resolveBackend()`'s existing
  auto-selection (§9) already makes local the out-of-the-box choice with zero UI required.

### 7.3 First-invocation download UX, rendered inline (not an error state)

The state-machine status delta from §10.2 (`{ type: "status", phase: "downloading", percent }`)
needs a concrete rendering in the two places a user would actually see it — designed so a
cold-start download reads as normal, expected behavior, never as something broken:

- **Assistant/chat thread**: renders as a single system-note bubble in the conversation, distinct
  from a normal message — *"Setting up your local assistant (Qwen3-0.6B) — 42%…"* — that updates
  in place as progress arrives and **replaces itself with nothing** (just disappears, or collapses
  to a small "Ready" tick) once the real response starts streaming in. It is never a modal, never
  blocks input, and the user can keep typing — the message just queues behind it.
- **Avatar**: shows a brief "preparing" micro-state (the same idle/thinking animation vocabulary
  the avatar already has, not new asset work) rather than going silent or looking frozen; only
  speaks about it if the wait is long enough to otherwise seem broken (e.g. >5s), with a single
  short line ("Just a moment, setting things up…") — never per-request chatter once the model is
  warm.
- Same mechanism regardless of trigger: manual Settings download (§7.1), transparent first-use
  from a chat message, or first-boot bootstrap (§11 Phase 3) — one status stream, three surfaces.
- Failure (no network, disk full, etc.) renders as a normal assistant-style error note with a
  Retry action, using the existing error-presentation pattern the Assistant already has for a
  failed cloud API call — not a new error UI to design.

## 8. Quality-tier UX — non-invasive, machine-aware nudges from the Assistant/Avatar themselves

Goes beyond a Settings-only banner per explicit review request: the Assistant app and Avatar
should themselves nudge the user toward a better model, **only when their hardware can actually
do better**, and without becoming a nag.

### 8.1 Data model
- Every backend (local or cloud) surfaces a `qualityTier` alongside its capabilities in
  `AIBackendManager.listBackends()` (new field, additive). `AICapabilities.js`'s
  `DEFAULT_MODELS_PER_PROVIDER` gains a parallel `qualityTierPerActivity` map; local models get
  theirs from the catalog's `qualityTier` (§4).
- `getSystemCapabilities()` gains `qualityWarnings: [{ activity, tier, reason, upgradePath }]`,
  where `upgradePath` is computed, not guessed — see 8.2.

### 8.2 Computing the *right* suggestion (the "only if their machine permits" requirement)
For the active backend/model on an activity that is `"minimal"` tier, `LocalAiHardwareProfiler` +
`computeEligibility()` (§3-4) determine which of two upgrade paths is actually available on
**this** machine, and the nudge text differs accordingly — never suggesting something the
hardware can't do:
- **Local headroom exists** (a `"standard"`-or-better model for the same activity is
  `eligible: runnable` on this tier but not currently installed/selected): *"Your machine can run
  a better local model for this — [Enable Qwen3-4B]"* — one tap enables it, no download-and-wait
  black box, reuses the exact download/enable flow from §7.1.
- **No local headroom** (current model is already the best this hardware can run): *"This is the
  best local model your hardware supports. Connect an API provider for higher quality —
  [Add an AI account]"* — routes into the existing cloud-account connection flow, never suggests
  a local model the machine can't run.
- If a cloud account is *already* connected and healthier, `resolveBackend()`'s own auto-routing
  would typically already prefer it (§9) — the nudge is really only reachable when local is the
  only or explicitly-pinned backend, which keeps the message relevant rather than confusing a
  user who already has a good setup.

### 8.3 Presentation — non-invasive by construction, not by throttling after the fact
- **One-time per context, not per-message.** Shown once per new Assistant thread (a single system
  note, same visual language as §7.3's download note) and, separately, as a small persistent
  **badge** on the avatar/assistant icon (not speech) for as long as the condition holds — a
  glanceable, ambient signal rather than a repeated interruption. Dismissing the thread note
  doesn't dismiss the badge; the badge only clears once the user upgrades or explicitly
  dismisses it from Settings (§7.1's quality badge is the same underlying signal).
- **Avatar never brings it up unprompted more than once per session.** If it's already delivered
  the note once, later interactions in the same session are silent about it even if asked to
  speak more generally — this is an ambient-awareness feature, not a talking point.
- **Explicit "Don't show again" per activity**, persisted in `UserAiSettingsStore` (device or
  per-user scope, matching where the routing choice itself lives) — respects a user who has
  already made an informed choice to stay on the lightweight model.
- Applies uniformly to a cheap/small cloud model too (§8.1's original point stands) — this isn't
  a "local models are inferior" message, it's a general "you could be getting more" signal.

## 9. Runtime service integration contract

`LocalAIProvider` implements exactly the handler shape `AIBackendManager.registerLocalBackend()`
already expects (see §0) — no changes to the manager. Registration at boot:

```js
aiBackendManager.registerLocalBackend({
  id: "local",
  name: "Local AI (on-device)",
  providerId: "local",
  capabilities: ["chat", "tool-agent", "embeddings", "stt", "stt-realtime", "tts"],
  models: catalogService.getInstalledModelIds(),
  handler: localAIProvider, // chat/streamChat/createEmbeddings/synthesizeSpeech/transcribeAudio/startLiveTranscription
});
```

`DEFAULT_AI_SETTINGS.routing[activity]` stays `{ mode: "auto", backendId: null, model: null }` by
default — auto-resolution in `AIBackendManager.resolveBackend()` already picks whichever healthy
backend serves the capability, so **local becomes the out-of-the-box default automatically**
once it's the only (or first) healthy backend, satisfying "AI agent enabled by default no longer
depends on the existence of an API provider." A cloud account, once connected, simply becomes
another `capable` entry the existing auto-resolution can pick per the account-service default —
no routing logic changes needed, only registering the new local backend.

**Context-budget reporting (gap found in review):** `ai-agent-architecture.md` §5.3's history
compaction already triggers off "a token-budget threshold... via each provider's own
token-estimation" rather than a hardcoded large-context assumption — so it's *not* broken by
small-tier local context windows, **provided** `LocalAIProvider` honestly reports its actual
*configured* `n_ctx` (the tier-capped value from §6, e.g. a small figure on T0), not the model's
architectural maximum, as its context budget. This is a required wiring detail for Phase 2, not a
compaction-logic redesign — get it wrong and compaction simply won't trigger early enough on a
memory-constrained tier, silently degrading conversation quality rather than erroring.

**Vision (`analyzeImage`) is explicitly out of scope for v1**, same treatment as image
generation: `AIBackendManager`'s handler contract includes it, but no local vision-capable model
(e.g. a Qwen-VL variant) is in this spec's catalog/tiering. `LocalAIProvider.analyzeImage()`
should throw the same clear "not supported by this backend" error the other unsupported-modality
methods already do (mirroring `AppMageGatewayProvider`'s `generateImage`/`generateVideo` stubs,
§0) rather than silently misbehaving — stating this explicitly so it reads as a deliberate
scope decision, not an overlooked gap, when someone next audits this spec.

---

## 10. Dynamic load/unload — transparent to the calling app (incl. downloading when unavailable)

The requirement: `LocalAIProvider.chat()`/`transcribeAudio()`/`synthesizeSpeech()`/etc. must never
require the caller (agent, Settings, Assistant, avatar) to know or care whether a model's bytes
are on disk, whether its runner process is currently running, or whether it just got evicted to
make room for something else. All of that lives inside `LocalAiOrchestrator`, behind one choke
point.

### 10.1 Model lifecycle state machine (per runnerId, inside `LocalAiOrchestrator`)

```
NOT_DOWNLOADED ──(ensureRunner call)──▶ DOWNLOADING ──(files verified, §5)──▶ STOPPED
STOPPED ──(ensureRunner call)──▶ STARTING ──(health-check passes)──▶ READY
READY ──(idle timeout, or evicted for room)──▶ STOPPING ──▶ STOPPED
STARTING/READY ──(crash / health-check fails)──▶ ERROR ──(fallback ladder retry, §6)──▶ STARTING
ERROR ──(retries exhausted)──▶ DEGRADED (surfaced to AIBackendManager as unhealthy, §9)
```

Every `LocalAIProvider` call funnels through a single internal method,
`orchestrator.ensureRunner(runnerId)`, which walks this state machine to a `READY` handle
(`{ host, port|socket }`) or throws a typed error only after every recovery step below is
exhausted — the four states a caller can hit today (not-downloaded, not-running, evicted,
crashed) become **zero new failure modes at the call site**, only added latency on the
uncommon path.

### 10.2 Downloading transparently when unavailable

If `ensureRunner()` finds a model `NOT_DOWNLOADED`, it does **not** error — it triggers the exact
same `DownloadManager` job flow as a manual Settings-panel download (§5), then continues into
`STARTING` once files land. This is the same "transparent first-use" behavior already noted in
§5 point 2, now formalized as one path through the state machine rather than a special case:
- **Streaming callers** (`streamChat`, `startLiveTranscription`) get a synthetic leading status
  chunk — `{ type: "status", phase: "downloading", percent }` (sourced from the same
  `DownloadManager.get(jobId)` poll §5 already needs) — so voice/chat UI shows real progress
  instead of looking hung. Non-streaming callers (`chat`, `synthesizeSpeech`) simply await longer;
  callers that can't tolerate an unbounded wait pass a `signal`/timeout the same way they already
  do for network calls today.
- **No network / download fails**: surfaces as a normal `ERROR` → `DEGRADED` transition (§10.1),
  which `AIBackendManager` already treats as "this backend can't serve this capability right now"
  — `resolveBackend()`'s existing auto-fallback to another healthy backend (e.g. a connected cloud
  account) takes over unmodified. A local-only machine with no network and no model downloaded
  yet correctly reports "unavailable," not a silent hang.
- This is also how **first-boot bootstrap** (§11, Phase 3) and **manual Settings download** (§7.1)
  and **transparent on-demand download** end up being *one code path with three entry points*,
  not three separate implementations to keep in sync.

### 10.3 Coalescing concurrent requests

A second call to `ensureRunner(runnerId)` while the first is already `DOWNLOADING`/`STARTING`
must **await the same in-flight promise**, not trigger a duplicate download or a second process
trying to bind the same port/mmap the same weights. `LocalAiOrchestrator` keeps a
`Map<runnerId, Promise<RunnerHandle>>` for exactly this — a real correctness requirement (not an
optimization), since e.g. a voice-mode session opening STT+TTS+LLM near-simultaneously on a cold
session is the common case, not an edge case.

### 10.4 Idle unload

- Per-runner idle timer, reset on every served request; `systemctl --user stop
  appmage-ai-runner@<runnerId>` (§2) once elapsed, after a short graceful-drain window for any
  in-flight request.
- Default timeout scaled by tier — more aggressive at T0/T1 (RAM is the scarce resource; a few
  seconds of reload latency is the right trade) than T3/T4 (headroom is generous; avoid
  needless reload chatter). Exposed as an advanced Settings override, not hardcoded.
- mmap means the OS page cache often still holds the weights after process exit, so a reload
  shortly after idle-unload is typically fast, not a cold disk read — this is *why* aggressive
  idle-unload is safe rather than something to work around.
- **Battery awareness (resolved, was open question 10): `SystemMetricsService` already provides
  this.** Verified in-repo — `SystemMetricsService`
  (`.../server/services/SystemMetricsService.js`) already runs a `udevadm monitor -k -s
  power_supply` watcher and emits `power-state-changed` (via `appServer.eventManager.emit()` and
  `appServer.io.emit()`) with `{ ac: { online }, battery: { available, percentage, status,
  charging, level } }` whenever AC/battery state actually changes (debounced) — this is precisely
  the signal to reuse, not a new one. **`LocalAiOrchestrator` subscribes to
  `power-state-changed` only while it has at least one runner `READY`** (subscribe on first
  runner start, unsubscribe once the last one idles out — no reason to hold a subscription while
  nothing is running), and on each event: tightens the idle-unload timeout and prefers a lower
  `n_gpu_layers`/CPU-only fallback on `battery.level` in `{"low","medium-low"}` or `!ac.online`,
  relaxing back to normal timeouts/offload once AC returns or the battery level improves. No new
  polling, no second power-state mechanism — purely a consumer of the existing event.

### 10.5 Eviction under memory pressure (multi-model contention)

Before starting a **new** runner, re-run the tier-budget check (§6) against everything currently
`READY`. If adding the new one would exceed budget:
1. Evict the least-recently-used *other* resident runner(s) first (by last-served-request
   timestamp) — not a fixed "always evict the LLM" rule.
2. **Priority hint per activity**: an active voice-mode session should treat STT/TTS as
   higher-priority-to-keep-resident than the LLM — a mid-sentence STT/TTS stall is far more
   perceptible than the LLM taking an extra beat to reload before its next reply. Expose this as
   an `evictionPriority` hint from the calling activity, not a hardcoded model-type rule, since
   the right answer depends on what the user is actually doing.
3. If evicting everything else still can't make room, that means the model was never eligible
   for this hardware in the first place — which `computeEligibility()` (§4) should already have
   blocked at the catalog level. Runtime eviction handles *contention between concurrently-useful
   models on constrained hardware*, not "does this model fit at all" (that's a Phase-1 gate).

### 10.6 Model swap is a free side effect, not separate work

When a user changes `UserAiSettingsStore.routing[activity]` to a different model (§7.1), no
explicit "swap" operation is needed: the next request for that activity resolves to the new model
via `resolveBackend()` (unchanged, §9), `ensureRunner()` starts it on first use per this section,
and the previously-active model idles out normally per §10.4. Worth calling out explicitly since
it falls out of the design for free rather than needing its own code path.

### 10.7 Crash/failure backoff

A runner that crashes or fails its health-check shortly after starting retries once through the
quant/offload fallback ladder (§6) before surfacing `DEGRADED`; a capped retry count within a
short window (mirroring the `StartLimitBurst`/`StartLimitIntervalSec` pattern already used
elsewhere in this codebase, e.g. `appmage-desktop-shell.service`) prevents a crash-loop from
burning CPU/battery indefinitely.

### 10.8 UI introspection (optional, never required for correctness)

Settings' Models panel (§7.1) can show live per-model state (`resident`/`idle`/`downloading %`/
`starting`/`degraded`) by exposing a thin `getRunnerStates()` read on the orchestrator — purely
informational; nothing above `LocalAiOrchestrator` needs this to function correctly, only to
explain itself to a curious user.

### 10.9 Tests (folds into Phase 2, §11)
- Two concurrent cold-start requests for the same runner coalesce onto one start, not two.
- Idle-unload → next request reloads transparently with no caller-visible error.
- A request for a `NOT_DOWNLOADED` model transparently downloads (mocked `DownloadManager`),
  emits progress for a streaming caller, and proceeds to serve once ready.
- Eviction picks the least-recently-used non-pinned runner, and respects an `evictionPriority`
  hint (voice-mode STT/TTS outlives an idle LLM under pressure).
- Crash-loop guard stops retrying after the cap and surfaces `DEGRADED` → `AIBackendManager`
  correctly falls back to another healthy backend.
- Network-unavailable + not-yet-downloaded model surfaces a clean "unavailable" rather than a
  hang, and `resolveBackend()` picks a connected cloud account if one exists.

## 11. Phased task plan

### Phase 0 — Hardware profiling foundation
- Extend `platform-capabilities` (Rust) with `mem.available_mb`, `cpu.cores`, per-GPU
  `vendor`/`vram_mb`/`vulkan` leaves, sysfs + Vulkan enumeration (`vulkaninfo --summary` or direct
  ICD query), `nvidia-smi`/`rocm-smi` as precision fallback when present.
- New `LocalAiHardwareProfiler` (Node) reading that snapshot, computing Tier (T0–T4) + a memory
  budget object (`cgroupMemMaxMb`, `maxNCtx`, `preferredGpuLayers`).
- Re-run on boot + udev hotplug event for GPU/DIMM changes; manual override setting.
- Tests: tier computation matrix (mocked snapshots) covering every tier boundary + the
  "weak iGPU + high RAM → T1" rule.

### Phase 1 — Model catalog, registry, downloader
- `LocalModelCatalogService`: schema per §4, osPortal sync + bundled offline fallback,
  `computeEligibility()`, `computeDefaultSet(tier)`.
- **Download integration (corrected, §5): use the real `DownloadManager`, don't build one.** Add
  `ai-model-artifact` to `download_manager.py`'s `DESTINATION_CLASSES` (authorization: §5); have
  `LocalModelCatalogService` call `DownloadManager.create()` over D-Bus per file, verify hash on
  completion, and have root put the result into `/var/lib/appmage/ai-models/{llm,stt,tts,embed}/...` (§5).
  Build (or extend) **one reusable system-jobs progress bridge** for Settings/App-Center/Update UI
  to share, rather than a one-off poller (§12 open question 2).
- Shared storage layout under `/var/lib/appmage/ai-models/`; disk-reconciliation at orchestrator
  boot (port `ModelRegistry`'s reconciliation logic against real files, not a bespoke state file).
- Who may add and who may remove a model: §5.
- Tests: reconciliation (crashed download, manually-deleted file, manually-placed file), hash
  verification on the moved file, eligibility blocking, destination-class enforcement (a
  D-Bus caller cannot escape `ai-model-artifact` into an arbitrary path).

### Phase 2 — LocalAiOrchestrator (inside user-session-server) + AIBackendManager wiring + STT/TTS
Merged from the original three-phase split (runtime / backend wiring / STT-TTS) once the runtime
moved into the existing per-user session server instead of a new service (§2) — there's no longer
a separately-standable "runtime service" to build before wiring it up; it's one integration arc.
- `LocalAiOrchestrator` module in `user-session-server`: triggers `appmage-ai-runner@<runnerId>`
  units (one llama-server LLM/embed runner, one sherpa-onnx STT runner, one sherpa-onnx TTS
  runner) via `systemctl --user start`/transient `systemd-run --user --scope`, per §2 — never
  forks them as its own direct children.
- Per-runner resource ceiling (resolved, was open question, see §2/§12): `MemoryMax`/`MemoryHigh`
  set on the **runner's own transient scope** at start time (dynamic, computed per hardware
  tier/model), not on `user-session-server@%i` — matches the reviewer's explicit correction and
  the existing `appmage-download-worker@<jobId>` precedent (§5) of one ceiling per unit-of-work.
- Pre-flight fit-check (GGUF metadata + KV-cache estimate) before every spawn; quant/offload
  fallback ladder; idle-unload (`systemctl --user stop`) timer — sized against the T0 ~1-1.3GB
  combined budget (§3), not just "does one model fit."
- `LocalAiOrchestrator.ensureRunner()` state machine (§10): transparent download-if-missing,
  start-if-stopped, coalesced concurrent requests, idle-unload, LRU eviction under pressure,
  crash-loop-guarded fallback retry — this is the core of Phase 2, not a follow-on.
- `LocalAIProvider` (system-ui-server) implementing the `AIBackendManager` handler contract (§9),
  calling into `LocalAiOrchestrator` over the existing system-ui-server ↔ user-session-server
  channel; `registerLocalBackend()` at boot.
- `AICapabilities.js`: add `local` to `PROVIDER_CAPABILITY_MAP`/`DEFAULT_MODELS_PER_PROVIDER`.
- Wire `startLiveTranscription`/`transcribeAudio` to the sherpa-onnx (Moonshine) STT runner's
  WS/HTTP surface — native streaming + VAD events map directly onto
  `AppMageGatewayProvider`'s existing `connected`/`transcript`/`vad_stop` event contract, so port
  that event-handling code rather than reinventing it. `synthesizeSpeech` to the sherpa-onnx
  (Kokoro/Piper) TTS runner, same WAV/PCM handling code. Voice-mode (`VOICE_REALTIME`) check in
  `getSystemCapabilities()` extended to count a local STT+TTS pair as satisfying realtime voice,
  same as cloud pairs today.
- Settings → AI: show local backend alongside cloud accounts; model-swap UI using
  `computeEligibility()` to gray out unsupported picks.
- Tests: pre-flight rejection on undersized budget, fallback ladder stepping, idle unload/reload,
  resource ceiling actually enforced (integration test); `resolveBackend()` auto-picks local when
  no cloud account exists (regression-guards "no admin/API-key dependency"); fixed-mode pin to
  local works; end-to-end mic-in → transcript → TTS-out smoke test at T0's exact model set to
  confirm the memory budget claim empirically, not just on paper.

### Phase 3 — Quality-tier UX + first-boot bootstrap + polish
Merged (both are thin, UI/bootstrap-facing, and depend on everything above already working).
- Catalog `qualityTier` field; `qualityWarnings` in `getSystemCapabilities()`; Settings banner
  per §7 — applied uniformly to cheap cloud models too, not local-exclusive.
- First-boot flow: detect tier → auto-download tier default set → auto-enable local backend → no
  user action required for the base experience.
- Manual override UI for power users (force tier, pick non-default model per activity).
- Documentation: extend `project/docs/ai-agent/tools-and-permissions.md` (runtime-shipped docs)
  with a short "local models exist, here's how routing/quality-tier works" note for the agent
  itself, since it should be able to explain its own backend if asked.
- Tests: quality-warning appears/disappears correctly as routing changes; first-boot bootstrap
  idempotent across reboots before download completes.

---

## 12. Decisions from review (2026-09-12)

- **Image generation:** opt-in plumbing only (catalog entries + eligibility-gated runtime hook),
  never part of the auto-downloaded default set at any tier. Resolved — see §3.
- **Runtime shape:** orchestrated from inside the existing per-user `user-session-server@%i`
  (already `User=%i`, already its own systemd unit/lifecycle) rather than a new system-wide
  daemon. Resolved — see §2.
- **Phase plan:** merged from 7 phases to 4 (0 hardware profiling, 1 catalog/downloader,
  2 orchestrator+backend-wiring+STT/TTS, 3 quality-UX+first-boot) once the runtime-shape decision
  removed the need to stand up a separate service before wiring it to `AIBackendManager`.
- **Default-set delivery (revised twice — see §5.1 for the final answer):** first proposed as a
  separate EROFS subsystem artifact, then **reverted** — a sysext packaging layer for AI models
  doesn't buy anything over the existing `DownloadManager` flow and adds a second pipeline to keep
  in sync with the catalog. Final design: **one download mechanism (§5) for every model
  including the default set; only the trigger *timing* differs** — transparent first-use/first-boot
  for a normal machine (unchanged), a `/try`-infra-owned build-time file-drop (out of this spec's
  scope, just needs a stable on-disk layout, which §5 already provides), or a new installer-time
  opt-in step for real
  installs with network already available.
- **Embedding model added to the default set** (LLM+STT+TTS+Embed, not just the first three) —
  all-MiniLM-L6-v2 at T0/T1, scaling to bge/mxbai variants at higher tiers (§3).
- **Battery awareness** wired to the existing `SystemMetricsService.power-state-changed` event
  (§10.4) rather than a new power-detection mechanism — no open question remained once this was
  identified.
- **All catalog downloads proxy through osPortal** (302-redirect-or-cache, osPortal's choice,
  §5.2) rather than clients hitting HuggingFace/third-party origins directly — proposed as a
  general standard for every OS-controlled download (App Center, Machines images, OS updates),
  not an AI-specific rule; this spec adopts it and is the first concrete consumer but doesn't own
  the shared contract's design (§13 item 5).

## 13. Open questions still to resolve before implementation

1. **`ai-model-artifact` destination class wiring** (Phase 1): adding it to
   `DESTINATION_CLASSES` in `download_manager.py` is a one-line-ish addition, but decide the exact
   base dir (`/var/cache/appmage/downloads/ai-models/` vs. a dedicated cache root) and whether the
   move-into-`/var/lib/appmage/ai-models/` commit step lives in `LocalModelCatalogService`
   (Node, system-ui-server) or as a small addition to `download_manager.py` itself analogous to
   how `system_update.py` owns its own post-transfer commit logic.
2. **Progress bridge**: no D-Bus signal exists for job progress today (poll-only `get`/`list`) and
   neither App Center nor the OS-update UI has built a polling bridge yet (confirmed: the download manager's
   own commit notes the Settings UI as "remaining pieces"). Building one **reusable** system-jobs
   polling bridge (rather than a one-off for AI models) is now in scope — coordinate with whoever
   picks up the App Center/update-UI wiring so it isn't built twice.
3. **Moonshine model availability via sherpa-onnx** needs a concrete check at Phase-2 start:
   confirm sherpa-onnx ships (or can be given) ONNX-exported Moonshine tiny/base/medium-streaming
   weights and a working streaming+VAD example, not just "the architecture is compatible in
   theory." Cross-check against the community HF Space referenced in the follow-up research
   (`k2-fsa/web-assembly-vad-asr-sherpa-onnx-en-moonshine-tiny`) as a starting point.
4. **Kokoro's real footprint** needs empirical measurement (§3 note) before locking it in as any
   tier's default rather than trusting the research draft's number.
5. **osPortal catalog-sync mechanism reuse, now bundled with the download-proxy design (§5.2)** —
   needs a short cross-check against
   `osportal-operator-interface-and-try-infrastructure.md` §`/operator/catalog` to confirm it's
   the right vehicle vs. a dedicated AI-catalog endpoint, **and** a cross-team design conversation
   for the resolve-endpoint contract itself (URL shape, artifact addressing, caching-policy
   ownership) since §5.2 explicitly proposes it as a shared standard for App Center/Machines-image/
   OS-update downloads too, not an AI-only detail this spec should unilaterally pin down.
6. Confirm final default model picks (esp. exact Qwen3 0.6B/1.7B instruct variant names, and
   Moonshine's exact 2026 release/license state) against actual model-card text at implementation
   time — several 2026-specific names in the research are flagged unverified past the assistant's
   Jan-2026 knowledge cutoff (Qwen3.5, Gemma 4, GLM-5.x, TurboQuant's exact merge status by
   implementation time, etc.); Qwen3/Gemma3/Phi-4-mini/Kokoro/Piper/Moonshine-v1/sherpa-onnx are
   all pre-2026 or independently corroborated and confident.
7. **TurboQuant watch item** (§3): re-check `ggml-org/llama.cpp` PR #21089 merge status when
   Phase 2 begins — if merged into a tagged release by then, evaluate adopting
   `--cache-type-k/v` TBQ quantization as a free capacity upgrade across all GPU tiers.
8. **Model update path** (gap found in review, not urgent): when osPortal's catalog bumps a
   tier's default model to a newer/better pick, there's no migration story yet for machines that
   already downloaded the old one — does it auto-update like an app, prompt, or require manual
   action in the Models panel (§7.1)? Needs a decision before this ships, but doesn't block
   Phase 0-2 work.
9. **`--parallel` sizing per tier** (§6 point 8): pick concrete default slot counts per tier
   (proposed: T0/T1 `--parallel 1`, T2+ `2-4`) and confirm the request-queueing behavior when a
   tier is saturated (queue with a visible "busy" status vs. reject) — a UX detail that falls out
   of §10's `ensureRunner()` design but hasn't been nailed down concretely.
10. **AMD APU VRAM carveout ambiguity** (found during Phase 0 live-hardware validation on an
    AMD APU test laptop, not caught by unit tests): `amdgpu`'s `mem_info_vram_total` sysfs value
    reflects only the UMA carveout for an integrated APU, not true GPU capability — on that laptop
    it read `512` MB, safely below the T2 threshold (4096), so current behavior is correct
    (RAM-tiered, `gpu` excluded). But an AMD APU with a larger BIOS-configured carveout (some
    systems allow several GB) could report a number that crosses into T2 territory despite being
    shared system RAM, not a discrete GPU — the same class of problem already handled for Intel
    (`shared-with-system-memory`), except AMD's sysfs surfaces a plausible-looking number instead
    of nothing, which is more dangerous (silent misclassification vs. an obvious "unknown").
    Needs a discrete-vs-integrated heuristic (e.g. PCI topology or a known-APU device-ID list)
    before this is fully trustworthy across AMD hardware; not urgent since current behavior fails
    safe, but should land before T2 GPU-tier promotion is trusted for AMD machines generally.

Resolved since last pass: **power-state signal source** — `SystemMetricsService`'s existing
`power-state-changed` event (§10.4), no new mechanism needed.

**Phase 0 status (2026-09-12): implemented and live-hardware-validated on a test laptop
(AppMageOS, AMD APU, 12 cores).** `platform-capabilities` extended
(`subsystems/platform-capabilities/src/main.rs`, 11 unit tests) and `LocalAiHardwareProfiler`
added (`subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalAiHardwareProfiler.js`,
13 unit tests) — both verified end-to-end against a real snapshot captured from that laptop, correctly
producing `{ tier: "T1", ... }` for that machine's real 4744MB available RAM / 512MB APU carveout.
See open item 10 above for the one real-hardware finding that came out of this.

**Phase 1 status (2026-09-12): catalog + eligibility + default-set computation implemented and
unit-tested; DownloadManager destination class + polkit action landed.**
- `LocalModelCatalog.js`: the bundled fallback catalog (§4) — every T0-T4 default LLM/STT/TTS/
  Embed entry from §3's tiering table, with `qualityTier` and per-variant `ramRequiredMB`.
- `LocalModelCatalogService.js`: `computeEligibility()` and `computeDefaultSet()` as pure,
  independently-testable functions consuming a `LocalAiHardwareProfiler` profile — 15 unit tests,
  including regressions built directly from the real laptop and desktop profiles captured in Phase 0
  (qwen3-32b correctly blocked on the laptop's T1 budget, correctly eligible on the desktop's T4 budget;
  T2's GPU-vs-CPU LLM ambiguity resolved from the real `profile.gpu` presence, not the tier name
  alone — the same discipline §6 point 8 already required for `n_gpu_layers`).
- `ai-model-artifact` destination class added to `download_manager.py`'s `DESTINATION_CLASSES`
  (base dir `/var/cache/appmage/downloads/ai-models`),
  resolving open item 1 (authorization: §5).
- `LocalModelDownloadService.js`: the actual `DownloadManager.create()` call site (§5 flow,
  D-Bus method names confirmed from `appmage-dbus-server.py`: `DownloadCreate`/`DownloadGet`/
  `DownloadCancel`) plus the poll-to-terminal-state loop and the cache→verify→move-into-
  `/var/lib/appmage/ai-models/` commit step — 9 unit tests via an injected fake D-Bus client (no
  live daemon needed for tests). `resolveDownloadSource()` is the single seam marked for the
  osPortal proxy swap (§5.2) once that endpoint exists (open item 5, still open — direct-to-HF is
  a deliberate placeholder).
- `LocalModelRegistry.js`: disk-truth reconciliation (§5 point 4) — 12 unit tests, including
  crashed-download/manually-deleted-file/manually-placed-file scenarios and the "an in-flight
  DOWNLOADING overlay survives reconciliation, but disk truth still wins once the file actually
  lands" rule from §5.

**Phase 1 fully complete except**: the shared cross-cutting progress-bridge (open item 2) and
osPortal catalog-sync/proxy (open item 5) — both explicitly require a design conversation beyond
this codebase (App Center/Update-UI owners), not something to unilaterally invent here.

**Phase 2 status (2026-09-12): the ensureRunner() state machine, LocalAIProvider, and
AIBackendManager wiring are implemented, unit-tested, and confirmed to cause zero regressions
against the full existing test suite (verified by diffing failures against a clean git-stash
baseline — same 16 pre-existing, unrelated failures on both sides).**
- `LocalAiOrchestrator.js`: the full §10 state machine — transparent download-if-missing,
  coalesced concurrent requests (§10.3), idle-unload-then-transparent-reload (§10.4),
  priority-and-recency-based eviction under a tier-scaled coexistence cap (§10.5), and the
  crash-loop guard (§10.7) — 11 unit tests via an injected fake `runnerLauncher`, covering every
  scenario named in §10.9 directly (including a fabricated-but-representative eviction-priority
  case: an active-voice-mode-style pinned runner survives while a lower-priority one gets
  evicted).
- `DefaultRunnerLauncher`: the real `systemd-run --user --scope -p MemoryMax=...` invocation
  per §2's resolved resource-ceiling decision — shells out correctly for whatever `execCommand`
  it's given. **Scope note, not a gap papered over**: it does not itself vendor or invoke
  llama-server/sherpa-onnx — packaging those third-party runtime binaries into the OS image is
  separate mkosi.extra build/packaging work, not application logic, and wasn't undertaken in this
  pass. `_execCommandFor()` is the one function to fill in once those binaries are vendored.
- `LocalAIProvider.js`: implements the exact `AIBackendManager.registerLocalBackend()` handler
  signatures (confirmed from `_buildResolvedExecution()`, not `AIProviderBase`'s different
  cloud-account contract) — `chat`/`streamChat`/`createEmbeddings`/`synthesizeSpeech` fully
  working against any OpenAI-compatible runner HTTP surface, SSE parsing and canonical response
  shaping ported near-verbatim from `AppMageGatewayProvider` per §9's explicit instruction —
  11 unit tests including fragmented tool-call argument reconstruction. `transcribeAudio` throws
  by design (streaming-only STT, §3); `analyzeImage`/`generateImage`/`generateVideo`/etc. throw
  clear "not supported" errors (§9's explicit v1 scope decisions), not silent misbehavior.
- Wired into `AIInferenceService.initialize()` — `registerLocalBackend()` called at boot with a
  computed `qualityTier` (representative of the tier's default LLM pick) and the full local
  capability set. **A real, caught-before-shipping bug**: initially used `providerId: "local"`,
  which collided with `AIBackendManager`'s own generic fallback providerId for *any* unlabeled
  local backend (an existing Ollama-style test double also defaults to it) — broke that
  unrelated test's default-model resolution. Renamed to `"local-ai-engine"` throughout
  (`AICapabilities.js`'s `PROVIDER_CAPABILITY_MAP`/`DEFAULT_MODELS_PER_PROVIDER` keys included);
  confirmed fixed and documented in both files so it isn't rediscovered.
- `AIBackendManager.js`: `qualityTier` now passes through `registerLocalBackend()` →
  `listBackends()` untouched (additive field, omitted rather than defaulted when absent), and
  `getSystemCapabilities()` gained `qualityWarnings` (§8.1) — resolves the actually-routed
  backend per activity (reusing `resolveBackend()`'s own auto/fixed logic) and flags
  `qualityTier: "minimal"` results uniformly across local and cloud backends. **Known
  simplification**: `upgradePath` (§8.2's "local headroom exists" vs. "connect a cloud account"
  distinction) isn't computed yet — needs `LocalModelCatalogService` eligibility access that
  `AIBackendManager` doesn't hold a reference to; flagged rather than guessed. 4 new unit tests
  in `ai-backend-manager.test.js`, all passing alongside the pre-existing 10.

**Explicitly NOT done in this pass (real remaining scope, not oversights)**:
1. **llama-server/sherpa-onnx binary packaging** into `mkosi.extra` — OS image/build-system work,
   a different kind of task than the application logic above.
2. **Orchestrator placement** — spec §2 places it inside `user-session-server@%i`; implemented
   in-process within `system-ui-server` instead for now (tracked deviation, noted in
   `AIInferenceService._initializeLocalBackend()`'s own doc comment).
3. **Settings → AI → Models panel** (§7.1) and **first-download/quality-nudge UI** (§7.3, §8.3) —
   frontend component work, not started.
4. **osPortal resolve-endpoint + shared progress-bridge** (§13 items 2, 5) — cross-team design
   conversation required, not something to build unilaterally against a guessed contract.
5. The `/try`-VM `systemd-firstboot` hang investigation — on hold.

**Live end-to-end LLM validation completed (2026-09-13, AMD APU test laptop)** — real llama-server
binary, real Qwen3-0.6B-Q4_K_M.gguf, real `systemd-run --user --scope` launch with cgroup
ceilings genuinely enforced, real `/v1/chat/completions` inference. Two concrete follow-ups this surfaced:

11. **Vulkan GPU offload did not actually engage on the test laptop** despite `--n-gpu-layers 999` and a
    platform-capabilities probe reporting `gpu.0.vulkan: icd-present` — no Vulkan device-init
    lines appeared in the llama-server startup log, and inference ran CPU-only. Not yet
    root-caused (candidates: RADV/Mesa driver gap on this specific machine, a missing runtime
    Vulkan loader dependency distinct from the ICD file presence the probe checks, or a
    llama.cpp Vulkan-backend init failure that fails silently rather than logging a warning).
    Matters because §3's tiering assumes GPU-tier machines get real GPU acceleration, not a
    silent CPU fallback with no visible signal to the user or `getSystemCapabilities()`.
12. **Qwen3 defaults to "thinking" mode, which can consume an entire small `max_tokens` budget
    on reasoning before any final content is produced** (real measurement: 156 tokens of
    reasoning to answer "Hello!" in five words). `LocalAIProvider` now defaults thinking off via
    `chat_template_kwargs.enable_thinking: false` (confirmed working; the top-level `"thinking"`
    param the AppBuilder reference code sends had zero effect on this llama-server build). This
    should be cross-checked against §3's per-tier `maxNCtx` budgets — a T0/T1 machine that *does*
    want reasoning-mode output for a specific request needs enough context headroom for it, which
    the current tier budgets weren't sized against.

## Local English speech runner for 0.4

Local speech uses the existing per-user Rust runner. English streaming recognition uses Moonshine Small. Phonon 31M q4k sends audio as it is generated. The shell, Settings and model defaults do not change as part of this runner change. The caller owns availability, local-only policy, provider choice, the last 300 ms of microphone audio and persistence of the speed check. A conversation keeps its initial provider. The wake word path remains independent.

The runner uses one private Unix socket per direction, checks peer identity, bounds pending audio and exits after two minutes without use. Recognition runs on a worker and coalesces speculative updates under load. It passes complete audio to Moonshine's detector. The older batch models retain Silero. A new synthesis request cancels the previous stream. A failed or truncated stream is never a successful response. See the wire contract and offline benchmark in `subsystems/web-runtime/local-speech-server/PROTOCOL.md`.
For streaming recognition the queue holds up to 30 seconds of PCM. Send the text message `finalize` to flush a phrase and keep the WebSocket and its keyterms. A recognized phrase ends with its final transcript and `vad_stop`. Use `close` to flush and disconnect. Each queued flush counts as 800 bytes against the backlog.

After the local recognizer connects, the session can request one silent Phonon warm-up over the existing speech socket (`warmup: true`). The runner uses a fixed short phrase and discards the first frame without sending audio to playback. Warm-up skips a busy runner. Speech, a real reply, session stop or a two-second deadline cancels it. A running native calculation can finish its current frame. This step never delays listening, changes the readiness verdict or retries through a network provider.

Streaming Moonshine uses a 0.32 voice probability threshold to retain short continuations after pauses. It may compute a provisional result after 150 ms of quiet within the first eight seconds. It tries at most once per phrase and once per second of audio, only when caught up. The server estimates background noise from the lower fifth of 10 ms energy measurements in up to 300 ms of microphone history. It freezes the estimate when speech starts. After speech, 300 ms of observed quiet ends the phrase and leaves the connection open for the next one. This also works beyond the eight-second preview limit. The server checks the remaining quiet samples against the room estimate, with a minimum noise floor of one 16-bit PCM count to accommodate echo cancellation. A renewed signal, missing confirmation samples or one second without an endpoint triggers full replay. Very soft sounds that resemble steady background noise can still escape detection. Keep sending audio through pauses. A pause of 300 ms or more can split a sentence. After an automatic endpoint the recognizer primes the next stream with 200 ms of zeros. This gives the detector a baseline when the next word starts immediately. The padding never confirms an endpoint.

For local speech the Assistant can join a continuation captured within 1.2 seconds of the preceding final to the same request. The existing fragment hold also covers unfinished requests that local recognition punctuates. Taking back a turn requires an active, unheard reply with no tool dispatched. A stop command stays separate. The check treats every tool as potentially having effects.

### Native Assistant calls

The optional `localSpeechEnabled` preference defaults to false. A native call opened by the button or wake word checks it once. Signed-out, live, installer and web audio sessions keep their existing routes. An installed, signed-in English session needs 1.5 GiB available at opening (both runners together peak at about 400 MiB), the image's verified models and a passing speed result for both runners. The decision has 1.5 seconds cold or 300 ms with both runners ready. Without a current positive result, or on timeout, the existing configured speech route applies. That route can be online. A late local start can serve the next call. The model answering questions is selected independently and may receive recognized words online.

The speed check runs in the background after enabling the preference or after sign-in. It uses synthetic audio and runs on mains power or above 30 percent battery when the computer is quiet. A protected cache records only a digest covering device, executable, architecture, model and voice revisions and thread count, and the speed verdict. The client never downloads a missing bundled voice model. The existing VoiceSelectorRpc offers the 25 bundled Phonon voices through local-ai-engine and uses the same runner for previews. The preference `localSpeechVoice` stores the lowercase name. Missing or unknown names select Zoey.

Calls keep the same history, memory, approvals, summary, diagnostics and turn report as online speech. Existing diagnostics can include recognized words. The new transport and speed check do not log samples, words or keyterms. The private sockets carry PCM, keyterms and speech events. Opening capture overlaps local startup and keeps the first frames until recognition connects. A replacement socket receives the latest 300 ms. Muting discards buffered audio. Existing echo rejection, interruption and thinking pauses apply. Phonon buffers 200 or 450 ms as indicated by the runner, plays by sentence and cancels queued audio on interruption. Both directions share one restart allowance. A failed recovery ends the call without forwarding captured audio or a partial sentence elsewhere. The next call uses the ordinary route.

Implementation additions. The background check is scheduled one minute after session initialization and deferred in one-minute steps during high load, low battery, a voice call or a running Assistant turn. The load gate checks CPU utilization below 35 percent and ten-second CPU and memory pressure below 10 and 1 percent respectively. Initial capture holds at most two seconds of mono 16 kHz PCM in RAM. The live memory reading supplements the boot profile.

### Build and data

The image and full development sync share `scripts/fetch-moonshine.sh`. The image build first runs `scripts/fetch-speech-inputs.mjs`, which fetches what the cache lacks and keeps a file only when its size and SHA-256 match. Run it once before a full development sync. Compilation and staging are offline. The cache is `.runtime/cache/local-speech`, or the absolute path in `APPMAGE_SPEECH_CACHE`:

- `moonshine/` contains the upstream Git repository with commit `d8d8fa29d05ca67441a7719e70099f9f48917a93`. The build checks its Git archive and the architecture-specific ONNX Runtime library against SHA-256 pins.
- `models/moonshine/download.moonshine.ai/model/small-streaming-en/quantized_26_11_02/` contains the eight listed files. The release uses only the listening ABI, with synthesis, text embeddings and speaker identification excluded from its exports.
- `models/phonon-31m-en/` contains the English model, tokenizer, config and licence. `models/phonon-voices/` contains 25 English safetensors. SpeechModels.js holds the file names, byte sizes, revisions and hashes for staging. All are checked before use. A missing or different file stops the build. No model download is started by the runner.

Each Linux speech runner asks the kernel to disable transparent huge pages for its own process before loading models. Large pages can keep sparsely used recognition buffers resident. A refused request leaves the runner available. The offline benchmark reports `AnonHugePages` in KiB alongside PSS.

The session launcher sets a fixed 4 MiB glibc mmap threshold for streaming Moonshine so large temporary buffers can return to the OS. Phonon uses one glibc arena to share freed space between workers. Both retain two compute threads. The settings apply only to these runners. Measure both processes together through the initial check, preview and a conversation. A direct binary probe bypasses the launcher settings.

The immutable files occupy 204,238,388 bytes before compression under `/usr/share/appmage/models/speech`. The newer engine loads its own local ONNX Runtime only for streaming recognition. Sherpa links its existing runtime statically. The streaming model reads initializers directly from read-only mappings, with prepacking, CPU arena and worker spinning disabled. Phonon's Rust tensor loader copies GGUF tensors into private memory. Only process exit guarantees all memory is returned. Measure anonymous and file-backed PSS separately. The two-thread option limits intra-op parallelism per session, not the total count of sleeping threads.

### Validation

Run `just bench-speech` on a prepared checkout. No OS image is needed. Measure deadlines, exact recognition, word errors and private memory on target machines before changing defaults. The synthetic probe only measures the speed of one fixed utterance. A real microphone, speaker echo, cold start, interruptions and a live boot require separate checks.
