// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalog.js
//
// Bundled fallback copy of the local-AI model catalog (local-ai-engine-architecture.md §4).
// This is metadata only, not model weights -- first boot works fully offline for
// eligibility/tiering purposes even if osPortal's live catalog sync (§13 open item 5) isn't
// reachable yet; actual model bytes still need network per §5/§10.2.
//
// Schema per entry: id, kind (llm|embed|stt|tts|image), family, license, qualityTier
// (minimal|standard|premium -- drives the "connect a better model" nudge, §8), variants[]
// (quant/ramRequiredMB/vramRequiredMB/hfRepo/hfFile or hfFiles), capabilities[], notes.
//
// Model picks match the tiering table in §3. Exact 2026 release names/licenses should be
// re-verified against the model card at implementation time (§13 item 6) before this is
// treated as final for a real release build.

export const LOCAL_MODEL_CATALOG = [
  // ---- LLM: Qwen3 family across every tier for one consistent tool-schema/prompt template ----
  {
    // hfRepo/hfFile verified live against the real HuggingFace repo listing (2026-09-12) --
    // Qwen's own official repo only ships Q8_0 for this size; unsloth's repo has the full quant
    // ladder including Q4_K_M. Confirms §13 item 6's caution: guessed filenames were wrong
    // before this check (was "Qwen/Qwen3-0.6B-GGUF" / "qwen3-0.6b-q4_k_m.gguf", neither real).
    id: "qwen3-0.6b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "minimal",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 500, vramRequiredMB: 450, hfRepo: "unsloth/Qwen3-0.6B-GGUF", hfFile: "Qwen3-0.6B-Q4_K_M.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 32768,
    notes: "Superseded as the T0 default by lfm2.5-1.2b-instruct (2026-09-14, real head-to-head on a T1 test laptop: faster prompt processing, same generation speed, comparable quality, and -- the actual trigger -- didn't need the repeat_penalty workaround this model's own in-context repetition-lock-in bug required). Kept in the catalog as a known-working fallback.",
  },
  {
    // Real head-to-head against qwen3-0.6b, Qwen3.5-0.8B, Gemma4-E2B, and LFM2.5-1.2B-Thinking,
    // live on a test laptop (2026-09-14): same stuck-conversation context that locked
    // qwen3-0.6b into repeating "Hi!" verbatim regardless of the question -- this model (and
    // every other current candidate) answered it correctly with no repeat_penalty needed at
    // all. Fastest prompt processing of every candidate tested (213 tok/s vs qwen3-0.6b's own
    // baseline), comparable generation speed. Liquid AI positions this Instruct variant
    // (explicitly NOT the sibling "-Thinking" checkpoint, which burned 608 tokens/25s of
    // chain-of-thought on a trivial one-line reply -- same failure mode already documented for
    // Qwen3's thinking mode in LocalAIProvider.js) for agentic/tool-use tasks specifically,
    // matching this catalog's own tool-agent capability tag.
    id: "lfm2.5-1.2b-instruct", kind: "llm", family: "lfm2", license: "lfm-open-license-v1", qualityTier: "minimal",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 750, vramRequiredMB: 700, hfRepo: "LiquidAI/LFM2.5-1.2B-Instruct-GGUF", hfFile: "LFM2.5-1.2B-Instruct-Q4_K_M.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 32768,
    notes: "T0 (~4GB RAM) AND T1 (5-8GB RAM) default. Live-tested end-to-end (chat + tool-calling) on a T1 test laptop, 2026-09-14 -- beat qwen3-1.7b head-to-head in the same benchmark.",
  },
  {
    // Real bug caught live (2026-09-15): the previous `hfFile: "qwen3-1.7b-q4_k_m.gguf"` 404'd
    // outright -- verified against the real HF API listing (huggingface.co/api/models/Qwen/
    // Qwen3-1.7B-GGUF), this repo only ever published a single Q8_0 file (1,834,426,016 bytes),
    // never a Q4_K_M quant at all. Same guessed-filename mistake class as the earlier dead TTS
    // download URL. ramRequiredMB recomputed from the real file size (~1750MB weights); this
    // pushes it right to the edge of/over T1's 2560MB cgroup ceiling once
    // RUNNER_MEMORY_SAFETY_MULTIPLIER (1.5x) is applied -- an honest ineligibility, not a bug,
    // for a model that's already superseded and fallback-only.
    id: "qwen3-1.7b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "minimal",
    variants: [{ quant: "Q8_0", ramRequiredMB: 1750, vramRequiredMB: 1750, hfRepo: "Qwen/Qwen3-1.7B-GGUF", hfFile: "Qwen3-1.7B-Q8_0.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 32768,
    notes: "Superseded as the T1 default by lfm2.5-1.2b-instruct (2026-09-15, same live laptop benchmark that already superseded qwen3-0.6b for T0). Kept in the catalog as a known-working fallback, though its only real quant (Q8_0) may not fit smaller T1 machines.",
  },
  {
    id: "qwen3-4b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 3200, vramRequiredMB: 3000, hfRepo: "Qwen/Qwen3-4B-GGUF", hfFile: "qwen3-4b-q4_k_m.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T2 CPU-path default.",
  },
  {
    id: "qwen3-8b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [
      { quant: "Q4_K_M", ramRequiredMB: 6200, vramRequiredMB: 5800, hfRepo: "Qwen/Qwen3-8B-GGUF", hfFile: "qwen3-8b-q4_k_m.gguf" },
      { quant: "Q5_K_M", ramRequiredMB: 7400, vramRequiredMB: 7000, hfRepo: "Qwen/Qwen3-8B-GGUF", hfFile: "qwen3-8b-q5_k_m.gguf" },
    ],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T2 GPU-offloaded default.",
  },
  {
    id: "qwen3-14b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 10500, vramRequiredMB: 10000, hfRepo: "Qwen/Qwen3-14B-GGUF", hfFile: "qwen3-14b-q4_k_m.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T3 default.",
  },
  {
    id: "qwen3-32b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "premium",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 20000, vramRequiredMB: 19000, hfRepo: "Qwen/Qwen3-32B-GGUF", hfFile: "qwen3-32b-q4_k_m.gguf" }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T4 default.",
  },

  // ---- Embed: all-MiniLM-L6-v2 floor, scaling to bge/mxbai (§3, added per review) ----
  // The upstream repos publish no GGUF; these are community GGUF conversions of the same
  // weights (same licenses), checked to resolve 2026-12-03 -- the earlier file names 404ed.
  {
    id: "all-minilm-l6-v2", kind: "embed", family: "sentence-transformers", license: "apache-2.0", qualityTier: "minimal",
    variants: [{ quant: "fp16", ramRequiredMB: 90, vramRequiredMB: 60, hfRepo: "leliuga/all-MiniLM-L6-v2-GGUF", hfFile: "all-MiniLM-L6-v2.F16.gguf" }],
    capabilities: ["embeddings"], contextMax: 256,
    notes: "T0/T1 default -- tiny, fast, the standard lightweight sentence-embedding floor.",
  },
  {
    id: "bge-small-en-v1.5", kind: "embed", family: "bge", license: "mit", qualityTier: "standard",
    variants: [{ quant: "fp16", ramRequiredMB: 130, vramRequiredMB: 100, hfRepo: "CompendiumLabs/bge-small-en-v1.5-gguf", hfFile: "bge-small-en-v1.5-f16.gguf" }],
    capabilities: ["embeddings"], contextMax: 512,
    notes: "T1/T2 default.",
  },
  {
    id: "mxbai-embed-large", kind: "embed", family: "mxbai", license: "apache-2.0", qualityTier: "premium",
    variants: [{ quant: "q8_0", ramRequiredMB: 450, vramRequiredMB: 400, hfRepo: "ChristianAzinn/mxbai-embed-large-v1-gguf", hfFile: "mxbai-embed-large-v1.Q8_0.gguf" }],
    capabilities: ["embeddings"], contextMax: 512,
    notes: "T3/T4 default -- matches Appbuilder's own reference default.",
  },

  // ---- STT: Moonshine via sherpa-onnx's OfflineRecognizer + a bundled Silero VAD for
  // segmentation (§3) -- sherpa-onnx only exposes Moonshine as an offline/batch model (no
  // OnlineRecognizer support), verified against the crate's own OfflineMoonshineModelConfig
  // (subsystems/web-runtime/local-speech-server) and confirmed against the real k2-fsa/csukuangfj
  // HF conversions, 2026-09-13 -- corrects an earlier guess (`moonshine-tiny-encoder.onnx` /
  // `-decoder.onnx` / `-tokens.txt`, a 3-file layout that doesn't match any real Moonshine
  // conversion). "Streaming" here means VAD-segmented + fast offline decode per utterance, not
  // Deepgram-style word-by-word partials -- a real, disclosed limitation of this model family.
  {
    id: "moonshine-tiny", kind: "stt", family: "moonshine", license: "mit", qualityTier: "minimal",
    variants: [{ quant: "int8", ramRequiredMB: 100, vramRequiredMB: 80, hfRepo: "csukuangfj/sherpa-onnx-moonshine-tiny-en-int8", hfFiles: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"] }],
    capabilities: ["stt", "stt-realtime"], languages: ["en"],
    notes: "T0 default. VAD-segmented offline decode, not true word-by-word streaming (§3).",
  },
  {
    id: "moonshine-base", kind: "stt", family: "moonshine", license: "mit", qualityTier: "standard",
    variants: [{ quant: "int8", ramRequiredMB: 250, vramRequiredMB: 200, hfRepo: "csukuangfj/sherpa-onnx-moonshine-base-en-int8", hfFiles: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"] }],
    capabilities: ["stt", "stt-realtime"], languages: ["en"],
    notes: "T1/T2 default.",
  },

  // ---- TTS: Piper CPU floor via sherpa-onnx's VITS runner, Kokoro default once there's room
  // (§3). sherpa-onnx distributes each piper voice conversion as ONE .tar.bz2 archive containing
  // the onnx model + tokens.txt + an espeak-ng-data/ directory together (not the bare
  // {onnx, onnx.json} pair a raw Piper release ships, and not separately downloadable loose
  // files). `archive: true` tells LocalModelDownloadService to extract it after download; the
  // internal directory-name-matches-archive-name layout below is live-verified against the real
  // archive contents (2026-09-13, direct download + tar listing) -- confirmed correct.
  // `downloadUrl` overrides the default hfRepo/resolve/main derivation: the HF repo of the same
  // name only carries the loose, unbundled files (404s for the .tar.bz2 path) -- the bundled
  // archive is only published as a GitHub release asset. hfRepo/hfFile are kept for their
  // metadata role (display name, cache/final file naming), just not used to build the fetch URL
  // here.
  {
    id: "piper-en-single", kind: "tts", family: "piper", license: "mit", qualityTier: "minimal",
    variants: [{ quant: "onnx", ramRequiredMB: 60, vramRequiredMB: 40, hfRepo: "csukuangfj/vits-piper-en_US-lessac-medium", hfFile: "vits-piper-en_US-lessac-medium.tar.bz2", downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2", archive: true, archiveDir: "vits-piper-en_US-lessac-medium", vitsModel: "en_US-lessac-medium.onnx", vitsTokens: "tokens.txt", vitsDataDir: "espeak-ng-data" }],
    capabilities: ["tts"], languages: ["en"],
    notes: "T0/T1 default -- tens of MB, CPU-only, real-time on very modest hardware.",
  },
  {
    id: "kokoro-82m", kind: "tts", family: "kokoro", license: "apache-2.0", qualityTier: "standard",
    variants: [{ quant: "int8", ramRequiredMB: 300, vramRequiredMB: 250, hfRepo: "hexgrad/Kokoro-82M", hfFiles: ["kokoro-v1.onnx", "voices.bin"] }],
    capabilities: ["tts"], languages: ["en", "es", "fr", "hi", "ja", "zh", "pt", "it"],
    notes: "T2+ default -- 54 voices, 8 languages. Real footprint needs empirical verification (§13 item 4).",
  },
];

/** Every distinct catalog id, for quick existence checks without importing the whole array shape. */
export const LOCAL_MODEL_IDS = new Set(LOCAL_MODEL_CATALOG.map((entry) => entry.id));

export function getCatalogEntry(id) {
  return LOCAL_MODEL_CATALOG.find((entry) => entry.id === id) || null;
}

export function getCatalogEntriesByKind(kind) {
  return LOCAL_MODEL_CATALOG.filter((entry) => entry.kind === kind);
}
