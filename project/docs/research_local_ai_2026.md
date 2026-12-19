---
title: Local AI on Consumer Linux Desktops Research
description: September 2026 research notes with explicit unverified-source and model-availability caveats; not a supported model catalog.
guide: architecture
version: 0.1.0
last_updated: 2026-10-21
maturity: concept
document_stage: research
---

# Local AI on Consumer Linux Desktops — 2026 State of the Art

Research reference for AppMageOS's "local AI out of the box" spec. Compiled 2026-09-12.

> **Source-quality caveat, read first:** Much of the 2026 web content on this topic comes from
> SEO/content-mill sites (`localaimaster.com`, `promptquorum.com`, `benchlm.ai`, `morphllm.com`,
> `tinyweights.dev`, etc.) that publish fast, generic "2026 guide" posts. Their qualitative
> guidance (tiering logic, tool comparisons, general VRAM math) is corroborated across many
> independent sources and is trustworthy. Their **specific model names/version numbers dated after
> my Jan-2026 knowledge cutoff** (e.g. "Qwen3.5", "Qwen3.7 Plus", "Gemma 4", "GLM-5.1", "Kimi
> K2.6", "DeepSeek V4 Pro", "Granite 4.1", "Microsoft Aion 1.0", "Z-Image Turbo", "FLUX.2 [klein]")
> are **individually unverified** — treat them as "reportedly shipped by Sep 2026" rather than
> confirmed fact, and re-check exact names/licenses/sizes against the model card before locking
> them into a spec. Everything dated 2025 or earlier (Qwen3, Gemma 3/3n, Phi-4-mini, Llama 4
> Scout/Maverick, SmolLM3, DeepSeek R1/V3, Kokoro-82M, Piper) is within my own training knowledge
> and I'm confident in those specifics.

---

## 1. LLM (chat / agentic tool-use)

Priority: tool-use/function-calling reliability over raw chat quality, since this powers an
OS-level agent, not a chatbot.

### By VRAM/RAM tier

| Tier | Hardware | Model (2026 pick) | Params / Quant | Footprint | License | Why |
|---|---|---|---|---|---|---|
| CPU-only | No GPU, 8–16GB RAM | **Qwen3-4B-Instruct-2507** (or Qwen3.5-4B if verified available) | 4B, Q4_K_M GGUF | ~3–4GB RAM | Apache 2.0 | Best-in-class tool-use/function-calling at 4B (BFCLv3 ~63%, ACEBench ~72%), native 128K context, runs acceptably on CPU with llama.cpp |
| CPU-only, tight RAM | 8GB RAM total | **SmolLM3-3B** or **Phi-4-mini (3.8B)** | 3–3.8B, Q4 | ~2–3GB RAM | Apache 2.0 (SmolLM3) / MIT (Phi-4-mini) | SmolLM3 has genuine 128K context, good for summarization/classification; Phi-4-mini wins on math/logic reasoning at its size |
| Low VRAM GPU | 4–8GB VRAM | **Qwen3-8B** or **Gemma 3 4B / "Gemma 4 E4B"** | 8B / 4B, Q4_K_M | ~5–6GB VRAM | Apache 2.0 | Qwen3-8B: 66% BFCLv3. Gemma's E4B ("effective 4B" elastic architecture) is specifically called out by 2026 sources as the tool-calling pick for constrained hardware |
| Mid VRAM | 8–16GB VRAM | **Qwen3-14B** | 14B, Q4_K_M/Q5_K_M | ~10GB VRAM | Apache 2.0 | Strongest reported coding/tool scores at this size tier, fits comfortably with room for KV cache |
| High VRAM | 16GB+ VRAM | **Llama 4 Scout** (17B active / MoE) or **Qwen3-30B-A3B / 32B** | MoE 17B active or 32B dense, Q4–Q6 | 16–24GB VRAM | Llama 4 Community License (has usage restrictions) / Apache 2.0 (Qwen) | Llama 4 Scout reports ~97% tool-call reliability + native image understanding; Qwen3-32B dense is the safer-license high-end default given Llama's field-of-use restrictions |

**Licensing note:** Llama's community license has restrictions (>700M MAU clause, acceptable-use
policy) that make it a worse default for an OS shipped broadly than Apache-2.0 Qwen/Gemma/SmolLM
or MIT Phi models. **Default recommendation: standardize on the Qwen3 family across all GPU tiers
(4B → 8B → 14B → 32B) for consistency of tool-call format/prompt template, with Gemma 3/3n and
Phi-4-mini as CPU-tier fallbacks.** This also simplifies the OS's prompt-template and tool-schema
code to one family's conventions where possible.

**Newer/agentic-specialist models to evaluate before spec lock (unverified specifics, worth a
license/benchmark check closer to implementation):** GLM-5.x (Zhipu/Z.ai, historically MIT-ish),
Kimi K2.x (Moonshot AI, Modified MIT), DeepSeek V4/R2 (MIT), IBM Granite 4.x (Apache 2.0, notable
tool-calling + HumanEval scores). These skew larger (30B+) and are better suited to the top VRAM
tier or as an optional "power user" download rather than the default.

**Agentic benchmark to track:** BFCL (Berkeley Function-Calling Leaderboard) v3, ACEBench — these
are the standard tool-use benchmarks cited across 2026 sources.

---

## 2. Speech-to-text (STT)

Whisper-family weights remain the dominant open STT model in 2026; the differentiation is entirely
in the **runtime**, not new model architectures (though watch for Voxtral as a newer open
alternative).

| Engine | Backend | Best for | Notes |
|---|---|---|---|
| **whisper.cpp** | GGML, C/C++, zero deps | CPU-only, embedded, real-time/streaming | Runs on CUDA, Vulkan, Metal, and plain CPU. Has built-in `--stream` mode + VAD for push-to-talk/dictation. Best fit for an OS-bundled binary — no Python runtime dependency. |
| **faster-whisper** | CTranslate2 | NVIDIA GPU throughput, batch transcription | 4x faster than reference Whisper on GPU, 2x on CPU; needs a Python/CT2 runtime, heavier to embed than whisper.cpp |
| **distil-whisper** | Same runtimes as above | Max speed, slight accuracy tradeoff | Distilled variant, good for fast draft transcription |
| **WhisperX** | faster-whisper + alignment | Word-level timestamps + speaker diarization | Overkill for a simple voice-command pipeline; relevant if AppMageOS wants dictation with per-word timing or multi-speaker meeting transcription later |

**Model size recommendation:** Whisper **small** (~3.4% WER, ~2GB RAM) as the default for
CPU/low-tier machines; Whisper **medium** (~2.9% WER, ~5GB RAM) as the default once ≥8GB RAM/VRAM
is available. `base`/`tiny` only as a last-resort CPU-only floor.

**Recommendation for AppMageOS: whisper.cpp.** It's dependency-free, already ships CUDA/Vulkan/CPU
backends matching the same GPU-detection story as the LLM runtime, and its native streaming/VAD
support suits an OS-level "press a hotkey and talk to the agent" UX better than a Python-based
alternative that would need its own runtime bundled.

---

## 3. Text-to-speech (TTS)

| Model | Params | License | VRAM/RAM | Voice cloning | Notes |
|---|---|---|---|---|---|
| **Kokoro-82M** | 82M | Apache 2.0 | ~2–3GB VRAM, runs fine on CPU | No (fixed voice bank) | 54 voices, 8 languages incl. English/Spanish/French/Hindi/Japanese/Mandarin/Portuguese/Italian. Tiny, fast, easiest to bundle. **Best default for "OS system voice."** |
| **Piper** | Small (VITS-based, per-voice models ~20-60MB) | MIT | Very low, CPU-only, real-time on a Raspberry Pi class device | No | Already the go-to for embedded/offline assistants (used by Home Assistant, etc.); mature, many pre-trained voices, ONNX-based, trivial to sandbox. Good CPU-tier fallback/complement to Kokoro. |
| **Qwen3-TTS** | — | Apache 2.0 | Moderate | Yes — 3-second clone | Best permissively-licensed option if AppMageOS wants a voice-cloning feature (e.g., "make the OS speak in a custom voice") |
| **XTTS v2** | — | **Non-commercial (Coqui Public Model License)** | Moderate–high | Yes, high quality | Disqualified as a shipped default due to license; fine only as an optional user-installed extra |
| **Orpheus TTS** | — | check before adopting | Moderate | Emotional/expressive speech | Called "the breakthrough model of late 2025" for expressiveness rivaling ElevenLabs; verify license terms before defaulting |

**Recommendation for AppMageOS:** ship **Kokoro-82M** as the default system voice (fast, tiny,
Apache-2.0, good multilingual coverage) with **Piper** as the CPU-floor fallback for the lowest
hardware tier, and leave Qwen3-TTS/Orpheus as optional downloads for users who want voice cloning
or more expressive speech.

---

## 4. Image generation (lower priority)

2026 landscape is a 3-way split by VRAM:

| Tier | Model | VRAM | License | Notes |
|---|---|---|---|---|
| Universal/low-end | SD 1.5 | ~4GB | CreativeML OpenRAIL-M | Runs on anything, lowest quality |
| Sweet spot | SDXL (+ Lightning/Turbo LoRA for 4-step, ~0.5s/image on high-end GPU) | 6–8GB base, 10–12GB w/ ControlNet | OpenRAIL++ | Best quality/VRAM tradeoff for a bundled default |
| Speed-optimized 2026 entrants | Z-Image Turbo (~6B, reportedly Nov 2025) / FLUX.2 [klein] (~4B, reportedly Jan 2026, Apache 2.0) | Lower than full FLUX, still needs verification | Apache 2.0 (klein, if confirmed) | Unverified specifics — check before spec lock |
| Quality king | FLUX.1 [dev] | 10–12GB min, 24GB comfortable | Non-commercial (FLUX.1 dev license) — **not shippable as OS default** | Best quality but license blocks bundling; FLUX.1 [schnell] (Apache 2.0) is the shippable sibling but lower quality |

**Recommendation:** Treat image generation as an **optional, on-demand download** rather than a
default-installed model — it's the heaviest artifact (2-7GB+ per model) of the five capabilities
and least likely to be an "OS-level agent" requirement on day one. If shipped, default to
**SDXL-Turbo/Lightning** (Apache/OpenRAIL, fits 6-8GB) for the mid/high tiers, and skip entirely on
CPU-only and low-VRAM tiers.

---

## 5. Local inference runtimes/engines — comparison

| Engine | Model format | GPU backends | Best for | Fit for OS-bundled service |
|---|---|---|---|---|
| **llama.cpp** | GGUF | CUDA, ROCm (HIP), Vulkan (AMD/Intel/anything), Metal, CANN (Ascend), experimental QNN (Qualcomm) | Single-user, CPU-first, embedded, max control | **Best fit.** Zero heavyweight runtime deps (pure C/C++), mmap-based lazy loading, works across every GPU vendor via Vulkan even without vendor SDKs installed, easiest to sandbox/statically link, most mature OOM/quantization tooling. This is the layer to build the OS service on top of. |
| **Ollama** | Wraps llama.cpp | Auto-detects CUDA/ROCm/Metal/CPU | End-user simplicity, single command `ollama run` | Good reference for **auto-detection UX** (it already does the "pick backend automatically" dance we want) but adds a Go daemon + its own model-registry/pull mechanism on top of llama.cpp — redundant if AppMageOS builds its own model-management layer directly on llama.cpp. Worth borrowing its detection logic, not necessarily its whole stack. |
| **vLLM** | Safetensors/HF | CUDA, ROCm | High-throughput multi-user serving (PagedAttention, continuous batching) | Wrong tool for a single-desktop-user OS agent — it's built for serving many concurrent requests, has heavier Python/CUDA dependency footprint, weaker CPU story. Skip. |
| **ONNX Runtime + onnxruntime-genai** | ONNX (pre-quantized models on HF) | DirectML, CUDA, CPU, (Windows ML / Foundry Local on Windows) | Cross-framework, powers Windows' own local-AI stack (Windows ML, Foundry Local, VS Code AI Toolkit) | Reasonable alternative/complement, especially if AppMageOS wants a single runtime story across LLM+STT+vision, but the model catalog and Linux-GPU-vendor coverage is weaker than llama.cpp's GGUF ecosystem today. Worth revisiting if ORT's Linux non-NVIDIA GPU support matures. |
| **llamafile** | Single self-contained executable (Cosmopolitan + llama.cpp) | CPU + limited GPU | "Runs anywhere with zero prerequisites" | Interesting distribution mechanism (one binary embeds runtime+weights) but not designed to be a long-running managed system service with dynamic model swapping — more a novelty/portability format than an OS backend. Not recommended as the core engine. |
| **MLX** | Apple only | — | N/A | Skip (Apple Silicon only, irrelevant to Linux). |

### Recommendation for AppMageOS

Build a **thin, purpose-written system service on top of llama.cpp** (as a library or via its
server binary) rather than adopting Ollama/vLLM wholesale:

- **GPU vendor detection:** shell out to / link against standard Linux tooling — `lspci -v | grep
  VGA` or sysfs (`/sys/class/drm/*/device/vendor`) for vendor ID (0x10de=NVIDIA, 0x1002=AMD,
  0x8086=Intel), then `nvidia-smi --query-gpu=memory.total --format=csv` (NVIDIA), `rocm-smi
  --showmeminfo vram` (AMD), or Vulkan device enumeration (`vulkaninfo`, cross-vendor) for VRAM
  size. Vulkan enumeration is attractive because it's the one path that works uniformly across
  NVIDIA/AMD/Intel without requiring vendor-specific SDKs to be installed first — matches
  llama.cpp's own Vulkan backend being the universal non-NVIDIA GPU path.
- **CPU/RAM detection:** `/proc/meminfo` (MemAvailable, not MemTotal — accounts for reclaimable
  cache) and `/proc/cpuinfo` / `nproc` for core count, plus checking for AVX2/AVX-512 support
  (matters for llama.cpp CPU kernel selection).
- **Graceful fallback ladder:** CUDA → ROCm → Vulkan → CPU, matching what Ollama already does
  automatically; llama.cpp exposes enough backend-selection surface to replicate this without
  needing Ollama's daemon.
- **Process isolation:** run inference as its own systemd unit (or `systemd-run --scope`),
  confined with cgroups v2 `MemoryMax=`/`MemoryHigh=` to hard-cap RAM the model process can
  consume, `CPUQuota=` if needed, and standard systemd sandboxing directives
  (`ProtectSystem=strict`, `PrivateTmp=`, `NoNewPrivileges=`, `ProtectHome=`, restricted
  `RestrictAddressFamilies=` since a local model process needs no network by default). This gives
  memory-safety-first behavior "for free" via cgroups rather than needing custom OOM-prevention
  logic at the app level — the kernel kills/reclaims the confined process if it exceeds its
  budget instead of taking the desktop down.
- **NPU:** deliberately out of scope for v1 — as of 2026 neither llama.cpp nor Ollama has mature
  NPU support on Linux (Intel NPU/AMD XDNA support in llama.cpp is experimental/PR-stage; even on
  Windows Copilot+ PCs, community reports note the NPU is "barely doing anything" vs. GPU/CPU for
  general LLM inference — NPUs are mostly used for vendor-specific small models like Recall's
  embedding model, not general local-LLM serving). Revisit once upstream NPU backends land.

---

## 6. Hardware tiering scheme

### How others do it

- **Windows Copilot+ PC:** binary gate — NPU ≥40 TOPS, ≥16GB RAM (32GB recommended), ≥256GB SSD.
  As of mid-2026 Microsoft loosened this: local LLM APIs now also run on **non-Copilot+ PCs with
  an RTX 30-series+ GPU and 6GB VRAM**, i.e., they added a GPU-based second eligibility path
  alongside the NPU path — a useful precedent for a "NPU OR sufficient dGPU" tiering philosophy.
- **Apple Intelligence:** device-generation gate (Apple Silicon M-series / A17 Pro+) plus a RAM
  floor — 8GB has been the baseline since 2024/2025, but the newest/most-capable on-device model
  tier requires 12GB RAM (only iPhone 17 Pro/Pro Max/Air as of 2026). This models tiering as
  "capability class" not just pass/fail — worth mirroring (i.e., don't just gate at "runs/doesn't
  run," define which *model size* a device qualifies for).
- **Ollama:** no formal tiers, but community guidance converges on: 8GB VRAM as the realistic
  floor for "good quality without compromise" (7-8B models), ~24GB VRAM before large-context or
  70B-class models become comfortable, and Apple-Silicon-style unified memory changes the math
  (48GB+ unified memory treated like a discrete high tier).

### Proposed AppMageOS tiering scheme

| Tier | Definition | LLM default | STT default | TTS default | Image gen |
|---|---|---|---|---|---|
| **T0 — Minimum** | No dGPU, <8GB RAM | SmolLM3-3B or Phi-4-mini, Q4, CPU | Whisper tiny/base (whisper.cpp) | Piper | Off |
| **T1 — CPU-capable** | No dGPU, 8–16GB RAM | Qwen3-4B-Instruct, Q4_K_M, CPU (llama.cpp AVX2) | Whisper small (whisper.cpp) | Kokoro-82M (CPU) | Off |
| **T2 — Entry GPU** | dGPU/iGPU with 4–8GB VRAM (incl. AMD/Intel via Vulkan) | Qwen3-8B or Gemma-3-4B, Q4_K_M, GPU-offloaded | Whisper small/medium (GPU) | Kokoro-82M (GPU) | Off / SD1.5 opt-in |
| **T3 — Mid GPU** | 8–16GB VRAM | Qwen3-14B, Q4_K_M/Q5_K_M | Whisper medium | Kokoro-82M | SDXL-Turbo opt-in |
| **T4 — High GPU** | 16GB+ VRAM | Qwen3-32B or Llama 4 Scout (MoE), Q4–Q6 | Whisper medium/large-v3 | Kokoro-82M or Qwen3-TTS (cloning) | SDXL / FLUX.1-schnell opt-in |

Notes on the scheme:
- Tier is computed from **max(available VRAM-derived capability, RAM-derived capability)** —
  i.e., a machine with a weak iGPU but 32GB RAM should probably still land in T1, not be forced
  into a GPU tier it can't use; the GPU path should only promote a tier, never be assumed present.
- Use **`MemAvailable`**, not raw installed RAM, and leave explicit headroom (e.g., cap the model
  process's cgroup at 60-70% of `MemAvailable`) so the desktop compositor/other apps aren't
  starved — this is the same spirit as Apple/Microsoft reserving RAM above their stated floors.
- Re-run detection at first boot and whenever RAM/GPU hardware changes (hot-plug eGPU, DIMM
  upgrade) rather than only at OS install time — expose a manual override in settings for power
  users who want to force a smaller/larger model regardless of tier.
- Keep the LLM family consistent (Qwen3 across T1–T4) to minimize prompt-template/tool-schema
  branching in the agent code; only the parameter count/quant changes per tier.

---

## 7. Safety against OOM

Concrete, corroborated techniques from current products/ecosystem:

1. **Pre-flight memory estimation from GGUF metadata.** GGUF headers carry tensor
   shapes/quantization type, so total weight size is computable before any bytes are loaded.
   Combine with KV-cache math: `kv_bytes ≈ 2 × n_layers × hidden_size × n_ctx × bytes_per_value`
   (e.g. a 13B model at 4K context, fp16 KV cache, is roughly +3GB on top of weights) — a service
   should compute weights-size + kv-cache-at-requested-context and refuse/downgrade before calling
   into llama.cpp if that exceeds the cgroup budget.
2. **mmap-based lazy loading.** llama.cpp defaults to `mmap` for weights, so pages load on demand
   and the OS page cache can evict under pressure instead of hard-OOMing — the load looks
   "instant" and memory is only committed as layers are actually touched. Explicitly **do not**
   use `--mlock` on memory-constrained systems (it pins the whole model resident and defeats the
   safety valve); reserve mlock for high-tier machines where you want to guarantee no swap
   thrashing.
3. **Quantization fallback ladder.** If the preferred quant (e.g. Q5_K_M) doesn't fit the
   estimated budget, step down automatically (Q5→Q4_K_M→Q4_K_S→Q3_K_M...) rather than failing
   outright, and reduce `n_gpu_layers` (partial offload) before giving up on GPU acceleration
   entirely and falling back to CPU-only.
4. **Idle-model unloading.** Keep an LRU/idle-timeout unloader in the service (Ollama does this by
   default, unloading a model after a few minutes of inactivity) so a desktop agent used
   intermittently doesn't permanently pin RAM/VRAM; reload on next request (mmap makes reload
   fast if the OS page cache still has it warm).
5. **cgroup v2 hard memory ceilings** (`MemoryMax`) as the last line of defense — even if
   estimation is wrong, the kernel kills the confined inference process rather than triggering a
   system-wide OOM-killer lottery that could take out unrelated desktop processes. Pair with
   `MemoryHigh` (soft throttle point below `MemoryMax`) to get back-pressure/reclaim before a hard
   kill.
6. **Context-length capping per tier.** Don't let a user (or the agent itself) request a context
   window the tier can't afford — expose a per-tier max `n_ctx`, and use quantized KV cache
   (`--cache-type-k q8_0 --cache-type-v q8_0` equivalent) to stretch usable context within a given
   memory budget on low tiers.
7. **Explicit `n_ctx`/`n_gpu_layers`, never rely on library defaults** — several 2026 write-ups
   flag `n_ctx=512` (llama.cpp default) as too small for real use and a fixed/guessed
   `n_gpu_layers` as a common cause of edge-device OOMs; the service should always compute and
   pass these explicitly per the tiering/estimation logic above rather than trust defaults.

---

## Summary of concrete defaults to carry into the spec

- **Inference engine:** llama.cpp (GGUF), wrapped in a purpose-built AppMageOS system service —
  not Ollama/vLLM wholesale, but borrow Ollama's auto-detection UX philosophy.
- **LLM family:** Qwen3 (Apache 2.0) across all tiers — 4B (CPU) / 8B (T2) / 14B (T3) / 32B or
  MoE (T4) — with Gemma 3/3n and Phi-4-mini as CPU-floor alternates.
- **STT:** whisper.cpp, Whisper small→medium depending on tier.
- **TTS:** Kokoro-82M default, Piper as CPU-floor fallback, Qwen3-TTS optional for voice cloning.
- **Image gen:** optional/opt-in only, SDXL-Turbo as the shippable default if enabled; avoid
  FLUX.1-dev (license) and default to FLUX.1-schnell (Apache 2.0) or SDXL family instead.
- **Isolation:** systemd unit + cgroups v2 `MemoryMax`/`MemoryHigh` + standard sandboxing
  directives per model-serving process.
- **OOM defense:** GGUF-metadata size estimate + KV-cache math computed pre-load, mmap (no
  mlock on low tiers), quant/offload fallback ladder, idle unload, cgroup hard ceiling as backstop.
- **Tiering:** 5-tier scheme (T0–T4) keyed on `MemAvailable` RAM and Vulkan-enumerated VRAM,
  re-evaluated at runtime with manual override, GPU detection via sysfs vendor ID + Vulkan device
  query (vendor-neutral) with vendor tool fallback (nvidia-smi/rocm-smi) for precise VRAM figures.

---

## Sources

LLM / tool-use:
- [The Best Open Source and Open-Weight LLM Models to Run Locally in 2026](https://huggingface.co/blog/daya-shankar/open-source-llm-models-to-run-locally)
- [Best Open-Source LLM Models in 2026: Coding, Local, Agentic AI, Benchmarks, and License](https://huggingface.co/blog/daya-shankar/open-source-llms)
- [7 Best Small Language Models Under 10B Parameters in 2026](https://www.labellerr.com/blog/best-small-language-models-under-10b-parameters/)
- [Best Small Language Models 2026: Top SLMs Ranked (1B-14B)](https://localaimaster.com/blog/small-language-models-guide-2026)
- [Best Open-Weight AI Models 2026: Llama 4, Qwen3, Gemma 3](https://vucense.com/dev-corner/best-open-weight-ai-models-2026/)
- [Qwen3: Think Deeper, Act Faster (Qwen blog)](https://qwenlm.github.io/blog/qwen3/)
- [Qwen3.5 small models: Everything you need to know | Artificial Analysis](https://artificialanalysis.ai/articles/qwen3-5-small-models)
- [Qwen3 Instruct vs Thinking vs Coder: Model Selection Guide](https://fireworks.ai/blog/qwen-3-decoded)
- [Best Tool Use & Function Calling Models (September 2026) | BenchLM.ai](https://benchlm.ai/best/tool-use)
- [The Best Open-Source Small Language Models (SLMs) in 2026 | BentoML](https://www.bentoml.com/blog/the-best-open-source-small-language-models)
- [10 Small Language Models to Know in 2026 | Turing Post](https://www.turingpost.com/p/slmslist)
- [Best CPU-only local LLMs in 2026 | Popular AI](https://www.popularai.org/p/best-cpu-only-local-llm-2026)
- [The Best Small Language Models in 2026 | TinyWeights.dev](https://tinyweights.dev/posts/best-small-language-models-2026/)

STT:
- [faster-whisper vs whisper.cpp vs OpenAI Whisper (2026)](https://codersera.com/blog/faster-whisper-vs-whisper-cpp-speech-to-text-2026/)
- [How to Run Whisper on a Local CPU in 2026 | SmartScope](https://smartscope.blog/en/generative-ai/foundations/whisper-local-cpu-implementation/)
- [Self-Hosted Whisper in 2026: Local AI Transcription Guide](https://www.digitalapplied.com/blog/local-speech-to-text-whisper-self-hosted-transcription-2026)
- [Whisper.cpp vs faster-whisper 2026: STT Speed Test](https://www.promptquorum.com/power-local-llm/local-whisper-stt-comparison-2026)
- [Voxtral vs Whisper 2026: WER Benchmarks, Streaming & Hardware](https://weesperneonflow.ai/en/blog/2026-03-31-voxtral-whisper-open-source-speech-models-comparison-2026/)

TTS:
- [Best Local TTS Models in 2026: 63 Open Voice Models | LocalClaw](https://localclaw.io/blog/local-tts-guide-2026)
- [Kokoro TTS Local Setup (2026): Tiny 82M Open Voice Model](https://localaimaster.com/blog/kokoro-tts-local-setup)
- [Kokoro vs XTTS vs Chatterbox: Best Local TTS in 2026?](https://localaimaster.com/blog/kokoro-vs-xtts-vs-chatterbox)
- [Kokoro vs Piper vs XTTS v2: Local Text to Speech (2026)](https://contracollective.com/blog/kokoro-vs-piper-vs-xtts-local-text-to-speech-m5-max-2026)

Image gen:
- [Best GPU for AI Image Generation 2026 | Spheron Blog](https://www.spheron.network/blog/best-gpu-ai-image-generation-2026/)
- [Image Generation VRAM Requirements 2026 | Will It Run AI](https://willitrunai.com/blog/image-generation-vram-guide-2026)
- [Best Local AI Image Models 2026: FLUX vs SDXL vs Qwen](https://localaimaster.com/blog/best-local-image-models-compared)
- [SDXL vs FLUX (2026): Which to Run Locally + VRAM](https://localaimaster.com/blog/sdxl-vs-flux-local)

Runtimes:
- [Ollama vs llama.cpp vs vLLM: Which Should You Use in 2026? | DEV Community](https://dev.to/thurmon_demich/ollama-vs-llamacpp-vs-vllm-which-should-you-use-in-2026-10gp)
- [Ollama vs vLLM vs llama.cpp: Local Inference Server Comparison (2026)](https://d-central.tech/ollama-vs-vllm-vs-llama-cpp/)
- [llama.cpp vs Ollama vs vLLM 2026: Speed, Batching & GPU Benchmarks](https://www.promptquorum.com/local-llms/llamacpp-vs-ollama-vs-vllm)
- [Ollama Hardware Selection Guide: VRAM, Quantization](https://eastondev.com/blog/en/posts/ai/20260528-ollama-hardware-guide/)
- [Ollama VRAM Requirements: Complete 2026 Guide](https://localllm.in/blog/ollama-vram-requirements-for-local-llms)
- [Performance of llama.cpp with Vulkan (GitHub Discussion #10879)](https://github.com/ggml-org/llama.cpp/discussions/10879)
- [llama.cpp docs/build.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md)
- [Comparing llama.cpp GPU Performance: CUDA, ROCm, Vulkan](https://knightli.com/en/2026/04/23/llama-cpp-gpu-benchmark-cuda-rocm-vulkan-scoreboard/)
- [Support for Intel NPU and Intel Arc GPU acceleration in llama.cpp (Discussion #15883)](https://github.com/ggml-org/llama.cpp/discussions/15883)
- [Run LLMs Locally on ARM: Ollama & llama.cpp on RK3588 [2026]](https://turingpi.com/run-llm-locally-arm-rk3588-ollama-llama-cpp/)
- [Your AI PC's NPU Is Barely Doing Anything (2026)](https://www.redrag.in/2026/07/AI-PC-Laptop-NPU-Ollama-LM-Studio.html)
- [llamafile vs Ollama 2026](https://www.kunalganglani.com/blog/ollama-vs-llamafile)
- [onnxruntime-genai (GitHub)](https://github.com/microsoft/onnxruntime-genai)
- [Run LLMs and other generative models using ONNX Runtime and Windows ML | Microsoft Learn](https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/run-genai-onnx-models)

Hardware tiering:
- [Microsoft Copilot+ PCs Explained: 2026 Hardware Guide](https://acemagic.com/blogs/about-ace-mini-pc/microsoft-copilot-plus-pcs-explained)
- [Microsoft brings Windows 11's local AI to RTX 30+ PCs with 6GB vRAM](https://www.windowslatest.com/2026/06/11/microsoft-is-killing-the-copilot-pc-advantage-brings-windows-11s-local-ai-to-rtx-30-pcs-with-6gb-vram/)
- [AI PCs and NPUs in 2026: Can They Really Run Local AI?](https://www.digitalapplied.com/blog/ai-pc-npu-copilot-plus-local-ai-2026-buyers-guide)
- [Apple Intelligence Requirements 2025: Supported Devices & OS](https://medium.com/@basuki.utomo/apple-intelligence-requirements-2025-supported-devices-os-d3a1cd07dea3)
- [Apple's Most Powerful On-Device AI Now Requires iPhone 17 Pro or iPhone Air](https://www.macrumors.com/2026/06/08/most-powerful-on-device-ai-now-requires-iphone-17-pro-or-air/)

OOM safety / process isolation:
- [llama.cpp Out of Memory (OOM) Error: Fix It | Markaicode](https://markaicode.com/errors/llamacpp-out-of-memory-fix/)
- [llama.cpp Segmentation Fault: Fix GPU OOM, mmap & Corrupted GGUF Errors](https://markaicode.com/errors/llamacpp-segmentation-fault-fix/)
- [GGUF Quantization for Fast and Memory-Efficient Inference](https://kaitchup.substack.com/p/gguf-quantization-for-fast-and-memory?open=false)
- [Running LLM Inference Safely with Docker Sandboxes and Model Runner](https://medium.com/@pavan4devops/running-llm-inference-safely-with-docker-sandboxes-and-model-runner-2dfc0b1f91c4)
- [Part 4: Securing and Operating a Private LLM System | Vegard IT](https://vegardit.com/en/blog/running-llms-locally-security/)
- [Configure Linux cgroups v2 memory limits with systemd | Binadit](https://binadit.com/tutorials/configure-linux-memory-cgroups-v2-with-systemd-for-advanced-process-isolation-and-resource-control)
- [Configure systemd service resource limits | Binadit](https://binadit.com/tutorials/configure-systemd-service-resource-limits-and-security-isolation)

GPU detection:
- [How to get graphics card (GPU) information on Linux | BinaryTides](https://www.binarytides.com/linux-get-gpu-information/)
- [Check and Monitor Active GPU in Linux | Baeldung on Linux](https://www.baeldung.com/linux/check-monitor-active-gpu)
- [How to See GPU VRAM Usage on Linux 2026: NVIDIA & AMD Guide](https://www.propelrc.com/gpu-vram-usage-on-linux/)
