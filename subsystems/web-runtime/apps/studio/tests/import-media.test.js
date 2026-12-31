// Adding a person's own file to a video: a job with progress that can be cancelled, on its own queue (a long render
// never holds a copy up), and nothing left behind when it is cancelled or the disk is full.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readdir, writeFile, readFile, chmod, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import StudioService from "../src/server/services/StudioService.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { copyIntoMedia } from "../src/server/engine/MediaCopy.js";
import { probeMedia, runProcess } from "../src/server/render/MediaProbe.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
let home, service, events;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "studio-import-"));
  events = [];
  service = Object.create(StudioService.prototype);
  Object.defineProperty(service, "log", { value: quiet, configurable: true });
  Object.assign(service, { home, libraryRoot: path.join(home, "Videos/Studio"), registry: createDefaultRegistry(), jobs: new Map(), queue: Promise.resolve(),
    appServer: { io: { emit: (_topic, job) => events.push(job) } } });
  await mkdir(service.libraryRoot, { recursive: true });
  await StudioDocument.create(path.join(service.libraryRoot, "v.amstudio"), { id: "v", title: "V" }, { registry: service.registry });
});
afterEach(() => rm(home, { recursive: true, force: true }));

const media = () => path.join(service.libraryRoot, "v.amstudio/media");
const assets = async () => (await service.projectState({ project: "v" })).assets.assets;
const finished = async (id) => { for (let i = 0; i < 400; i++) { const j = service.renderStatus({ job: id }); if (!["queued", "running"].includes(j.status)) return j; await new Promise(r => setTimeout(r, 10)); } throw new Error("the job did not finish"); };

describe("copyIntoMedia", () => {
  test("the copy is the file, named by its content, with progress up to the whole size; the same file again is not copied", async () => {
    const bytes = Buffer.alloc(9 * 1024 * 1024 + 17, 7);
    await writeFile(path.join(home, "a.mp4"), bytes);
    const seen = [];
    const first = await copyIntoMedia(path.join(home, "a.mp4"), media(), { ext: ".mp4", onProgress: p => seen.push(p.copied / p.total) });
    const sha = createHash("sha256").update(bytes).digest("hex");
    expect(first).toEqual({ name: `sha256-${sha}.mp4`, sha256: sha, bytes: bytes.length, existed: false });
    expect((await readFile(path.join(media(), first.name))).equals(bytes)).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.at(-1)).toBe(1);
    expect((await copyIntoMedia(path.join(home, "a.mp4"), media(), { ext: ".mp4" })).existed).toBe(true);
    expect(await readdir(media())).toEqual([first.name]);
  });

  test("cancelled half way, or without room for it: nothing is left in the document's folder", async () => {
    await writeFile(path.join(home, "a.mp4"), Buffer.alloc(12 * 1024 * 1024, 1));
    const stop = new AbortController();
    await expect(copyIntoMedia(path.join(home, "a.mp4"), media(), { ext: ".mp4", signal: stop.signal, onProgress: () => stop.abort() })).rejects.toMatchObject({ code: "CANCELLED" });
    expect(await readdir(media())).toEqual([]);
    await expect(copyIntoMedia(path.join(home, "a.mp4"), media(), { ext: ".mp4", free: async () => 1000 })).rejects.toMatchObject({ code: "STUDIO_DISK_FULL" });
    expect(await readdir(media())).toEqual([]);
  });

  test("a part file left by a copy that died is removed by the next import", async () => {
    await writeFile(path.join(media(), ".import-00000000-0000-4000-8000-000000000000.part"), "half");
    await writeFile(path.join(home, "b.png"), "picture");
    await copyIntoMedia(path.join(home, "b.png"), media(), { ext: ".png" });
    expect((await readdir(media())).filter(n => n.endsWith(".part"))).toEqual([]);
  });

  test.skipIf(process.getuid() === 0)("a file or folder without permission is said in plain words", async () => {
    await writeFile(path.join(home, "c.png"), "picture");
    await chmod(media(), 0o500);
    try { await expect(copyIntoMedia(path.join(home, "c.png"), media(), { ext: ".png" })).rejects.toMatchObject({ code: "STUDIO_FILE_UNREADABLE" }); }
    finally { await chmod(media(), 0o700); }
  });
});

describe.skipIf(!hasFfmpeg)("assetsImport", () => {
  const picture = (name = "test picture.png") => { const f = path.join(home, name); spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180", "-frames:v", "1", f]); return f; };

  test("background answers the job at once; it finishes although a render holds the render queue", async () => {
    service.queue = new Promise(() => {});
    const { job } = await service.assetsImport({ project: "v", file: picture(), license: "own", background: true });
    expect(job).toMatchObject({ type: "import", project: "v", file: "test picture.png" });
    const done = await finished(job.id);
    expect(done.error).toBe(null);
    expect(done).toMatchObject({ status: "done", fraction: 1, result: { kind: "image", facts: { sourceName: "test picture.png", width: 320 } } });
    expect((await assets()).map(a => a.id)).toEqual([done.result.id]);
    expect(events.at(-1)).toMatchObject({ id: job.id, status: "done" });
  });

  test("a quick import still answers with the asset", async () => {
    expect(await service.assetsImport({ project: "v", file: picture(), id: "logo", license: "own" })).toMatchObject({ id: "logo", kind: "image", license: { id: "own" } });
  });

  test("a file that takes too long to read is not called unusable: the person is told what to do", async () => {
    service.probeMs = 1;
    await expect(service.assetsImport({ project: "v", file: picture(), license: "own" })).rejects.toMatchObject({ code: "STUDIO_FILE_SLOW" });
    expect(await assets()).toEqual([]);
  });

  test("cancelled while the file is being read: cancelled, not failed", async () => {
    const stop = new AbortController();
    const reading = probeMedia(picture(), { signal: stop.signal });
    stop.abort();
    await expect(reading).rejects.toMatchObject({ code: "CANCELLED" });
  });

  test("cancelled while the reading program hangs and doesn't end by itself: over within seconds", async () => {
    const stop = new AbortController(), started = Date.now();
    // A program that ignores the request to end, like one that waits for a drive that doesn't answer.
    const reading = runProcess("sh", ["-c", "trap '' TERM; echo ready; while :; do sleep 0.2; done"], { signal: stop.signal, onStdoutLine: () => stop.abort(), timeoutMs: 8000 });
    await expect(reading).rejects.toMatchObject({ code: "CANCELLED" });
    expect(Date.now() - started).toBeLessThan(6000);
  }, 10_000);

  test("cancelled before its turn: no asset, no file", async () => {
    let release;
    service.importQueue = new Promise(r => { release = r; });
    const { job } = await service.assetsImport({ project: "v", file: picture(), license: "own", background: true });
    service.renderCancel({ job: job.id });
    release();
    expect((await finished(job.id)).status).toBe("cancelled");
    await service.importQueue;
    expect(await assets()).toEqual([]);
    expect(await readdir(media())).toEqual([]);
  });

  test("a file that is not media is refused in plain words; the document is unchanged", async () => {
    await writeFile(path.join(home, "notes.bin"), "not a video");
    await expect(service.assetsImport({ project: "v", file: path.join(home, "notes.bin"), license: "own" })).rejects.toMatchObject({ code: "STUDIO_UNSUPPORTED_MEDIA" });
    expect(await assets()).toEqual([]);
  });

  test("the copy is taken away again when the document cannot take the asset", async () => {
    await expect(service.assetsImport({ project: "v", file: picture(), id: "Not An Id!", license: "own" })).rejects.toThrow();
    expect(await readdir(media())).toEqual([]);
  });
});
