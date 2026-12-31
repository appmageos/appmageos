// Filename -> [exact byte length, SHA-256]. Shared by the image and download service.
const SMALL = {
  "adapter.ort": [2870320, "100d4806a3ba19b739fa9ae5c952e4d5267983090eea4a085e08d3e0bfd6875b"],
  "cross_kv.ort": [5356496, "aa0ed033b7065ef744c36dce00228c708b43f2f2410e8ec782a960105c8595f7"],
  "decoder_kv.ort": [82043616, "e4fae3869851b861177b5e1619c77ec9262365b2747ec322298d11753e88b38d"],
  "encoder.ort": [44148536, "f61486dc7b017cee99196366dcc977a173f45f2f387b0b7977695d0f0565d234"],
  "frontend.model.ort": [26992, "4a8d5ef7e99a5e3011dbf09ffac4176056587f2aec20f885d606b9f55fbed408"],
  "frontend.weights.ort": [7769416, "5379f3dfebe849c6cbacf84f0aa7441956f9572efe1720d44aa267e7dff93056"],
  "streaming_config.json": [512, "26f02b6afb22d60871a5efd85c3d38e569cc0ddb6c5eb6e93d3260152ae8a47a"],
  "tokenizer.bin": [249974, "6884b35fd6377d4c4d32336a0bc152f36b64d1e45b6503683cdc238250a8472d"], // protected-place: public model vocabulary in the immutable image, no account token
};
const PHONON = {
  "LICENSE": [11357, "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"],
  "config.json": [4634, "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85"],
  "model.q4k.gguf": [55075168, "b89e867e995b45835cbe30564fe360178fb39f1fe457c13e1e559c2e4260e4f3"],
  "tokenizer.json": [277967, "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936"], // protected-place: public model vocabulary in the immutable image, no account token
};
const VOICES = {
  "alfie.safetensors": [256136, "4de75497fff3030168e8aa6dca23ffeb332b1bc8c25d0bf3507ceadac953ae9c"],
  "bryony.safetensors": [256136, "bcc207a73b7885e45b49ab633d3377a10158292e3a7cef9cd6764ad107f1cb9b"],
  "delia.safetensors": [256136, "a0c3dcb91b2247eca56536be9ae8e8becc1c807b1136c5fe101552d6a155b24a"],
  "easton.safetensors": [256136, "45c582673cb20edb04ddcca2b5a8865ddfb0a82599efadb269021e87d20fbdd4"],
  "edwin.safetensors": [256136, "ff1d0735b8b45710462b1d1f846da040f970c6eb62c7c2f36dbfb8e5bde74f1e"],
  "elodie-rose.safetensors": [256136, "21eade9d83b2e66b9364e1b6cd999a3a6704c000a71f27f34e05ace5cdfd58bb"],
  "everly.safetensors": [256136, "958ea94da14f46dd48c7f64adac11ed2ad2aa45f7ccd165dfebab5272664402e"],
  "freya.safetensors": [256136, "eb3cd47418349e618408c16bea7153988b3ad04b41a6033039dd474a9a4dcd23"],
  "hadley.safetensors": [256136, "a879938aa9a2df0a8220bdadef88137929f71e887bd91e7db205bd5fa11661d2"],
  "harper.safetensors": [256136, "6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123"],
  "hugh.safetensors": [256136, "3169d74b47a54d1eb15e4c243f56393abe9fe90c7e1c308ecf96ee67618b152a"],
  "imogen.safetensors": [256136, "1980ab3c35fa98a25b5f3b5e643fd852e14ca8a12a4a26b06aaf1abf2a8c68b1"],
  "juniper.safetensors": [256136, "444378eb06b7c492b86e8fc7d13e4db1a3c0cf3e68891a960bf6f0a41a13ef35"],
  "lottie.safetensors": [256136, "a906ebf17e43fded12b3d6bd077abb2df33bc86eff51c1beeb82e5d416527db3"],
  "maeve.safetensors": [256136, "56494ee67d533ad227ff0dfd0b1c13ff5aa91f1ad6e596e66c2986ba3005e844"],
  "micah.safetensors": [256136, "0de1098d1051686a138d068e83ff09deb5053328bc74ec9541a1fdb90bfc24da"],
  "miles.safetensors": [256136, "eab20e4f159b48cfbc01b1885804e24f681f80e7a64f909182763a4e3361bee8"],
  "pippa.safetensors": [256136, "d41a8f01d6e33450f1ce062d332914da10beee99e585dab531750706f187c48a"],
  "preston.safetensors": [256136, "6e04b84d3ae8751b22bca0a4f63936f9cb648f4f2182b2d0788071ea1c0b68a1"],
  "russell.safetensors": [256136, "beae9e4030efce0a935fcb0f807dc0784d598bcaa87ad4aacb047436b1eaa411"],
  "spencer.safetensors": [256136, "cc9ac1107b0ffce282374a19beb7bfa95847724e6b7afbac991b4ae4277d5e6d"],
  "teddy.safetensors": [256136, "baea0ea9506f3237a5ebfc61afb7c72dbd189c5603b199ef42fbb00dbda379e0"],
  "toby.safetensors": [256136, "09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc"],
  "trevor.safetensors": [256136, "dc1341c8937af5534e6bbcc5c0fc5e7c10312229b59061228074f93683fe2261"],
  "zoey.safetensors": [256136, "97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23"],
};

export const ENGLISH_VOICES = VOICES;
export const VOICE_REVISION = "6eb682034a8b7ddf8b0cc14664975b93f1bcb403";

function variant(files, properties) {
  const hfFiles = Object.keys(files);
  return {
    ...properties, hfFiles, vramRequiredMB: 0,
    sha256: Object.fromEntries(hfFiles.map(name => [name, files[name][1]])),
    fileBytes: Object.fromEntries(hfFiles.map(name => [name, files[name][0]])),
    downloadBytes: Object.values(files).reduce((sum, [bytes]) => sum + bytes, 0),
  };
}

function streaming(size, files, ramRequiredMB) {
  return {
    id: `moonshine-streaming-${size}`, family: "moonshine-streaming", kind: "stt",
    license: "mit", qualityTier: size === "small" ? "standard" : "premium",
    languages: ["en"], capabilities: ["stt", "stt-realtime"], bundled: size === "small",
    variants: [variant(files, { quant: "int8", ramRequiredMB,
      downloadBase: `https://download.moonshine.ai/model/${size}-streaming-en/quantized_26_11_02/` })],
  };
}

export const SPEECH_MODELS = [
  streaming("small", SMALL, 400),
  {
    id: "phonon-31m-en", family: "phonon", kind: "tts", bundled: true,
    license: "apache-2.0", qualityTier: "standard", languages: ["en"], capabilities: ["tts"],
    variants: [variant(PHONON, { quant: "q4k", ramRequiredMB: 300,
      hfRepo: "gradium/phonon-31m-en", hfRevision: "a924866d9e6e2ad91fc3c797d3ef28587f021026" })],
  },
];
