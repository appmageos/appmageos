import { test, expect, describe } from "bun:test";

import { LocalModelDownloadService, resolveDownloadSource } from "../src/server/ai/LocalModelDownloadService.js";
import { getCatalogEntry } from "../src/server/ai/LocalModelCatalog.js";

function makeFakeFs() {
  const dirsCreated = [];
  const renames = [];
  return {
    dirsCreated, renames,
    async mkdir(dirPath) { dirsCreated.push(dirPath); },
    async rename(from, to) { renames.push({ from, to }); },
  };
}

/** A fake DownloadManager D-Bus client: each created job immediately reports the scripted state
 * sequence on successive .get() calls (default: one "running" tick then "succeeded"), so tests
 * exercise the real polling loop without a live D-Bus daemon or real network. */
function makeFakeRoot1({ stateSequence = ["running", "succeeded"], failWith = null } = {}) {
  const createdJobs = [];
  const ticksByJob = new Map();
  return {
    createdJobs,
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
      return { ok: true, job: { jobId, state, progress: tick === 0 ? 0 : 100, reason: state === "failed" ? "simulated failure" : null } };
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
    const fakeFs = makeFakeFs();
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");
    const variant = entry.variants[0];

    const progressTicks = [];
    await service.downloadEntry(entry, variant, { onProgress: (p) => progressTicks.push(p) });

    expect(root1.createdJobs.length).toBe(1);
    expect(root1.createdJobs[0].spec.destinationClass).toBe("ai-model-artifact");
    expect(root1.createdJobs[0].spec.provider).toBe("http");
    expect(fakeFs.renames.length).toBe(1);
    expect(fakeFs.renames[0].to).toContain("qwen3-0.6b");
    expect(progressTicks.length).toBeGreaterThan(0);
    expect(progressTicks.at(-1).percent).toBe(100);
  });

  // Real bug caught live (2026-09-13): on a real machine, the DownloadManager cache
  // (/var/cache) and the final AI-models location (/var/lib) are separate filesystems, so
  // fs.rename() -- which only works within one filesystem -- failed with EXDEV on every single
  // real download, leaving every finished file stranded in cache forever. This is what "the
  // download reports success but the model never actually works" turned out to be.
  test("falls back to copy+unlink when the cache and final destination are on different filesystems (EXDEV)", async () => {
    const root1 = makeFakeRoot1();
    const copies = [];
    const unlinks = [];
    const fakeFs = {
      dirsCreated: [], renames: [],
      async mkdir() {},
      async rename(from, to) {
        const err = new Error("EXDEV: cross-device link not permitted, rename '" + from + "' -> '" + to + "'");
        err.code = "EXDEV";
        throw err;
      },
      async copyFile(from, to) { copies.push({ from, to }); },
      async unlink(p) { unlinks.push(p); },
    };
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");
    const variant = entry.variants[0];

    await service.downloadEntry(entry, variant);

    expect(copies.length).toBe(1);
    expect(copies[0].to).toContain("qwen3-0.6b");
    expect(unlinks).toEqual([copies[0].from]);
  });

  // Caught live (2026-09-13) right after the EXDEV fix above shipped: the cache file is
  // root-owned (the download-worker runs as root), so even after copyFile() succeeds (the file
  // itself was made world-readable), unlink()-ing it fails with EACCES -- deleting a directory
  // entry needs write on the *directory*, which the worker's cache dirs deliberately don't grant
  // to non-owners. The download must still count as a success: the model is usable at `dest`,
  // and failing the whole thing over an orphaned cache copy would be strictly worse.
  test("a permission-denied cleanup unlink after a successful cross-device copy does not fail the download", async () => {
    const root1 = makeFakeRoot1();
    const copies = [];
    const fakeFs = {
      dirsCreated: [], renames: [],
      async mkdir() {},
      async rename(from, to) {
        const err = new Error("EXDEV: cross-device link not permitted");
        err.code = "EXDEV";
        throw err;
      },
      async copyFile(from, to) { copies.push({ from, to }); },
      async unlink() { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); },
    };
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    // Must resolve, not reject -- this is the whole point of the fix.
    await service.downloadEntry(entry, entry.variants[0]);

    expect(copies.length).toBe(1);
  });

  test("a non-EXDEV rename failure still propagates instead of being silently swallowed", async () => {
    const root1 = makeFakeRoot1();
    const fakeFs = {
      dirsCreated: [], renames: [],
      async mkdir() {},
      async rename() { throw new Error("EACCES: permission denied"); },
      async copyFile() { throw new Error("should not be called"); },
      async unlink() { throw new Error("should not be called"); },
    };
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toThrow(/EACCES/);
  });

  test("downloads a multi-file (stt) entry: one DownloadManager job per file", async () => {
    const root1 = makeFakeRoot1();
    const fakeFs = makeFakeFs();
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("moonshine-tiny");
    const variant = entry.variants[0];

    await service.downloadEntry(entry, variant);

    expect(root1.createdJobs.length).toBe(variant.hfFiles.length);
    expect(fakeFs.renames.length).toBe(variant.hfFiles.length);
  });

  test("a variant marked archive: true is extracted after download (piper's .tar.bz2 bundle)", async () => {
    const root1 = makeFakeRoot1();
    const fakeFs = makeFakeFs();
    const extractCalls = [];
    const service = new LocalModelDownloadService(null, {
      root1Client: root1, fs: fakeFs, pollIntervalMs: 1,
      extractArchive: async (archivePath, destDir) => extractCalls.push({ archivePath, destDir }),
    });
    const entry = getCatalogEntry("piper-en-single");
    const variant = entry.variants[0];

    await service.downloadEntry(entry, variant);

    expect(extractCalls.length).toBe(1);
    expect(extractCalls[0].archivePath).toContain("vits-piper-en_US-lessac-medium.tar.bz2");
    expect(extractCalls[0].destDir).toBe("/var/lib/appmage/ai-models/tts/piper-en-single");
  });

  test("a non-archive variant is never passed to the extractor", async () => {
    const root1 = makeFakeRoot1();
    const fakeFs = makeFakeFs();
    const extractCalls = [];
    const service = new LocalModelDownloadService(null, {
      root1Client: root1, fs: fakeFs, pollIntervalMs: 1,
      extractArchive: async (...args) => extractCalls.push(args),
    });
    const entry = getCatalogEntry("qwen3-0.6b");

    await service.downloadEntry(entry, entry.variants[0]);

    expect(extractCalls.length).toBe(0);
  });

  // The message is a plain sentence the person reads (the code picks it); the
  // DownloadManager detail goes to the log, never into the error text.
  test("throws a plain, coded error when DownloadManager.create() itself fails", async () => {
    const root1 = makeFakeRoot1({ failWith: "create" });
    const fakeFs = makeFakeFs();
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "transfer-failed", message: "The download could not be completed. Try again." });
  });

  test("throws with a clear message when the job itself ends in 'failed'", async () => {
    const root1 = makeFakeRoot1({ stateSequence: ["running", "failed"] });
    const fakeFs = makeFakeFs();
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });
    const entry = getCatalogEntry("qwen3-0.6b");

    await expect(service.downloadEntry(entry, entry.variants[0])).rejects.toMatchObject({ code: "transfer-failed" });
    expect(fakeFs.renames.length).toBe(0); // never moved a failed download's (nonexistent) file
  });

  test("a variant with no downloadable files throws before ever calling DownloadManager", async () => {
    const root1 = makeFakeRoot1();
    const fakeFs = makeFakeFs();
    const service = new LocalModelDownloadService(null, { root1Client: root1, fs: fakeFs, pollIntervalMs: 1 });

    await expect(service.downloadEntry({ id: "broken", kind: "llm" }, {})).rejects.toThrow(/no downloadable files/);
    expect(root1.createdJobs.length).toBe(0);
  });
});
