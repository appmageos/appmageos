// 2026-12-10 showcase s09d ("make a video and play it"): the person's video only plays once its
// file is written, nothing hands out a render path whose file is gone (a trashed document's render
// at the very path the new one was about to write), and `play` opens the finished file itself.
import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import StudioService from "../src/server/services/StudioService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

async function fixture({ writeOutput = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-play-"));
  const opened = [];
  const service = Object.create(StudioService.prototype);
  Object.defineProperty(service, "log", { value: quiet, configurable: true });
  service.jobs = new Map();
  service.queue = Promise.resolve();
  service.registry = { parseParams: () => ({}) };
  service.appServer = { io: { emit() {} }, getService: async (name) => (name === "DesktopAppRegistryService" ? { openFile: async (file) => { opened.push(file); } } : null) };
  service.open = async () => ({ dir, state: async () => ({ errors: [], revision: "r1" }) });
  service.renderGate = async () => ({ passed: true, override: null }); // the QA gate has its own tests (qa-gate, qa-render-gate)
  service.renderer = { render: async () => {
    await mkdir(path.join(dir, "renders"), { recursive: true });
    if (writeOutput) await writeFile(path.join(dir, "renders", "v.mp4"), "video bytes");
    return { file: "renders/v.mp4" };
  } };
  return { dir, service, opened };
}

const settle = async (service, id) => {
  for (let i = 0; i < 400; i++) {
    const job = service.renderStatus({ job: id });
    if (!["queued", "running"].includes(job.status) && (job.status !== "done" || !job.play || job.played)) return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("job did not settle");
};

test("regression: render with play opens the written file once it is done", async () => {
  const { dir, service, opened } = await fixture();
  const { id } = service.renderStart({ project: "p", play: true });
  const job = await settle(service, id);
  expect(job.status).toBe("done");
  expect(opened).toEqual([path.join(dir, "renders", "v.mp4")]);
  expect(job.played).toEqual({ ok: true, file: path.join(dir, "renders", "v.mp4") });
  await rm(dir, { recursive: true, force: true });
});

test("regression: a render whose file was not written is not done, and nothing opens", async () => {
  const { dir, service, opened } = await fixture({ writeOutput: false });
  const { id } = service.renderStart({ project: "p", play: true });
  const job = await settle(service, id);
  expect(job.status).toBe("failed");
  expect(job.error.code).toBe("STUDIO_RENDER_OUTPUT_MISSING");
  expect(opened).toEqual([]);
  await rm(dir, { recursive: true, force: true });
});

test("regression: a finished job whose file is gone gives no path to open", async () => {
  const { dir, service } = await fixture();
  const { id } = service.renderStart({ project: "p" });
  await settle(service, id);
  expect((await service.renderStatusChecked({ job: id })).result.path).toBe(path.join(dir, "renders", "v.mp4"));
  await rm(dir, { recursive: true, force: true }); // the document went to the Trash
  const stale = await service.renderStatusChecked({ job: id });
  expect(stale.result.path).toBe(null);
  expect(stale.result.missing).toBe(true);
  expect((await service.renderJobsChecked({ project: "p" }))[0].result.path).toBe(null);
});

test("regression: Studio may reach the service that opens files (else play is refused live)", async () => {
  const manifest = JSON.parse(await Bun.file(new URL("../app.json", import.meta.url)).text());
  expect(manifest.backend.sharedServices).toContain("DesktopAppRegistryService");
});
