// 2026-12-11, a test laptop build: a ramp encode outlasts the 30 s private-app request deadline, and when its clip switch
// was then refused (s09d c-ask) the refusal was lost with the timed-out call; the build waited 15 minutes blind.
// A ramp is a job: `background` returns it at once, and its outcome, a refusal with its problems included, stays on it.
import { test, expect } from "bun:test";
import StudioService from "../src/server/services/StudioService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function fixture(state) {
  const service = Object.create(StudioService.prototype);
  Object.defineProperty(service, "log", { value: quiet, configurable: true });
  service.jobs = new Map();
  service.queue = Promise.resolve();
  service.appServer = { io: { emit() {} } };
  service.open = async () => ({ state: async () => state });
  return service;
}

const settle = async (service, id) => {
  for (let i = 0; i < 400; i++) {
    const job = service.renderStatus({ job: id });
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("job did not settle");
};

const params = { project: "/p/doc.amstudio", asset: "take", id: "take-ramp-c", clip: "s.c", ramps: [{ from: 1, to: 5, rate: 3 }], actor: "test" };

test("regression: a background ramp returns its job, and a refusal stays on the job with its message", async () => {
  const service = fixture({ assets: { assets: [{ id: "take", kind: "image" }] }, presentation: { tracks: [] } });
  const r = await service.speedRamp({ ...params, background: true });
  expect(r.job?.type).toBe("speed-ramp");
  expect(r.job.asset).toBe("take-ramp-c");
  expect(r.job.clip).toBe("s.c");
  const job = await settle(service, r.job.id);
  expect(job.status).toBe("failed");
  expect(job.error.code).toBe("STUDIO_INVALID_INPUT");
  expect(job.error.message).toMatch(/not a video asset/);
  expect(service.renderJobs({ project: params.project }).map(j => j.id)).toContain(r.job.id);
});

test("a ramp without background still answers with its result or error, and is listed as a job", async () => {
  const service = fixture({ assets: { assets: [{ id: "take", kind: "image" }] }, presentation: { tracks: [] } });
  await expect(service.speedRamp(params)).rejects.toThrow(/not a video asset/);
  const [job] = service.renderJobs({});
  expect(job.type).toBe("speed-ramp");
  expect(job.status).toBe("failed");
});
