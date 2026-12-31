// The weekly model check, against made-up publishers: what is fine, what must be corrected and what only didn't answer.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkModelSources } from "../check-model-sources.mjs";

const MIB = 1024 * 1024, A = "a".repeat(64), B = "b".repeat(64), VOCABULARY = "a b c";
const small = createHash("sha256").update(VOCABULARY).digest("hex");
const HUB = "https://huggingface.co", REPO = `${HUB}/api/models/p/m/revision/r1?blobs=true`;
const RELEASE = "https://api.github.com/repos/p/voices/releases/tags/v1";
const hub = (over = {}) => ({ cardData: { license: "mit" }, siblings: [{ rfilename: "m.gguf", size: 100 * MIB, lfs: { sha256: A } }, { rfilename: "words.txt", size: 5 }], ...over });
const model = { id: "m", license: "mit", variants: [{ quant: "q", ramRequiredMB: 100, hfRepo: "p/m", hfRevision: "r1", hfFiles: ["m.gguf", "words.txt"], sha256: { "m.gguf": A, "words.txt": small } }] };
const voice = { id: "v", license: "mit", licenseFrom: { repo: "p/m", revision: "r1" },
  variants: [{ quant: "q", ramRequiredMB: 300, downloadBytes: 100 * MIB, hfRepo: "p/v", hfFile: "v.tar.bz2", downloadUrl: "https://github.com/p/voices/releases/download/v1/v.tar.bz2", sha256: { "v.tar.bz2": B } }] };
const release = (over = {}) => ({ assets: [{ name: "v.tar.bz2", size: 100 * MIB, digest: `sha256:${B}`, ...over }] });

const run = (entry, answers) => checkModelSources({ catalog: [entry], fetchImpl: async (url) => {
  const answer = { [REPO]: hub(), [RELEASE]: release(), [`${HUB}/p/m/resolve/r1/words.txt`]: VOCABULARY, ...answers }[url] ?? 404;
  if (typeof answer === "number") return new Response("", { status: answer });
  return new Response(typeof answer === "string" ? answer : JSON.stringify(answer));
} });

test("models as listed are fine", async () => {
  assert.deepEqual(await run(model, {}), { wrong: [], unknown: [] });
  assert.deepEqual(await run(voice, {}), { wrong: [], unknown: [] });
  const inFile = hub({ cardData: {}, siblings: [...hub().siblings, { rfilename: "LICENSE", size: 1 }] });
  assert.deepEqual(await run(model, { [REPO]: inFile, [`${HUB}/p/m/resolve/r1/LICENSE`]: "MIT License\n" }), { wrong: [], unknown: [] });
});

for (const [what, entry, answers, says] of [
  ["a repository that is gone", model, { [REPO]: 404 }, /answers 404/u],
  ["a repository behind a sign-in", model, { [REPO]: hub({ gated: "auto" }) }, /sign in/u],
  ["a file that is gone", model, { [REPO]: hub({ siblings: [] }) }, /has no m\.gguf/u],
  ["another small file", model, { [`${HUB}/p/m/resolve/r1/words.txt`]: "x" }, /words\.txt is now another file/u],
  ["another licence", model, { [REPO]: hub({ cardData: { license: "cc-by-nc-4.0" } }) }, /cc-by-nc-4\.0/u],
  ["no licence", model, { [REPO]: hub({ cardData: {} }) }, /nowhere/u],
  ["another size", { ...model, variants: [{ ...model.variants[0], ramRequiredMB: 40 }] }, {}, /100 MB, the catalogue says 40 MB/u],
  ["a release without the archive", voice, { [RELEASE]: { assets: [] } }, /has no v\.tar\.bz2/u],
  ["an archive replaced in place", voice, { [RELEASE]: release({ digest: `sha256:${A}` }) }, /now another file/u],
]) {
  test(`${what} must be corrected`, async () => {
    const found = await run(entry, answers);
    assert.equal(found.wrong.length, 1);
    assert.match(found.wrong[0], says);
  });
}

test("a server that fails or limits us is no wrong entry", async () => {
  for (const [entry, answers] of [[model, { [REPO]: 503 }], [voice, { [RELEASE]: 403 }]]) {
    const found = await run(entry, answers);
    assert.deepEqual([found.wrong.length, found.unknown.length], [0, 1]);
  }
});
