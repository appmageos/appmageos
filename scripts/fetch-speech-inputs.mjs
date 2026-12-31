#!/usr/bin/env node
// What the local voice of the image is made from: Moonshine's source, its English model, and Phonon's model and voices.
// Fetches only what the build cache lacks. Sizes and SHA-256 come from SpeechModels.js; a file that differs is not kept.
// scripts/fetch-moonshine.sh checks the source archive and every file again when it puts them into the image.
//
//   scripts/fetch-speech-inputs.mjs      before programs are compiled; APPMAGE_SPEECH_CACHE names another cache
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ENGLISH_VOICES, SPEECH_MODELS, VOICE_REVISION } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/SpeechModels.js";

const run = promisify(execFile);
const SOURCE = { url: "https://github.com/moonshine-ai/moonshine", revision: "d8d8fa29d05ca67441a7719e70099f9f48917a93" };
const HUB = "https://huggingface.co";
// The names under which gradium/phonon-voices keeps our 25 voices.
const VOICE_IDS = {
  alfie: "X6NceqF285Gr04gb", bryony: "gfP44RlHwr2kEwk7", delia: "nGzMHMPAWGaJFHOo", easton: "LMDIYE0Oa377Qh6Z", edwin: "zUCxzrOrugTSis03",
  "elodie-rose": "y9bQqIDnyxwqK01t", everly: "vjFyp2BcCyTlUmYb", freya: "GgfEkEJtxZR7gnpy", hadley: "bXwrkHhURL1VFJdG", harper: "4SZHfMpw-p46Ywgs",
  hugh: "YyKcxPG7iIgS3jsK", imogen: "gDT1nz7Ie36ZhL-C", juniper: "NIWIOv5vTi5eRMj8", lottie: "m9MxpY6IUGXtWp76", maeve: "6PWnV0Nq4wu7RVBT",
  micah: "40QrMVgAxFiUnP9f", miles: "d9XCyhjo4JhkHF1d", pippa: "uem82D50GRv2Dwma", preston: "qIxlZ7Ei8KvWlyQH", russell: "_6Aslh2DxfmnRLmP",
  spencer: "JOW0vchyswkQUMDS", teddy: "Zn7g6NxLqXlJb7Qi", toby: "dME3IWyZBvmh1n1q", trevor: "0zLApsZfVLLNaEGl", zoey: "NbpkqMVS3CJeq2j8",
};

/** Every file of the image's local voice: its place in the cache, its address, size and SHA-256. */
export function speechFiles() {
  const files = [];
  for (const { id, bundled, variants: [variant] } of SPEECH_MODELS) {
    if (!bundled) continue;
    const base = variant.downloadBase || `${HUB}/${variant.hfRepo}/resolve/${variant.hfRevision}/`;
    const folder = variant.downloadBase ? path.join("moonshine", variant.downloadBase.slice("https://".length)) : id;
    for (const name of variant.hfFiles) files.push({ place: path.join("models", folder, name), url: base + name, bytes: variant.fileBytes[name], sha256: variant.sha256[name] });
  }
  for (const [name, [bytes, sha256]] of Object.entries(ENGLISH_VOICES)) {
    const id = VOICE_IDS[path.basename(name, ".safetensors")];
    if (!id) throw new Error(`No address for the voice ${name}`);
    files.push({ place: path.join("models", "phonon-voices", name), url: `${HUB}/gradium/phonon-voices/resolve/${VOICE_REVISION}/voices/${id}.safetensors`, bytes, sha256 });
  }
  return files;
}

async function matches(file, { bytes, sha256 }) {
  const size = await stat(file).then((s) => s.size, () => -1);
  if (size !== bytes) return false;
  const digest = createHash("sha256");
  for await (const part of createReadStream(file)) digest.update(part);
  return digest.digest("hex") === sha256;
}

/** Fetches one file unless the cache has it. Returns whether it was fetched. */
export async function fetchFile(cache, file, { get = fetch, tries = 3 } = {}) {
  const target = path.join(cache, file.place);
  if (await matches(target, file)) return false;
  await mkdir(path.dirname(target), { recursive: true });
  const part = `${target}.${process.pid}.part`;
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await get(file.url, { signal: AbortSignal.timeout(600_000) });
      if (!answer.ok) throw new Error(`${file.url} answered ${answer.status}`);
      await writeFile(part, answer.body);
      if (!(await matches(part, file))) throw new Error(`${file.url} is not the file we checked. Nothing was used.`);
      await rename(part, target);
      return true;
    } catch (error) {
      await rm(part, { force: true });
      if (attempt >= tries) throw error;
      await new Promise((done) => setTimeout(done, attempt * 1000));
    }
  }
}

/** Moonshine's source at the one revision we build. Its commit id is its check; fetch-moonshine.sh compares the archive. */
export async function fetchSource(cache, { url, revision } = SOURCE) {
  const repo = path.join(cache, "moonshine");
  const has = () => run("git", ["-C", repo, "cat-file", "-e", `${revision}^{commit}`]).then(() => true, () => false);
  await mkdir(repo, { recursive: true });
  if (await stat(path.join(repo, ".git")).then(() => has(), () => false)) return false;
  await run("git", ["-C", repo, "init", "--quiet"]);
  await run("git", ["-C", repo, "fetch", "--quiet", "--depth", "1", url, revision], { timeout: 600_000 });
  if (!(await has())) throw new Error(`${url} has no revision ${revision}`);
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cache = process.env.APPMAGE_SPEECH_CACHE || path.join(root, ".runtime/cache/local-speech");
  const files = speechFiles();
  let fetched = 0;
  const waiting = [...files];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let file; (file = waiting.shift());) if (await fetchFile(cache, file)) fetched++; }));
  const source = await fetchSource(cache);
  process.stdout.write(`speech inputs: ${files.length} files checked, ${fetched} fetched${source ? ", and Moonshine's source" : ""}\n`);
}
