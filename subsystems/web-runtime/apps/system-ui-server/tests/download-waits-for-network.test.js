// First-Run spec §2: a model download waits for the network instead of failing.
// The worker ends a job with reason "network-unavailable"; the job layer then says
// "waiting-for-network", starts nothing while the connectivity signal says offline, and starts the
// same artifact again (resuming the .part) on the change back to available. A real failure ends
// with a code and a plain sentence; every poll has a deadline.
import { test, expect, describe } from "bun:test";

import { LocalModelDownloadService } from "../src/server/ai/LocalModelDownloadService.js";
import { getCatalogEntry } from "../src/server/ai/LocalModelCatalog.js";

/** Each created job plays the next script: an array of job records returned by successive get()s. */
function scriptedRoot1(scripts) {
  const created = [];
  const ticks = new Map();
  return {
    created,
    async create(spec) {
      const jobId = `job-${created.length}`;
      created.push({ jobId, spec });
      ticks.set(jobId, 0);
      return { ok: true, jobId };
    },
    async get(jobId) {
      const script = scripts[Number(jobId.split("-")[1])] || scripts.at(-1);
      const tick = ticks.get(jobId);
      ticks.set(jobId, tick + 1);
      return { ok: true, job: { jobId, ...script[Math.min(tick, script.length - 1)] } };
    },
    async cancel() { return { ok: true }; },
    async addSharedModel() { return { ok: true, jobId: "install" }; },
    async getJob() { return { state: "succeeded" }; },
  };
}

/** Stands in for PlatformCapabilityService: getConnectivity() + onConnectivity(listener). */
function fakeConnectivity(state) {
  const listeners = new Set();
  return {
    state,
    listeners,
    async getConnectivity() { return { state: this.state, reason: "test", generation: 1 }; },
    onConnectivity(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(next) { this.state = next; for (const l of [...listeners]) l({ state: next, reason: "test", generation: 2 }); },
  };
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const NETWORK_DOWN = [{ state: "running", progress: 10, generation: 1 }, { state: "failed", phase: "waiting-for-network", reason: "network-unavailable", progress: 10 }];
const SUCCEEDS = [{ state: "running", progress: 50, generation: 1 }, { state: "succeeded", progress: 100 }];

function service(root1, connectivity, extra = {}) {
  return new LocalModelDownloadService(null, { root1Client: root1, pollIntervalMs: 1, connectivity, ...extra });
}

describe("model downloads wait for the network", () => {
  test("network lost mid-download: waits (no new job) and resumes the same artifact when it is back", async () => {
    const root1 = scriptedRoot1([NETWORK_DOWN, SUCCEEDS]);
    const net = fakeConnectivity("available");
    const entry = getCatalogEntry("qwen3-0.6b");
    const phases = [];
    // The worker saw the network go; the signal follows.
    const originalGet = root1.get.bind(root1);
    root1.get = async (jobId) => {
      const result = await originalGet(jobId);
      if (result.job.state === "failed") net.state = "unavailable";
      return result;
    };
    const done = service(root1, net).downloadEntry(entry, entry.variants[0], { onProgress: (p) => phases.push(p.phase) });

    await tick(40);
    expect(phases.at(-1)).toBe("waiting-for-network");
    expect(root1.created.length).toBe(1); // rule 2: nothing retries while offline

    net.emit("available");
    await done;
    expect(root1.created.length).toBe(2);
    expect(root1.created[1].spec.artifact).toBe(root1.created[0].spec.artifact); // resumes the .part
    expect(phases.at(-1)).toBe("downloading");
    expect(net.listeners.size).toBe(0); // every wait unsubscribed
  });

  test("offline before it starts: says so and creates no job until the internet is back", async () => {
    const root1 = scriptedRoot1([SUCCEEDS]);
    const net = fakeConnectivity("blocked");
    const entry = getCatalogEntry("qwen3-0.6b");
    const phases = [];
    const done = service(root1, net).downloadEntry(entry, entry.variants[0], { onProgress: (p) => phases.push(p.phase) });

    await tick(30);
    expect(root1.created.length).toBe(0);
    expect(phases).toEqual(["waiting-for-network"]);
    net.emit("available");
    await done;
    expect(root1.created.length).toBe(1);
  });

  test("a real failure ends at once with its code and a plain sentence, never the URL", async () => {
    const root1 = scriptedRoot1([[{ state: "failed", phase: "failed", reason: "not-found" }]]);
    const entry = getCatalogEntry("qwen3-0.6b");
    let error;
    try { await service(root1, fakeConnectivity("available")).downloadEntry(entry, entry.variants[0]); } catch (e) { error = e; }
    expect(error?.code).toBe("not-found");
    expect(error.message).toBe("The file is no longer available from its download source.");
    expect(error.message).not.toMatch(/https?:|huggingface/);
    expect(root1.created.length).toBe(1);
  });

  test("an older worker's free-text reason is never shown", async () => {
    const root1 = scriptedRoot1([[{ state: "failed", reason: "download failed after retries: https://huggingface.co/x" }]]);
    const entry = getCatalogEntry("qwen3-0.6b");
    let error;
    try { await service(root1, null).downloadEntry(entry, entry.variants[0]); } catch (e) { error = e; }
    expect(error?.code).toBe("transfer-failed");
    expect(error.message).not.toMatch(/https?:/);
  });

  test("the signal says online but the source stays unreachable: bounded tries, then a clear end", async () => {
    const root1 = scriptedRoot1([NETWORK_DOWN]);
    const entry = getCatalogEntry("qwen3-0.6b");
    let error;
    try {
      await service(root1, fakeConnectivity("unknown"), { confirmDelaysMs: [1, 1] }).downloadEntry(entry, entry.variants[0]);
    } catch (e) { error = e; }
    expect(error?.code).toBe("network-unavailable");
    expect(root1.created.length).toBe(3);
  });

  test("every poll has a deadline: a job that never changes ends as stalled", async () => {
    const root1 = scriptedRoot1([[{ state: "running", progress: 3, generation: 7 }]]);
    const entry = getCatalogEntry("qwen3-0.6b");
    const outcome = service(root1, null, { stallMs: 40 }).downloadEntry(entry, entry.variants[0]).then(() => "resolved", (e) => e.code);
    const winner = await Promise.race([outcome, tick(1500).then(() => "still polling")]);
    expect(winner).toBe("stalled");
  });

  test("Cancel while waiting for the network ends the wait and starts no job", async () => {
    const root1 = scriptedRoot1([SUCCEEDS]);
    const net = fakeConnectivity("unavailable");
    const entry = getCatalogEntry("qwen3-0.6b");
    const svc = service(root1, net);
    const done = svc.downloadEntry(entry, entry.variants[0]).then(() => "resolved", (e) => e.code);
    await tick(20);
    expect(svc.cancelEntry(entry.id)).toBe(true);
    expect(await done).toBe("cancelled");
    expect(root1.created.length).toBe(0);
    expect(net.listeners.size).toBe(0);
    expect(svc.cancelEntry(entry.id)).toBe(false); // nothing running any more
  });

  test("Cancel while downloading cancels the Root1 job and ends as cancelled", async () => {
    let cancelledJob = null;
    const root1 = scriptedRoot1([[{ state: "running", progress: 5, generation: 1 }]]);
    const originalGet = root1.get.bind(root1);
    root1.cancel = async (jobId) => { cancelledJob = jobId; return { ok: true }; };
    root1.get = async (jobId) => (cancelledJob ? { ok: true, job: { jobId, state: "cancelled" } } : originalGet(jobId));
    const entry = getCatalogEntry("qwen3-0.6b");
    const svc = service(root1, fakeConnectivity("available"));
    const done = svc.downloadEntry(entry, entry.variants[0]).then(() => "resolved", (e) => e.code);
    await tick(20);
    svc.cancelEntry(entry.id);
    expect(await done).toBe("cancelled");
    expect(cancelledJob).toBe("job-0");
  });
});
