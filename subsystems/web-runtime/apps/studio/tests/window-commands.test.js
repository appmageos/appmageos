// What a person has in Studio's window besides editing, run through the app's real commands on the real service:
// the library read again, the kept render work, playing a finished render and the shared preview link.
import { test, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PreviewLinks } from "../src/server/services/PreviewLinks.js";
import { studioWindow } from "./fixtures/studio-window.js";

setDefaultTimeout(60_000);
let w, dir;
const saved = globalThis.location;
beforeEach(async () => {
  w = await studioWindow({ page: true });
  await w.run("createProject", { title: "Trip" });
  dir = path.join(w.home, "Videos/Studio/trip.amstudio");
});
afterEach(async () => { globalThis.location = saved; await w.close(); });

test("Home read again shows what is on the disk now", async () => {
  await w.service.projectCreate({ id: "beach", title: "Beach", kind: "video", formats: [{ id: "wide", width: 1920, height: 1080 }] });
  const { verification } = await w.app.refreshLibrary({});
  expect(verification.passed).toBe(true);
  expect(w.app.library.map(v => v.id).sort()).toEqual(["beach", "trip"]);
  await rm(path.join(w.home, "Videos/Studio/beach.amstudio"), { recursive: true });
  await w.app.refreshLibrary({});
  expect(w.app.library.map(v => v.id)).toEqual(["trip"]);
});

test("kept render work is counted, and clearing it leaves the finished renders and the media", async () => {
  await writeFile(path.join(dir, "renders/r1.mp4"), "video");
  const stats = (await w.run("readCacheStats")).document;
  const cache = path.join(stats.dir, "scenes");
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, "one.mp4"), "12345");
  expect((await w.run("readCacheStats")).document.scenes.files).toBe(1);
  const { verification } = await w.app.clearCache({});
  expect(verification.passed).toBe(true);
  expect(await readdir(cache).catch(() => [])).toEqual([]);
  expect(await readdir(path.join(dir, "renders"))).toContain("r1.mp4");
});

test("kept render work is not cleared under a running render", async () => {
  w.tab().activeJobs = () => [{ id: "j1" }];
  await expect(w.app.clearCache({})).rejects.toMatchObject({ code: "TARGET_NOT_READY" });
});

test("a finished render plays in Export, and one that isn't there is refused", async () => {
  await writeFile(path.join(dir, "renders/r1.mp4"), "video");
  await writeFile(path.join(dir, "renders/r1.json"), JSON.stringify({ key: "r1", file: "renders/r1.mp4", duration: 2, format: { id: "wide" }, renderedAt: new Date().toISOString() }));
  await w.tab().load();
  const { result, verification } = await w.app.playRender({ key: "r1" });
  expect(result.path).toBe(path.join(dir, "renders/r1.mp4"));
  expect(verification.passed).toBe(true);
  await expect(w.app.playRender({ key: "none" })).rejects.toThrow();
  expect(w.tab().playing).toBe("r1");
});

test("a shared preview link works until it is revoked", async () => {
  // made when the service starts, which this window's service doesn't
  w.service.previewShares = new PreviewLinks({ file: path.join(w.home, "links.json") });
  w.service.previewLan = { where: () => null, reconcile: async () => null };
  globalThis.location = { origin: "http://studio.test" };
  const shared = await w.app.sharePreview({});
  expect(shared.verification.passed).toBe(true);
  const { id } = shared.result;
  const live = async () => (await w.service.previewLinks({ project: "trip" })).links.filter(link => link.id === id && !link.revokedAt).length;
  expect(await live()).toBe(1);
  await w.app.revokePreview({ id });
  expect(await live()).toBe(0);
  expect(w.tab().previewShare).toBe(null);
});
