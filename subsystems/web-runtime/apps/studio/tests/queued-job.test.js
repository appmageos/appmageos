// 2026-12-11, the s09d dry run on a test laptop: StudioRpc.soundMusic {apply: true} waited behind other Studio work, hit the
// 30 s private-app request deadline twice, and both beds were then applied late, behind the caller's back. A queued
// Studio call is a job: it answers with its result when the work is quick, else {pending, job} before the deadline,
// and the work's outcome is kept on the job (cancellable while it waits).
import { test, expect } from "bun:test";
import StudioService, { QUEUED_JOB_WAIT_MS } from "../src/server/services/StudioService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
function fixture() {
  const service = Object.create(StudioService.prototype);
  Object.defineProperty(service, "log", { value: quiet, configurable: true });
  service.jobs = new Map();
  service.queue = Promise.resolve();
  service.appServer = { io: { emit() {} } };
  return service;
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test("the wait stays under the 30 s private-app request deadline", () => {
  expect(QUEUED_JOB_WAIT_MS).toBeLessThan(30000);
});

test("behind a long render, soundMusic answers pending with its job before the deadline; its outcome lands on the job", async () => {
  const service = fixture();
  service.jobWaitMs = 30;
  service.mapError = (e) => e;
  let release;
  service.queue = new Promise((r) => { release = r; }); // a render holds the queue
  let opened = 0;
  service.open = async () => { opened++; throw Object.assign(new Error("no Studio Document 'p'"), { code: "STUDIO_NOT_FOUND" }); };
  const out = await service.soundMusic({ project: "p", asset: "music", apply: true });
  expect(out.pending).toBe(true);
  expect(out.job.type).toBe("sound-music");
  expect(out.note).toMatch(/studio status/);
  expect(opened).toBe(0);
  release();
  await tick(30);
  const job = service.renderStatus({ job: out.job.id });
  expect(opened).toBe(1);
  expect(job.status).toBe("failed");
  expect(job.error.code).toBe("STUDIO_NOT_FOUND");
});

test("quick work answers with its result, as before", async () => {
  const service = fixture();
  expect(await service.queuedJob({ type: "sound-music", project: "p" }, async () => ({ applied: true }))).toEqual({ applied: true });
});

test("a pending job cancelled before its turn writes nothing and says so", async () => {
  const service = fixture();
  service.jobWaitMs = 10;
  let release;
  service.queue = new Promise((r) => { release = r; });
  let ran = false;
  const out = await service.queuedJob({ type: "sound-music", project: "p" }, async () => { ran = true; return {}; });
  service.renderCancel({ job: out.job.id });
  release();
  await tick(20);
  const job = service.renderStatus({ job: out.job.id });
  expect(ran).toBe(false);
  expect(job.status).toBe("cancelled");
});

test("a failure stays on the job and is thrown to a caller still waiting", async () => {
  const service = fixture();
  service.mapError = (e) => e;
  const err = Object.assign(new Error("refused"), { code: "STUDIO_PATCH_REJECTED" });
  await expect(service.queuedJob({ type: "sound-music", project: "p" }, async () => { throw err; })).rejects.toThrow(/refused/);
  const job = [...service.jobs.values()][0].job;
  expect(job.status).toBe("failed");
  expect(job.error.code).toBe("STUDIO_PATCH_REJECTED");
});
