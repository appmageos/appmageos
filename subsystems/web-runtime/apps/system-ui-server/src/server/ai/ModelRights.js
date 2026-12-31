// subsystems/web-runtime/apps/system-ui-server/src/server/ai/ModelRights.js
//
// What people may do with each AI model, and what it was trained on: every model of LocalModelCatalog.js and every
// one that is part of the image. Settings shows it before a download, the image's licence text is made from it
// (scripts/generate-ai-model-list.mjs), the weekly check opens every address, and defaultProblems() keeps a model
// with a limit from being a default. Plain facts only: a new model needs an entry here, read at its source.
//
//   license, source      the model's licence and where the publisher states it
//   limit                null, or what the licence allows only under a condition: { kind: "revenue", source }
//   data.about, .source  what it was trained on, and where the publisher says so
//   data.published       false: the publisher doesn't say in detail (recorded and shown, no reason to refuse a default)
//   data.researchOnly    null, or the data that may only be used for research: { name, source, allows } where `allows`
//                        is the address at which the data's publisher says that this doesn't bind models
//   credits              names that the data's licences ask us to show

const HUB = "https://huggingface.co";
const PIPER = `${HUB}/rhasspy/piper-voices/blob/main/en/en_US`;
const MS_MARCO = { name: "MS MARCO", source: "https://microsoft.github.io/msmarco/", allows: null };
const GIGASPEECH = { name: "GigaSpeech", source: "https://github.com/SpeechColab/GigaSpeech", allows: "https://github.com/SpeechColab/GigaSpeech" };
const LESSAC = { name: "Lessac voice, Blizzard Challenge 2013", source: "https://www.cstr.ed.ac.uk/projects/blizzard/2013/lessac_blizzard2013/license.html", allows: null };

const qwen = (repo) => ({
  license: "Apache-2.0", source: `${HUB}/Qwen/${repo}`, limit: null, credits: [],
  data: { about: "Text from the web, books, code and synthetic data", source: "https://arxiv.org/abs/2505.09388", published: false, researchOnly: null },
});
const moonshine = () => ({
  license: "MIT", source: "https://github.com/moonshine-ai/moonshine", limit: null,
  data: { about: "Public speech collections (Common Voice, AMI, GigaSpeech, LibriSpeech, People's Speech) and speech from the web", source: "https://arxiv.org/abs/2410.15608", published: true, researchOnly: GIGASPEECH },
  credits: ["AMI Meeting Corpus (CC BY 4.0)", "LibriSpeech (CC BY 4.0)"],
});

export const MODEL_RIGHTS = Object.freeze({
  "qwen3-0.6b": qwen("Qwen3-0.6B"),
  "qwen3-1.7b": qwen("Qwen3-1.7B"),
  "qwen3-4b": qwen("Qwen3-4B"),
  "qwen3-8b": qwen("Qwen3-8B"),
  "qwen3-14b": qwen("Qwen3-14B"),
  "qwen3-32b": qwen("Qwen3-32B"),
  "lfm2.5-1.2b-instruct": {
    license: "LFM Open License v1.0", source: `${HUB}/LiquidAI/LFM2.5-1.2B-Instruct/blob/main/LICENSE`,
    limit: { kind: "revenue", source: `${HUB}/LiquidAI/LFM2.5-1.2B-Instruct/blob/main/LICENSE` }, credits: [],
    data: { about: "Not described", source: `${HUB}/LiquidAI/LFM2.5-1.2B-Instruct`, published: false, researchOnly: null },
  },
  "all-minilm-l6-v2": {
    license: "Apache-2.0", source: `${HUB}/sentence-transformers/all-MiniLM-L6-v2`, limit: null, credits: [],
    data: { about: "Over a billion pairs of sentences from public collections, MS MARCO among them", source: `${HUB}/sentence-transformers/all-MiniLM-L6-v2`, published: true, researchOnly: MS_MARCO },
  },
  "bge-small-en-v1.5": {
    license: "MIT", source: `${HUB}/BAAI/bge-small-en-v1.5`, limit: null, credits: [],
    data: { about: "Pairs of texts from the web", source: `${HUB}/BAAI/bge-small-en-v1.5`, published: false, researchOnly: null },
  },
  "mxbai-embed-large": {
    license: "Apache-2.0", source: `${HUB}/mixedbread-ai/mxbai-embed-large-v1`, limit: null, credits: [],
    data: { about: "Pairs of texts from the web and from MS MARCO", source: "https://www.mixedbread.com/blog/mxbai-embed-large-v1", published: false, researchOnly: MS_MARCO },
  },
  "moonshine-tiny": moonshine(),
  "moonshine-base": moonshine(),
  "moonshine-streaming-small": moonshine(),
  "phonon-31m-en": {
    license: "Apache-2.0", source: `${HUB}/gradium/phonon-31m-en`, limit: null,
    data: { about: "English speech. The publisher does not list the training recordings.", source: `${HUB}/gradium/phonon-31m-en`, published: false, researchOnly: null },
    credits: ["Gradium English voices, https://huggingface.co/gradium/phonon-voices (Apache-2.0)"],
  },
  "piper-en-ljspeech": {
    license: "public domain", source: `${PIPER}/ljspeech/medium/MODEL_CARD`, limit: null, credits: ["LJ Speech, Keith Ito and Linda Johnson"],
    data: { about: "LJ Speech: one woman reading public-domain books for LibriVox", source: "https://keithito.com/LJ-Speech-Dataset/", published: true, researchOnly: null },
  },
  "piper-en-norman": {
    license: "public domain", source: `${PIPER}/norman/medium/MODEL_CARD`, limit: null, credits: [],
    data: { about: "One man reading public-domain books for LibriVox", source: "https://librivox.org/pages/public-domain/", published: true, researchOnly: null },
  },
  "kokoro-82m": {
    license: "Apache-2.0", source: `${HUB}/hexgrad/Kokoro-82M`, limit: null,
    data: { about: "Public-domain and openly licensed recordings, and synthetic speech", source: `${HUB}/hexgrad/Kokoro-82M`, published: false, researchOnly: null },
    credits: ["Koniwa (CC BY 3.0), https://github.com/koniwa/koniwa", "SIWIS (CC BY 4.0), https://datashare.ed.ac.uk/handle/10283/2353"],
  },
  "piper-en-single": {
    license: "MIT", source: `${PIPER}/lessac/medium/MODEL_CARD`, limit: null, credits: [],
    data: { about: "Recordings of one professional speaker", source: `${PIPER}/lessac/medium/MODEL_CARD`, published: true, researchOnly: LESSAC },
  },
});

/** The models that are part of the image: `path` below mkosi.extra or, for a fetched one, in the image. */
export const IMAGE_MODEL_RIGHTS = Object.freeze({
  "moonshine-streaming-small": { ...MODEL_RIGHTS["moonshine-streaming-small"], path: "usr/share/appmage/models/speech/moonshine-streaming-small" },
  "phonon-31m-en": { ...MODEL_RIGHTS["phonon-31m-en"], path: "usr/share/appmage/models/speech/phonon-31m-en" },
  "silero-vad": {
    path: "usr/share/appmage/models/silero-vad", license: "MIT", source: "https://github.com/snakers4/silero-vad", limit: null, credits: [],
    data: { about: "Speech in more than 6000 languages", source: "https://github.com/snakers4/silero-vad", published: false, researchOnly: null },
  },
  "wakeword-sherpa": {
    path: "usr/share/appmage/models/wakeword-sherpa", license: "Apache-2.0", source: "https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models", limit: null, credits: [],
    data: { about: "GigaSpeech", source: "https://github.com/SpeechColab/GigaSpeech", published: true, researchOnly: GIGASPEECH },
  },
  "wakeword-mww": {
    path: "usr/share/appmage/models/wakeword-mww", license: "GPL-3.0-only, AppMageOS's own model", source: "https://github.com/appmageos/appmageos/blob/main/project/docs/developer/third-party-notices.md", limit: null,
    data: { about: "Synthetic speech from voices whose licences allow commercial use, and public speech, noise and music", source: "https://github.com/appmageos/appmageos/blob/main/scripts/wakeword-training/README.md", published: true, researchOnly: null },
    credits: ["LibriSpeech and LibriTTS (CC BY 4.0)", "Hi-Fi TTS, VCTK, Alba and ARU voice recordings (CC BY 4.0)", "CMU ARCTIC", "MUSAN (CC BY 4.0), with sounds from SoundBible and music by Kevin MacLeod (CC BY 3.0)"],
  },
});

/** What a person must know before a download: [{ kind: "revenue" | "research-data", name, source }]. */
export function limitsOf(rights) {
  return [
    ...(rights?.limit ? [{ kind: rights.limit.kind, name: null, source: rights.limit.source }] : []),
    ...(rights?.data?.researchOnly && !rights.data.researchOnly.allows ? [{ kind: "research-data", name: rights.data.researchOnly.name, source: rights.data.researchOnly.source }] : []),
  ];
}

/** What Settings shows of a record. */
export function shownRights(rights) {
  return rights ? {
    license: rights.license, source: rights.source, limits: limitsOf(rights),
    data: { about: rights.data.about, source: rights.data.source, published: rights.data.published }, credits: rights.credits,
  } : null;
}

const isAddress = (text) => /^https:\/\/\S+$/u.test(text || "");

/** Why this model may not be a default or part of the image; [] when it may. */
export function defaultProblems(id, rights) {
  if (!rights) return [`${id} has no entry in ModelRights.js`];
  const problems = limitsOf(rights).map((limit) => `${id}: ${limit.kind === "revenue" ? "its licence limits commercial use" : `it was trained on ${limit.name}, which may only be used for research`}`);
  if (!rights.license || !isAddress(rights.source)) problems.push(`${id}: no licence, or no address where it is stated`);
  if (!rights.data?.about || !isAddress(rights.data?.source)) problems.push(`${id}: no training data, or no address where it is described`);
  if (rights.data?.researchOnly && !isAddress(rights.data.researchOnly.source)) problems.push(`${id}: no address for ${rights.data.researchOnly.name}`);
  return problems;
}

/** Every address a person is sent to, for the weekly check. */
export function addressesOf(rights) {
  const only = rights.data.researchOnly;
  return [...new Set([rights.source, rights.limit?.source, rights.data.source, only?.source, only?.allows].filter(Boolean))];
}
