// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelDefaults.js
//
// Which catalogue models a computer uses when nobody chose one, by hardware tier (local-ai-engine-architecture.md §3).
// Data only, so that the build can check it: scripts/check-model-rights.mjs refuses a default with a limit on its use.

// Per-tier guaranteed-default picks (§3). T2's LLM pick depends on whether a real GPU was
// detected (CPU-path qwen3-4b vs. GPU-offloaded qwen3-8b) -- everything else is fixed per tier.
// stt: capped at "moonshine-base" for every tier T1+ -- a "moonshine-medium" catalog id existed
// here before this pass but pointed at no real sherpa-onnx conversion (unverifiable against any
// real HF repo, unlike -tiny/-base which are confirmed against csukuangfj's actual releases,
// 2026-09-13). Re-add a bigger STT default once a real larger Moonshine (or other) sherpa-onnx
// conversion is confirmed to exist -- guessing one back in would repeat the exact mistake this
// same pass just fixed for -tiny/-base's file lists.
export const DEFAULT_SET_BY_TIER = {
  T0: { llm: "lfm2.5-1.2b-instruct", stt: "moonshine-tiny", tts: "piper-en-ljspeech", embed: "all-minilm-l6-v2" },
  // T1 default fixed 2026-09-15 (caught live: test laptop -- an actual T1 machine -- still defaulted to
  // qwen3-1.7b, which wasn't even downloaded, instead of the model that beat it head-to-head in
  // the exact benchmark that WAS run on this same T1 hardware; see lfm2.5-1.2b-instruct's own
  // catalog notes). qwen3-1.7b stays in the catalog as a known-working fallback, same as
  // qwen3-0.6b's own "superseded" note already establishes for this exact situation.
  T1: { llm: "lfm2.5-1.2b-instruct", stt: "moonshine-base", tts: "piper-en-ljspeech", embed: "all-minilm-l6-v2" },
  T2: { llm: "qwen3-4b", stt: "moonshine-base", tts: "piper-en-ljspeech", embed: "bge-small-en-v1.5" },
  T3: { llm: "qwen3-14b", stt: "moonshine-base", tts: "piper-en-ljspeech", embed: "bge-small-en-v1.5" },
  T4: { llm: "qwen3-32b", stt: "moonshine-base", tts: "piper-en-ljspeech", embed: "mxbai-embed-large" },
};
export const T2_GPU_LLM_OVERRIDE = "qwen3-8b";

/** Every model that is a default somewhere. */
export const DEFAULT_LOCAL_MODELS = Object.freeze([...new Set([...Object.values(DEFAULT_SET_BY_TIER).flatMap((set) => Object.values(set)), T2_GPU_LLM_OVERRIDE])]);
