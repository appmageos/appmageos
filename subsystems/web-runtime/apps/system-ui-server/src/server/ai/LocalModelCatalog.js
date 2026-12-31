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
// `retired: { replacedBy }`: no longer offered. It is neither listed nor downloaded any more; a computer that has it
// goes on using it. Its entry stays, because root checks files against this list. It comes last, so that a
// downloaded model that is still offered is chosen first.
//
// Each file names its SHA-256, and a HuggingFace file its revision: every account on the computer uses a
// downloaded model, so only the exact file listed here is installed (LocalModelDownloadService). A new model
// or a newer file needs both; tests/local-model-download-service.test.js fails on a file without them.
//
// Model picks match the tiering table in §3. Exact 2026 release names/licenses should be
// re-verified against the model card at implementation time (§13 item 6) before this is
// treated as final for a real release build.

import { SPEECH_MODELS } from "./SpeechModels.js";

export const LOCAL_MODEL_CATALOG = [
  // ---- LLM: Qwen3 family across every tier for one consistent tool-schema/prompt template ----
  {
    // hfRepo/hfFile verified live against the real HuggingFace repo listing (2026-09-12) --
    // Qwen's own official repo only ships Q8_0 for this size; unsloth's repo has the full quant
    // ladder including Q4_K_M. Confirms §13 item 6's caution: guessed filenames were wrong
    // before this check (was "Qwen/Qwen3-0.6B-GGUF" / "qwen3-0.6b-q4_k_m.gguf", neither real).
    id: "qwen3-0.6b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "minimal",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 500, vramRequiredMB: 450, hfRepo: "unsloth/Qwen3-0.6B-GGUF", hfRevision: "50968a4468ef4233ed78cd7c3de230dd1d61a56b", hfFile: "Qwen3-0.6B-Q4_K_M.gguf", sha256: { "Qwen3-0.6B-Q4_K_M.gguf": "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a" } }],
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
    id: "lfm2.5-1.2b-instruct", kind: "llm", family: "lfm2", license: "lfm1.0", qualityTier: "minimal",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 750, vramRequiredMB: 700, hfRepo: "LiquidAI/LFM2.5-1.2B-Instruct-GGUF", hfRevision: "8ed288026e23958ad9dfa92d53ed773a8eee7125", hfFile: "LFM2.5-1.2B-Instruct-Q4_K_M.gguf", sha256: { "LFM2.5-1.2B-Instruct-Q4_K_M.gguf": "b1b3de114215d9507409a662a501a631095a479a419584e8a2ded6304b19b4f5" } }],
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
    variants: [{ quant: "Q8_0", ramRequiredMB: 1750, vramRequiredMB: 1750, hfRepo: "Qwen/Qwen3-1.7B-GGUF", hfRevision: "90862c4b9d2787eaed51d12237eafdfe7c5f6077", hfFile: "Qwen3-1.7B-Q8_0.gguf", sha256: { "Qwen3-1.7B-Q8_0.gguf": "061b54daade076b5d3362dac252678d17da8c68f07560be70818cace6590cb1a" } }],
    capabilities: ["chat", "tool-agent"], contextMax: 32768,
    notes: "Superseded as the T1 default by lfm2.5-1.2b-instruct (2026-09-15, same live laptop benchmark that already superseded qwen3-0.6b for T0). Kept in the catalog as a known-working fallback, though its only real quant (Q8_0) may not fit smaller T1 machines.",
  },
  {
    id: "qwen3-4b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 3200, vramRequiredMB: 3000, hfRepo: "Qwen/Qwen3-4B-GGUF", hfRevision: "bc640142c66e1fdd12af0bd68f40445458f3869b", hfFile: "Qwen3-4B-Q4_K_M.gguf", sha256: { "Qwen3-4B-Q4_K_M.gguf": "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5" } }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T2 CPU-path default.",
  },
  {
    id: "qwen3-8b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [
      { quant: "Q4_K_M", ramRequiredMB: 6200, vramRequiredMB: 5800, hfRepo: "Qwen/Qwen3-8B-GGUF", hfRevision: "7c41481f57cb95916b40956ab2f0b139b296d974", hfFile: "Qwen3-8B-Q4_K_M.gguf", sha256: { "Qwen3-8B-Q4_K_M.gguf": "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785" } },
      { quant: "Q5_K_M", ramRequiredMB: 7400, vramRequiredMB: 7000, hfRepo: "Qwen/Qwen3-8B-GGUF", hfRevision: "7c41481f57cb95916b40956ab2f0b139b296d974", hfFile: "Qwen3-8B-Q5_K_M.gguf", sha256: { "Qwen3-8B-Q5_K_M.gguf": "068bae163faa96ad48032daf4e071a6a28fe67d8dcc95367609c2ff165e52738" } },
    ],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T2 GPU-offloaded default.",
  },
  {
    id: "qwen3-14b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "standard",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 10500, vramRequiredMB: 10000, hfRepo: "Qwen/Qwen3-14B-GGUF", hfRevision: "530227a7d994db8eca5ab5ced2fb692b614357fd", hfFile: "Qwen3-14B-Q4_K_M.gguf", sha256: { "Qwen3-14B-Q4_K_M.gguf": "500a8806e85ee9c83f3ae08420295592451379b4f8cf2d0f41c15dffeb6b81f0" } }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T3 default.",
  },
  {
    id: "qwen3-32b", kind: "llm", family: "qwen3", license: "apache-2.0", qualityTier: "premium",
    variants: [{ quant: "Q4_K_M", ramRequiredMB: 20000, vramRequiredMB: 19000, hfRepo: "Qwen/Qwen3-32B-GGUF", hfRevision: "938a7432affaec9157f883a87164e2646ae17555", hfFile: "Qwen3-32B-Q4_K_M.gguf", sha256: { "Qwen3-32B-Q4_K_M.gguf": "efd971561896866f0e910cce52761ca77b1b138090c7f15fe284676d57d1f689" } }],
    capabilities: ["chat", "tool-agent"], contextMax: 131072,
    notes: "T4 default.",
  },

  // ---- Embed: all-MiniLM-L6-v2 floor, scaling to bge/mxbai (§3, added per review) ----
  // The upstream repos publish no GGUF; these are community GGUF conversions of the same
  // weights (same licenses), checked to resolve 2026-12-03 -- the earlier file names 404ed.
  {
    id: "all-minilm-l6-v2", kind: "embed", family: "sentence-transformers", license: "apache-2.0", qualityTier: "minimal",
    variants: [{ quant: "fp16", ramRequiredMB: 90, vramRequiredMB: 60, downloadBytes: 45949216, hfRepo: "leliuga/all-MiniLM-L6-v2-GGUF", hfRevision: "ddf2e25d5b8530422e7b14aa39f33a657ff9aec0", hfFile: "all-MiniLM-L6-v2.F16.gguf", sha256: { "all-MiniLM-L6-v2.F16.gguf": "797b70c4edf85907fe0a49eb85811256f65fa0f7bf52166b147fd16be2be4662" } }],
    capabilities: ["embeddings"], contextMax: 256,
    notes: "T0/T1 default -- tiny, fast, the standard lightweight sentence-embedding floor.",
  },
  {
    id: "bge-small-en-v1.5", kind: "embed", family: "bge", license: "mit", qualityTier: "standard",
    variants: [{ quant: "fp16", ramRequiredMB: 130, vramRequiredMB: 100, downloadBytes: 67308128, hfRepo: "CompendiumLabs/bge-small-en-v1.5-gguf", hfRevision: "d32f8c040ea3b516330eeb75b72bcc2d3a780ab7", hfFile: "bge-small-en-v1.5-f16.gguf", sha256: { "bge-small-en-v1.5-f16.gguf": "f0b2fef971e8366438bfd2d9aefea1b0115919389448806d290237f638bae999" } }],
    capabilities: ["embeddings"], contextMax: 512,
    notes: "T1/T2 default.",
  },
  {
    id: "mxbai-embed-large", kind: "embed", family: "mxbai", license: "apache-2.0", qualityTier: "premium",
    variants: [{ quant: "q8_0", ramRequiredMB: 450, vramRequiredMB: 400, hfRepo: "ChristianAzinn/mxbai-embed-large-v1-gguf", hfRevision: "3ec6d46af11ba2b982d8c6a1e11183c4995f76a7", hfFile: "mxbai-embed-large-v1.Q8_0.gguf", sha256: { "mxbai-embed-large-v1.Q8_0.gguf": "bcdebca12aa16c0e51d166d97e4776efd46f905952b0c9acb968976eba2619f3" } }],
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
    // protected-place: model files to download ("tokens.txt" is a vocabulary)
    variants: [{ quant: "int8", ramRequiredMB: 100, vramRequiredMB: 80, hfRepo: "csukuangfj/sherpa-onnx-moonshine-tiny-en-int8", hfRevision: "bf2b762c076d8ea61e2af0b3851c9564fb77552e", hfFiles: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"],
      sha256: {
        "preprocess.onnx": "f33addce61a143460fe753b5ee5b7db255e5140b5b779c065b94f6c83ff0bf4e",
        "encode.int8.onnx": "8774dfba578de027ec6595c2c654a0836434489bc963a0db124a7f181f571acb",
        "uncached_decode.int8.onnx": "216737000dd5881a17aa043f6bbd286add33e4c3b0ae257153e2ec15438bdc41",
        "cached_decode.int8.onnx": "2aff28bba6a03d8dcf5c9feac45462629bae37317442299f28115ad09da773f6",
        // protected-place: the hash of a model file; "tokens.txt" is the speech model's vocabulary
        "tokens.txt": "1165c2aeb9f72f457a83be2d459a09054f27490acd9b41bd43794dfd25e296ea",
      } }],
    capabilities: ["stt", "stt-realtime"], languages: ["en"],
    notes: "T0 default. VAD-segmented offline decode, not true word-by-word streaming (§3).",
  },
  {
    id: "moonshine-base", kind: "stt", family: "moonshine", license: "mit", qualityTier: "standard",
    // protected-place: model files to download ("tokens.txt" is a vocabulary)
    variants: [{ quant: "int8", ramRequiredMB: 250, vramRequiredMB: 200, hfRepo: "csukuangfj/sherpa-onnx-moonshine-base-en-int8", hfRevision: "052b0798ad1bf046a140fdd4efcd9426530fa3f5", hfFiles: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"],
      sha256: {
        "preprocess.onnx": "ffa630d395c5ccf76f5d4954be5b882df76aaf6491519ec01fd82ea7a3819fb2",
        "encode.int8.onnx": "7e38770f776f2e5583a53b052936005df2ba5c833d7e09c2a5fd796b94bf73e2",
        "uncached_decode.int8.onnx": "c01f4b35093bcac20d352d23a75a539e772964579f9d024a90e5e6f09cae9987",
        "cached_decode.int8.onnx": "2db74e51cedf64a8b1be3c8192e0bb5e4923af0e90bd9e87f8e8771873f8ea03",
        // protected-place: the hash of a model file; "tokens.txt" is the speech model's vocabulary
        "tokens.txt": "1165c2aeb9f72f457a83be2d459a09054f27490acd9b41bd43794dfd25e296ea",
      } }],
    capabilities: ["stt", "stt-realtime"], languages: ["en"],
    notes: "T1/T2 default.",
  },

  // ---- TTS: Piper via sherpa-onnx's VITS runner is the default, Kokoro is optional (§3).
  // sherpa-onnx distributes each piper voice conversion as ONE .tar.bz2 archive containing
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
    id: "piper-en-ljspeech", kind: "tts", family: "piper", license: "public-domain", qualityTier: "minimal",
    // protected-place: model files to download ("tokens.txt" is a vocabulary)
    variants: [{ quant: "onnx", ramRequiredMB: 60, vramRequiredMB: 40, downloadBytes: 67169893, hfFile: "vits-piper-en_US-ljspeech-medium.tar.bz2", downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-ljspeech-medium.tar.bz2", sha256: { "vits-piper-en_US-ljspeech-medium.tar.bz2": "3dfb4b759d8be032a4903a9538d128b0fda2a06ab1de6cbc2d93a97e2dd83dba" }, archive: true, archiveDir: "vits-piper-en_US-ljspeech-medium", vitsModel: "en_US-ljspeech-medium.onnx", vitsTokens: "tokens.txt", vitsDataDir: "espeak-ng-data" }],
    capabilities: ["tts"], languages: ["en"],
    notes: "Default at every tier: a woman's voice made from the public-domain LJ Speech recordings. CPU only, real-time on very modest hardware.",
  },
  {
    id: "piper-en-norman", kind: "tts", family: "piper", license: "public-domain", qualityTier: "minimal",
    // protected-place: model files to download ("tokens.txt" is a vocabulary)
    variants: [{ quant: "onnx", ramRequiredMB: 60, vramRequiredMB: 40, downloadBytes: 67203672, hfFile: "vits-piper-en_US-norman-medium.tar.bz2", downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-norman-medium.tar.bz2", sha256: { "vits-piper-en_US-norman-medium.tar.bz2": "1f32065d480abe9abc7c7f91442125d0b34c1cc065d1e600466cac408eabf3b8" }, archive: true, archiveDir: "vits-piper-en_US-norman-medium", vitsModel: "en_US-norman-medium.onnx", vitsTokens: "tokens.txt", vitsDataDir: "espeak-ng-data" }],
    capabilities: ["tts"], languages: ["en"],
    notes: "A man's voice made from public-domain LibriVox recordings.",
  },
  {
    // hexgrad/Kokoro-82M is the publisher's own repository, but it only has the PyTorch weights, which our speech
    // server can't run. This is the same v1.0 model converted by the makers of sherpa-onnx, the speech library we
    // use, in the same release as the Piper voice above. The model's licence (Apache-2.0) comes with the archive.
    id: "kokoro-82m", kind: "tts", family: "kokoro", license: "apache-2.0", qualityTier: "standard",
    licenseFrom: { repo: "hexgrad/Kokoro-82M", revision: "f3ff3571791e39611d31c381e3a41a3af07b4987" },
    variants: [{ quant: "int8", ramRequiredMB: 300, vramRequiredMB: 250, downloadBytes: 132353410, hfRepo: "csukuangfj/kokoro-int8-multi-lang-v1_0", hfFile: "kokoro-int8-multi-lang-v1_0.tar.bz2", downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2", sha256: { "kokoro-int8-multi-lang-v1_0.tar.bz2": "72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653" }, archive: true, archiveDir: "kokoro-int8-multi-lang-v1_0" }],
    capabilities: ["tts"], languages: ["en"],
    notes: "Optional -- 20 American English voices. The model speaks more languages; the speech server only sets up English.",
  },

  ...SPEECH_MODELS,
  {
    id: "piper-en-single", kind: "tts", family: "piper", license: "mit", qualityTier: "minimal",
    // protected-place: model files to download ("tokens.txt" is a vocabulary)
    variants: [{ quant: "onnx", ramRequiredMB: 60, vramRequiredMB: 40, hfRepo: "csukuangfj/vits-piper-en_US-lessac-medium", hfFile: "vits-piper-en_US-lessac-medium.tar.bz2", downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2", sha256: { "vits-piper-en_US-lessac-medium.tar.bz2": "9e3febfacf0abf4270172d2958bcec246032b7e88efc2720840cc80c93de334e" }, archive: true, archiveDir: "vits-piper-en_US-lessac-medium", vitsModel: "en_US-lessac-medium.onnx", vitsTokens: "tokens.txt", vitsDataDir: "espeak-ng-data" }],
    // Its recordings may only be used for research. A computer that has it keeps using it; nobody can download it.
    retired: { replacedBy: "piper-en-ljspeech" },
    capabilities: ["tts"], languages: ["en"],
    notes: "The default voice before piper-en-ljspeech.",
  },
];

/** Whether a model may be offered: a retired one only where it is already on this computer. */
export function isOffered(entry, downloaded = false) {
  return !entry?.retired || downloaded;
}

/** Every distinct catalog id, for quick existence checks without importing the whole array shape. */
export const LOCAL_MODEL_IDS = new Set(LOCAL_MODEL_CATALOG.map((entry) => entry.id));

export function getCatalogEntry(id) {
  return LOCAL_MODEL_CATALOG.find((entry) => entry.id === id) || null;
}

export function getCatalogEntriesByKind(kind) {
  return LOCAL_MODEL_CATALOG.filter((entry) => entry.kind === kind);
}
