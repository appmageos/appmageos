// One test per thing a person could not do in Studio without the Assistant, done the way a person does it: the words on
// a button or a field are looked for in the real window and pressed, against the real engine. It imports nothing that
// came with a fix, so each test runs, and fails for its own reason, on the code before it.
import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { studioWindow } from "./fixtures/studio-window.js";
import { button, field, press, seen, set, visible } from "./fixtures/mini-dom.js";
import { compile } from "../src/server/engine/Compiler.js";
import { timelineInfo } from "../src/server/services/PreviewTimeline.js";

setDefaultTimeout(90_000); // real files, on a machine that may be busy

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
let w;
beforeEach(async () => { w = await studioWindow({ page: true }); });
afterEach(() => w.close());

const root = () => w.tab().root;
const panel = mode => root().querySelector(`[data-mode-panel="${mode}"]`);
const clips = () => w.tab().document.presentation.tracks.flatMap(t => t.clips);
async function until(what, ready) {
  for (let i = 0; i < 2400; i++) { if (await ready()) return; await new Promise(r => setTimeout(r, 25)); } // a minute: a render on a busy machine
  throw new Error(`nothing happened: ${what}. The window says: ${seen(root())}`);
}

/** A video with one 4 s red clip that has sound. Made with calls that were always there. */
async function film() {
  await w.run("createProject", { title: "Trip" });
  const file = path.join(w.home, "red.mp4");
  spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", file]);
  await w.service.assetsImport({ project: "trip", file, id: "red", license: "own" });
  await w.service.projectPatch({ project: "trip", ops: [{ op: "replace", path: "/presentation/tracks", value: [{ id: "video", kind: "video", role: "visual", clips: [{ id: "c1", asset: "asset:red", at: 0, duration: 4 }] }] }] });
  await w.tab().load();
}

/** The timeline as the open preview shows it, with the playhead at `time`; `clip` is the one the person clicked. */
async function timeline(time, clip = null) {
  const s = w.tab();
  const state = await (await w.service.open("trip")).state(w.service.registry);
  const plan = compile(state, w.service.registry);
  const section = root().querySelector("[data-preview-section]");
  section.hidden = false;
  if (!section.querySelector("[data-preview-timeline]")) section.innerHTML = '<div data-preview-timeline></div><div data-clip-panel hidden></div>';
  s.timeline?.destroy?.();
  s.preview = { t: time, plan, url: rel => rel, clock: { time: () => time, playing: false }, manifest: { plan, revision: state.revision, timeline: { ...timelineInfo(state, plan), sprites: {}, peaks: {} } } };
  s.mountTimeline();
  s.timeline.setTime(time);
  if (clip) s.timeline.select({ clips: [clip] });
  await s.loadHistory?.();
  return section;
}

/** A renderer that says what it was asked for, and writes a file when `finish` lets it. */
function renderer({ hold = false } = {}) {
  const asked = [];
  w.service.renderGate = async () => ({ passed: true });
  w.service.renderer.render = (doc, _state, { formatId, exporter, signal, onProgress }) => new Promise((ok, fail) => {
    asked.push({ format: formatId, crf: exporter.crf });
    onProgress({ phase: "encode", fraction: 0.25 });
    signal.addEventListener("abort", () => fail(Object.assign(new Error("stopped"), { code: "CANCELLED" })), { once: true });
    if (hold) return;
    const key = `r${asked.length}`, file = path.join("renders", `${key}.mp4`);
    const rec = { key, file, duration: 4, format: { id: "wide", width: 1920, height: 1080 }, renderedAt: new Date().toISOString() };
    writeFile(path.join(doc.dir, file), "video bytes").then(() => writeFile(path.join(doc.dir, "renders", `${key}.json`), JSON.stringify(rec))).then(() => ok(rec), fail);
  });
  return asked;
}

describe.skipIf(!hasFfmpeg)("by hand", () => {
  test("STU-2: a title is added with Add title, and its words are changed beside the timeline", async () => {
    await film();
    press(panel("edit"), "Add title");
    set(w.page.body, "Text", "OUR TRIP");
    press(w.page.body.querySelector("dialog"), "Add");
    await until("no title came", () => clips().length === 2);
    const title = clips().find(c => c.template);
    expect(title.params.title).toBe("OUR TRIP");
    const beside = await timeline(0, title.id);
    expect(field(beside, "Text").value).toBe("OUR TRIP");
    set(beside, "Text", "Our summer");
    await until("the words stayed", () => clips().find(c => c.template).params.title === "Our summer");
  });

  test("STU-3: the clip a person clicked has a volume, a mute and fades", async () => {
    await film();
    const beside = await timeline(0, "c1");
    set(beside, "Volume", "50");
    await until("the volume stayed", () => clips()[0].volume === 0.5);
    set(beside, "Mute", true);
    await until("it is not muted", () => clips()[0].volume === 0);
    set(beside, "Fade out (seconds)", "1");
    await until("no fade", () => clips()[0].effects.some(e => e.plugin === "fade" && e.params.out === 1));
  });

  test("STU-5: a running render has a Cancel button that stops it", async () => {
    await film();
    renderer({ hold: true });
    press(panel("edit"), "Render");
    await until("no render started", () => w.tab().jobs.some(j => j.status === "running"));
    await w.run("setMode", { mode: "export" });
    w.tab().renderJobs();
    const row = panel("export").querySelector("[data-jobs]");
    press(row, "Cancel");
    await until("the render went on", () => [...w.service.jobs.values()].filter(e => !e.job.type).every(e => e.job.status === "cancelled"));
  });

  test("STU-7: Export asks for the quality, and a finished video is saved where the person says", async () => {
    await film();
    const asked = renderer();
    await w.run("setMode", { mode: "export" });
    field(panel("export"), "Quality").value = "small";
    press(panel("export"), "Render");
    await until("nothing was rendered", () => w.tab().renders.some(r => r.path));
    expect(asked[0].crf).toBeGreaterThan(20); // smaller than what every render was
    const desktop = path.join(w.home, "Desktop");
    await mkdir(desktop);
    w.app.showFileSelectorDialog = async mode => (mode === "open-folder" ? [desktop] : null);
    press(panel("export"), "Save a copy…");
    await until("no copy came", async () => (await readdir(desktop)).includes("Trip.mp4"));
  });

  test("STU-8: Edit says why Render can't work, then shows the render and where its file is", async () => {
    await w.run("createProject", { title: "Empty" });
    expect(seen(panel("edit"))).toContain("Then you can render.");
    await w.run("closeProject", {});
    await film();
    expect(seen(panel("edit"))).not.toContain("Then you can render.");
    renderer();
    const launched = [];
    const rpc = w.app.rpc;
    w.app.rpc = (name, params) => { if (name === "DesktopAppRegistryRpc.launchApp") launched.push(params); return rpc.call(w.app, name, params); };
    press(panel("edit"), "Render");
    await until("Edit never showed the finished render", () => panel("edit").querySelectorAll("button").some(b => visible(b) && b.textContent === "Show in Files"));
    panel("edit").querySelectorAll("button").find(b => b.textContent === "Show in Files").click();
    await until("Files did not open", () => launched.length === 1);
    expect(launched[0].filePath).toEndWith("trip.amstudio/renders");
  });

  test("STU-9: split, delete, undo and redo are buttons on the timeline", async () => {
    await film();
    press(await timeline(1.5), "Split");
    await until("it was not split", () => clips().length === 2);
    press(await timeline(0, clips()[0].id), "Delete");
    await until("it was not deleted", () => clips().length === 1);
    press(await timeline(0), "Undo");
    await until("it did not come back", () => clips().length === 2);
    press(await timeline(0), "Redo");
    await until("it was not deleted again", () => clips().length === 1);
  });

  test("a first simple video, one clip and nothing else, renders with one press", async () => {
    await film();
    // a small frame: it is encoded for real, and at full size that took over a minute on a busy machine
    await w.service.projectPatch({ project: "trip", ops: [{ op: "replace", path: "/document/formats", value: [{ id: "wide", width: 640, height: 360 }] }] });
    await w.tab().load();
    press(panel("edit"), "Render");
    await until("no render came", () => w.tab().jobs.some(j => !j.type && ["done", "failed"].includes(j.status)));
    await w.idle();
    expect(w.tab().jobs.filter(j => !j.type).map(j => [j.status, j.error?.message ?? null])).toEqual([["done", null]]);
    const [made] = (await w.service.renderList({ project: "trip" })).filter(r => r.path);
    expect([made.measured.duration, made.measured.hasAudio]).toEqual([4, true]);
    expect(seen(panel("edit"))).not.toMatch(/no music|music stops|checks found/i);
  }, 120_000);

  test("a render the checks refuse can be made all the same, once the person has read why", async () => {
    await film();
    const asked = renderer();
    const overrides = [];
    w.service.renderGate = async function (doc, state, options) { // the real gate's answer to a video that fails it
      if (options.override) { overrides.push(options.override); return { passed: false, override: options.override }; }
      throw Object.assign(new Error("QA"), { code: "STUDIO_QA_FAILED", details: { blockers: ["black picture from 1.0 s to 2.0 s"] } });
    };
    await w.run("setMode", { mode: "export" });
    field(panel("export"), "Quality").value = "small";
    press(panel("export"), "Render");
    await until("the refusal is not shown", () => seen(panel("export").querySelector("[data-jobs]")).includes("black picture from 1.0 s to 2.0 s"));
    expect(asked).toEqual([]);
    button(panel("export").querySelector("[data-jobs]"), "Render anyway: wide").click();
    await until("it was not rendered", () => w.tab().renders.some(r => r.path));
    expect(asked).toEqual([{ format: "wide", crf: 27 }]); // the same choices as the refused one
    expect(overrides[0].reason.length).toBeGreaterThan(7);
    expect(seen(panel("export").querySelector("[data-jobs]"))).not.toContain("black picture");
  });

  test("a render that failed for another reason offers no Render anyway", async () => {
    await film();
    w.service.renderGate = async () => ({ passed: true });
    w.service.renderer.render = async () => { throw Object.assign(new Error("ffmpeg exited 1"), { code: "ENGINE" }); };
    await w.run("setMode", { mode: "export" });
    press(panel("export"), "Render");
    await until("the failure is not shown", () => seen(panel("export").querySelector("[data-jobs]")).includes("could not be made"));
    expect(() => button(panel("export").querySelector("[data-jobs]"), "Render anyway: wide")).toThrow();
    const { id } = w.tab().jobs.find(j => j.status === "failed");
    await expect(w.run("renderAnyway", { job: id })).rejects.toThrow("did not stop");
  });
});

describe("two windows", () => {
  let other;
  beforeEach(async () => {
    w.service.trashOptions = { renameNoReplace: async () => 38 }; // ENOSYS; replaced where a folder is moved
    await w.run("createProject", { title: "Trip" });
    other = await studioWindow({ page: true, beside: w });
    other.app.said = [];
    other.app.alertDialog = async text => { other.app.said.push(text); };
    await other.run("selectProject", { project: "trip" });
  });
  afterEach(() => other.close());

  test("a rename in one, and its undo by the Assistant, show in the other at once", async () => {
    await w.run("renameProject", { project: "trip", title: "Summer" });
    await until("the other window kept the old title", () => other.tab().document.document.title === "Summer" && other.app.library[0]?.title === "Summer");
    expect(other.app.tabsModel.active.title).toBe("Summer");
    await w.service.projectUndo({ project: "trip", actor: "assistant" });
    await until("the undone title stayed", () => other.app.library[0]?.title === "Trip" && w.app.library[0]?.title === "Trip" && w.tab().document.document.title === "Trip");
  });

  test("a video deleted in one closes in the other, which says so; the first says nothing", async () => {
    const { rename } = await import("node:fs/promises");
    w.service.trashOptions = { renameNoReplace: (from, to) => rename(from, to).then(() => 0, e => -e.errno) };
    w.app.said = [];
    w.app.alertDialog = async text => { w.app.said.push(text); };
    await w.run("deleteProject", { project: "trip", revision: (await w.service.projectState({ project: "trip" })).revision });
    await until("its tab stayed open", () => !other.app.tabsModel.findProject("trip") && other.app.library.length === 0);
    expect(other.app.said).toEqual(["“Trip” was moved to the Trash, so its tab was closed. You can put it back from the Trash in Files."]);
    expect(w.app.said).toEqual([]);
  });

  test("a video made in one is on the other's Home", async () => {
    await w.run("duplicateProject", { project: "trip" });
    await until("the copy did not appear", () => other.app.library.length === 2);
  });
});

test("Loop scene loops a video without scenes as a whole, and a scene when there is one", async () => {
  await film();
  await timeline(1);
  const engine = w.tab().preview, range = { from: 0, to: 4 };
  let scene = null;
  Object.assign(engine, { range, loop: null, setLoop(loop) { this.loop = loop; }, state: () => ({ scene, loop: engine.loop, approximated: [] }), scenes: () => (scene ? [{ id: scene, start: 1, end: 2 }] : []) });
  w.tab().updateTransport = () => {};
  await w.run("rangePreview", w.tab().loopInput(true));
  expect(engine.loop).toEqual(range);
  await w.run("rangePreview", w.tab().loopInput(false));
  expect(engine.loop).toBeNull();
  scene = "s1";
  await w.run("rangePreview", w.tab().loopInput(true));
  expect(engine.loop).toEqual({ from: 1, to: 2 });
});

test("Seek and step keys pressed again before the picture is there are not lost", async () => {
  await film();
  await timeline(0);
  const engine = w.tab().preview, app = w.app;
  let now = 0;
  const later = new Promise(done => setTimeout(done, 200)); // the picture takes a while
  Object.assign(engine, { range: { from: 0, to: 4 }, pause() {}, scenes: () => [], state: () => ({ scene: null }), clock: { time: () => now, playing: false },
    async seek(t) { now = Math.round(t * 30) / 30; await later; this.t = now; return this.t; }, step(frames) { return this.seek(now + frames / 30); } });
  w.tab().updateTransport = () => {};
  const keys = new Map();
  app.registerHotkey = (name, _combo, _label, run) => { keys.set(name, run); return () => {}; };
  app.shownId = w.tab().id;
  app.registerPreviewKeys();
  const press = async (...names) => { for (const name of names) { keys.get(name)(); if (name !== "preview-fwd-1s") await new Promise(done => setTimeout(done, 20)); } };
  await press("preview-fwd-1s", "preview-fwd-1s", "preview-fwd-1s", "preview-back-1s", "preview-fwd");
  expect(now).toBeCloseTo(2 + 1 / 30, 5);
  await later;
});
