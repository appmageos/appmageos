import { test, expect, describe } from "bun:test";

import { modelListProblem } from "../../../../../scripts/generate-ai-model-list.mjs";
import { LocalModelDownloadService, resolveDownloadSource } from "../src/server/ai/LocalModelDownloadService.js";
import { LOCAL_MODEL_CATALOG, getCatalogEntry } from "../src/server/ai/LocalModelCatalog.js";

/** A fake DownloadManager D-Bus client: each created job immediately reports the scripted state
 * sequence on successive .get() calls (default: one "running" tick then "succeeded"), so tests
 * exercise the real polling loop without a live D-Bus daemon or real network. */
function makeFakeRoot1({ stateSequence = ["running", "succeeded"], failWith = null, installWith = null, removeWith = null, namesPath = true } = {}) {
  const createdJobs = [];
  const installs = [];
  const removed = [];
  const ticksByJob = new Map();
  return {
    createdJobs, installs, removed,
    async addSharedModel(name, path) { installs.push({ name, path }); return { ok: true, jobId: `install-${installs.length}` }; },
    async getJob() { return installWith ? { state: "failed", reason: installWith } : { state: "succeeded" }; },
    async removeSharedModel(model) { removed.push(model); if (removeWith) throw new Error(removeWith); return { ok: true }; },
    async create(spec) {
      if (failWith === "create") return { ok: false, error: "simulated create failure" };
      const jobId = `job-${createdJobs.length}`;
      createdJobs.push({ jobId, spec });
      ticksByJob.set(jobId, 0);
      return { ok: true, jobId };
    },
    async get(jobId) {
      const tick = ticksByJob.get(jobId) ?? 0;
      ticksByJob.set(jobId, tick + 1);
      const state = stateSequence[Math.min(tick, stateSequence.length - 1)];
      return { ok: true, job: { jobId, state, progress: tick === 0 ? 0 : 100, reason: state === "failed" ? "simulated failure" : null, ...(namesPath ? { path: `/var/cache/appmage/downloads/ai-models/u1000/${createdJobs.find((job) => job.jobId === jobId)?.spec.artifact}` } : {}) } };
    },
  };
}

describe("resolveDownloadSource", () => {
  test("builds a direct HuggingFace URL as the current placeholder (§5.2 TODO)", () => {
    const urls = resolveDownloadSource({ hfRepo: "Qwen/Qwen3-0.6B-GGUF", hfFile: "qwen3-0.6b-q4_k_m.gguf" });
    expect(urls).toEqual(["https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/main/qwen3-0.6b-q4_k_m.gguf"]);
  });

  // Caught live testing (2026-09-13): piper-en-single's real archive isn't on HuggingFace at
  // all (that repo only carries the loose, unbundled files -- the HF-derived URL 404s), it's
  // only published as a GitHub release asset. downloadUrl is the escape hatch for exactly this:
  // a catalog entry whose real source isn't hfRepo/resolve/main-shaped.
  test("prefers an explicit downloadUrl over the hfRepo/hfFile-derived URL when present", () => {
    const urls = resolveDownloadSource({
      hfRepo: "csukuangfj/vits-piper-en_US-lessac-medium",
      hfFile: "vits-piper-en_US-lessac-medium.tar.bz2",
      downloadUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2",
    });
    expect(urls).toEqual(["https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2"]);
  });
});

describe("LocalModelDownloadService.filesForVariant", () => {
  test("a single-hfFile variant (llm/embed shape) yields one file", () => {
    const files = LocalModelDownloadService.filesForVariant({ hfRepo: "r", hfFile: "model.gguf" });
    expect(files).toEqual([{ fileName: "model.gguf", hfRepo: "r", hfFile: "model.gguf" }]);
  });

  test("a multi-hfFiles variant (stt/tts shape) yields one entry per file, sharing hfRepo", () => {
    const files = LocalModelDownloadService.filesForVariant({ hfRepo: "r", hfFiles: ["a.onnx", "b.onnx"] });
    expect(files).toEqual([
      { fileName: "a.onnx", hfRepo: "r", hfFile: "a.onnx" },
      { fileName: "b.onnx", hfRepo: "r", hfFile: "b.onnx" },
    ]);
  });

  test("a single-hfFile variant carries an explicit downloadUrl through to its file entry", () => {
    const files = LocalModelDownloadService.filesForVariant({
      hfRepo: "r", hfFile: "bundle.tar.bz2", downloadUrl: "https://example.com/bundle.tar.bz2",
    });
    expect(files).toEqual([{ fileName: "bundle.tar.bz2", hfRepo: "r", hfFile: "bundle.tar.bz2", downloadUrl: "https://example.com/bundle.tar.bz2" }]);
  });

  test("a variant with neither shape yields no files, not a throw", () => {
    expect(LocalModelDownloadService.filesForVariant({})).toEqual([]);
  });
});

describe("LocalModelDownloadService.downloadEntry", () => {
  test("downloads a single-file (llm) entry end-to-end: creates one job, polls to completion, moves the file", async () => {
    const root1 = makeFakeRoot1();
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");
    const variant = entry.variants[0];

    const progressTicks = [];
    await service.downloadEntry(entry, variant, { onProgress: (p) => progressTicks.push(p) });

    expect(root1.createdJobs.length).toBe(1);
    expect(root1.createdJobs[0].spec.destinationClass).toBe("ai-model-artifact");
    expect(root1.createdJobs[0].spec.provider).toBe("http");
    expect(root1.installs.length).toBe(1);
    expect(root1.installs[0]).toEqual({ name: "llm/qwen3-0.6b/Qwen3-0.6B-Q4_K_M.gguf", path: "/var/cache/appmage/downloads/ai-models/u1000/qwen3-0.6b/Qwen3-0.6B-Q4_K_M.gguf" });
    expect(progressTicks.length).toBeGreaterThan(0);
    expect(progressTicks.at(-1).percent).toBe(100);
  });

  test("a Root1 of 0.3.0 names no path: its one folder is used", async () => {
    const root1 = makeFakeRoot1({ namesPath: false });
    const entry = getCatalogEntry("qwen3-0.6b");
    await new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 }).downloadEntry(entry, entry.variants[0]);
    expect(root1.installs).toEqual([{ name: "llm/qwen3-0.6b/Qwen3-0.6B-Q4_K_M.gguf", path: "/var/cache/appmage/downloads/ai-models/qwen3-0.6b/Qwen3-0.6B-Q4_K_M.gguf" }]);
  });

  test("each file is asked for and installed with the hash the catalogue lists", async () => {
    const root1 = makeFakeRoot1();
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("moonshine-tiny");
    await service.downloadEntry(entry, entry.variants[0]);
    const listed = Object.values(entry.variants[0].sha256);
    expect(root1.createdJobs.map((job) => job.spec.expectedSha256)).toEqual(listed);
    expect(root1.installs.map((file) => file.name)).toEqual(Object.keys(entry.variants[0].sha256).map((name) => `stt/moonshine-tiny/${name}`));
    expect(root1.createdJobs[0].spec.sources[0]).toContain(`/resolve/${entry.variants[0].hfRevision}/`);
  });

  test("a model with a file nobody can check is not downloaded", async () => {
    const root1 = makeFakeRoot1();
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    await expect(service.downloadEntry({ id: "x", kind: "llm" }, { hfRepo: "r", hfFile: "x.gguf" })).rejects.toMatchObject({ code: "not-found" });
    expect(root1.createdJobs.length).toBe(0);
  });

  test("every model the catalogue offers names the hash of each file, and its revision", () => {
    for (const entry of LOCAL_MODEL_CATALOG) for (const variant of entry.variants) {
      for (const file of LocalModelDownloadService.filesForVariant(variant)) {
        expect(`${entry.id} ${file.fileName} ${file.sha256}`).toMatch(/ [0-9a-f]{64}$/u);
        if (!file.downloadUrl) expect(`${entry.id} ${file.hfRevision}`).toMatch(/ [0-9a-f]{40}$/u);
      }
    }
  });

  test("a file root refuses is a failed download, said as one", async () => {
    const root1 = makeFakeRoot1({ installWith: "checksum-mismatch" });
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");
    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "checksum-mismatch" });
  });

  test("root deletes a model, and its refusal says whose it is", async () => {
    const entry = getCatalogEntry("qwen3-0.6b");
    const mine = makeFakeRoot1();
    await new LocalModelDownloadService(null, { root1Client: mine }).deleteEntry(entry);
    expect(mine.removed).toEqual(["llm/qwen3-0.6b"]);
    const theirs = makeFakeRoot1({ removeWith: "Another account on this computer downloaded this model." });
    await expect(new LocalModelDownloadService(null, { root1Client: theirs }).deleteEntry(entry)).rejects.toMatchObject({ code: "MODEL_OF_ANOTHER_ACCOUNT" });
  });

  test("root's list of models is the catalogue's", () => {
    expect(modelListProblem()).toBe(null);
  });

  test("downloads a multi-file (stt) entry: one DownloadManager job per file", async () => {
    const root1 = makeFakeRoot1();
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("moonshine-tiny");
    const variant = entry.variants[0];

    await service.downloadEntry(entry, variant);

    expect(root1.createdJobs.length).toBe(variant.hfFiles.length);
    expect(root1.installs.length).toBe(variant.hfFiles.length);
  });

  // The message is a plain sentence the person reads (the code picks it); the
  // DownloadManager detail goes to the log, never into the error text.
  test("throws a plain, coded error when DownloadManager.create() itself fails", async () => {
    const root1 = makeFakeRoot1({ failWith: "create" });
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "transfer-failed", message: "The download could not be completed. Try again." });
  });

  test("throws with a clear message when the job itself ends in 'failed'", async () => {
    const root1 = makeFakeRoot1({ stateSequence: ["running", "failed"] });
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "transfer-failed" });
    expect(root1.installs.length).toBe(0); // never moved a failed download's (nonexistent) file
  });

  test("a variant with no downloadable files throws before ever calling DownloadManager", async () => {
    const root1 = makeFakeRoot1();
    const service = new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 });

    await expect(service.downloadEntry({ id: "broken", kind: "llm" }, {})).rejects.toThrow(/no downloadable files/);
    expect(root1.createdJobs.length).toBe(0);
  });
});

test("a model that is no longer offered is never fetched", async () => {
  const root1 = makeFakeRoot1();
  const entry = getCatalogEntry("piper-en-single");
  await expect(new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1 }).downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "not-found" });
  expect(root1.createdJobs).toEqual([]);
});

test("bundled English speech has a fixed source, revision, length and digest for every file", () => {
  for (const id of ["moonshine-streaming-small", "phonon-31m-en"]) {
    const entry = getCatalogEntry(id);
    expect(entry.bundled).toBe(true);
    const variant = entry.variants[0];
    const files = LocalModelDownloadService.filesForVariant(variant);
    expect(files.reduce((sum, file) => sum + file.bytes, 0)).toBe(variant.downloadBytes);
    for (const file of files) {
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(resolveDownloadSource(file)[0]).toMatch(/^https:\/\/(download\.moonshine\.ai\/model\/small-streaming-en\/quantized_26_11_02|huggingface\.co\/gradium\/phonon-31m-en\/resolve\/[a-f0-9]{40})\//u);
    }
  }
});
