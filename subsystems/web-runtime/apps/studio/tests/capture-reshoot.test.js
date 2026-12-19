// Reshooting a take: same asset id (clips keep pointing at it), the old take folder set aside and put back on failure.
import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import StudioService from "../src/server/services/StudioService.js";

/** A capture-stop job, polled as clients do (renderStatus) until it is no longer running. */
async function settled(service, id) {
  for (let i = 0; i < 200; i++) {
    const job = service.renderStatus({ job: id });
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error("the job never finished");
}

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-reshoot-"));
  await mkdir(path.join(dir, "takes", "tour"), { recursive: true });
  await writeFile(path.join(dir, "takes", "tour", "events.jsonl"), "old\n");
  const started = [];
  let failStart = false;
  const service = Object.create(StudioService.prototype);
  service.jobs = new Map();
  service.open = async () => ({ dir, state: async () => ({ assets: { assets: [{ id: "tour" }] } }) });
  service.captureService = async () => ({ startTake: async o => {
    if (failStart) throw Object.assign(new Error("no screen"), { code: "CAPTURE_FAILED" });
    started.push(o); await mkdir(o.dir, { recursive: true }); return { id: o.id };
  } });
  return { dir, service, started, failOn: () => { failStart = true; } };
}

test("an existing take is only overwritten with replace, which keeps its id", async () => {
  const f = await fixture();
  try {
    await expect(f.service.captureStart({ project: "p", id: "tour" })).rejects.toThrow(/reshoot it with replace/);
    await f.service.captureStart({ project: "p", id: "tour", replace: true });
    expect(f.started[0].id).toBe("tour");
    expect(f.service.capturing.previous).toBe(path.join(f.dir, "takes", "tour.previous"));
    expect(await readFile(path.join(f.dir, "takes", "tour.previous", "events.jsonl"), "utf8")).toBe("old\n");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a reshoot that cannot start puts the old take back", async () => {
  const f = await fixture();
  try {
    f.failOn();
    await expect(f.service.captureStart({ project: "p", id: "tour", replace: true })).rejects.toThrow(/no screen/);
    expect(await readFile(path.join(f.dir, "takes", "tour", "events.jsonl"), "utf8")).toBe("old\n");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a reshoot whose recording cannot be stopped puts the old take back", async () => {
  const f = await fixture();
  try {
    await f.service.captureStart({ project: "p", id: "tour", replace: true });
    f.service.captureService = async () => ({ status: () => ({ state: "recording" }), stopTake: async () => { throw Object.assign(new Error("terminated"), { code: "RECORDING_FAILED" }); } });
    const job = await f.service.captureStop();
    const done = await settled(f.service, job.id);
    expect(done.status).toBe("failed");
    expect(done.error.message).toMatch(/terminated/);
    expect(await readFile(path.join(f.dir, "takes", "tour", "events.jsonl"), "utf8")).toBe("old\n");
    expect(f.service.capturing).toBe(null);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// SHOWCASE-bugs (2026-12-09): finalizing a long take outlasted the 30 s private-RPC deadline, so the stop reported a
// timeout while the take landed a minute later. The stop now answers at once with a job; the take is its result.
test("captureStop answers at once with a job whose result is the finished take", async () => {
  const f = await fixture();
  try {
    await f.service.captureStart({ project: "p", id: "tour", replace: true });
    let release;
    const slow = new Promise(r => { release = r; });
    f.service.captureService = async () => ({ status: () => ({ state: "recording", take: "tour" }), stopTake: async () => { await slow; throw Object.assign(new Error("finalize done"), { code: "X" }); } });
    const started = Date.now();
    const job = await f.service.captureStop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(job.type).toBe("capture-stop");
    expect(job.status).toBe("running");
    expect(job.take).toBe("tour");
    expect((await f.service.captureStop()).id).toBe(job.id); // a second stop while finishing is the same job
    release();
    expect((await settled(f.service, job.id)).status).toBe("failed");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("captureStop with nothing recording is refused at once", async () => {
  const f = await fixture();
  try {
    f.service.captureService = async () => ({ status: () => ({ state: "idle" }) });
    await expect(f.service.captureStop()).rejects.toThrow(/no take is recording/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// 2026-12-10 default, showcase b2: a 4-minute voice reshoot failed at stop ("the file keeps what was written"), and
// the new take's folder was deleted to put the old one back, so the recording was gone. It is kept beside it.
test("a reshoot that fails at stop keeps what was recorded beside the old take and says where", async () => {
  const f = await fixture();
  try {
    await f.service.captureStart({ project: "p", id: "tour", replace: true });
    await writeFile(path.join(f.dir, "takes", "tour", "video.mp4"), "partial recording");
    f.service.captureService = async () => ({ status: () => ({ state: "recording" }), stopTake: async () => { throw Object.assign(new Error("the recorder did not stop within 12 s; the file keeps what was written"), { code: "RECORDING_FAILED" }); } });
    const done = await settled(f.service, (await f.service.captureStop()).id);
    expect(done.status).toBe("failed");
    expect(await readFile(path.join(f.dir, "takes", "tour", "events.jsonl"), "utf8")).toBe("old\n");
    const aside = (await readdir(path.join(f.dir, "takes"))).find(n => n.startsWith("tour.failed-"));
    expect(aside).toBeTruthy();
    expect(await readFile(path.join(f.dir, "takes", aside, "video.mp4"), "utf8")).toBe("partial recording");
    expect(done.error.message).toContain(`kept in ${path.join("takes", aside, "video.mp4")}`);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a first take that fails at stop keeps its file and says where", async () => {
  const f = await fixture();
  try {
    await f.service.captureStart({ project: "p", id: "voice" });
    await writeFile(path.join(f.dir, "takes", "voice", "video.mp4"), "partial recording");
    f.service.captureService = async () => ({ status: () => ({ state: "recording" }), stopTake: async () => { throw Object.assign(new Error("terminated"), { code: "RECORDING_FAILED" }); } });
    const done = await settled(f.service, (await f.service.captureStop()).id);
    expect(done.status).toBe("failed");
    expect(await readFile(path.join(f.dir, "takes", "voice", "video.mp4"), "utf8")).toBe("partial recording");
    expect(done.error.message).toContain(`kept in ${path.join("takes", "voice", "video.mp4")}`);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
