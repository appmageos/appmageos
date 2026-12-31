// A person makes a video without the Assistant: every step below is the command its button runs, against the real
// engine, with test patterns and tones as media. The rendered file is measured, not assumed.
import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { studioWindow } from "./fixtures/studio-window.js";
import { ClipPanel } from "../src/client/tabs/ClipPanel.js";
import { TITLE_KINDS, titleKindOf, titleParams } from "../src/client/tabs/titles.js";
import { fadeAt } from "../src/client/preview/curves.js";
import { JobList } from "../src/client/tabs/JobList.js";
import { jobWords } from "../src/client/tabs/jobs.js";
import { saveCopy } from "../src/server/engine/MediaCopy.js";
import { buttonEdits } from "../src/client/timeline/gestures.js";

setDefaultTimeout(60_000); // real files, on a machine that may be busy

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
let w;
beforeEach(async () => { w = await studioWindow(); });
afterEach(() => w.close());

const make = (name, ...args) => { const f = path.join(w.home, name); const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, f]); if (r.status) throw new Error(String(r.stderr)); return f; };
/** `seconds` of one colour with a tone. */
const clip = (name, color, tone, seconds) => make(name, "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=30:d=${seconds}`, "-f", "lavfi", "-i", `sine=f=${tone}:d=${seconds}`, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest");
const still = (name, color) => make(name, "-f", "lavfi", "-i", `color=c=${color}:s=640x360`, "-frames:v", "1");
const tone = (name, hz, seconds) => make(name, "-f", "lavfi", "-i", `sine=f=${hz}:d=${seconds}`);
const tracks = () => w.tab().document.presentation.tracks;

describe.skipIf(!hasFfmpeg)("adding media", () => {
  test("files added from Edit are copied in and put one after the other on the timeline; music goes under them", async () => {
    await w.run("createProject", { title: "My trip" });
    const r = await w.run("addMedia", { files: [clip("beach.MP4", "red", 440, 2), still("photo one.png", "blue"), tone("song.wav", 220, 5)], place: true });
    expect(r.jobs.map(j => j.file)).toEqual(["beach.MP4", "photo one.png", "song.wav"]);
    expect(r.refused).toEqual([]);
    await w.idle();
    expect(tracks().map(t => [t.id, t.kind, t.clips.length])).toEqual([["video", "video", 2], ["music", "audio", 1]]);
    expect(w.tab().document.assets.assets.map(a => [a.kind, a.facts.sourceName, a.license.id])).toEqual([["video", "beach.MP4", "own"], ["image", "photo one.png", "own"], ["audio", "song.wav", "own"]]);
    expect(w.tab().previews).toBe(1); // the first clip opens the preview and its timeline
    expect(w.tab().notices).toEqual([]);
    expect(w.tab().lint.formats.wide).toMatchObject({ ok: true, duration: 6 }); // 2 s of video, a 4 s picture
  });

  test("from Media they are only added; a file that is no media is named and refused, the others still come in", async () => {
    await w.run("createProject", { title: "My trip" });
    await writeFile(path.join(w.home, "letter.odt"), "text");
    await writeFile(path.join(w.home, "broken.mp4"), "not a video");
    const r = await w.run("addMedia", { files: [path.join(w.home, "letter.odt"), path.join(w.home, "broken.mp4"), still("p.png", "blue")] });
    expect(r.refused).toMatchObject([{ file: "letter.odt", code: "STUDIO_UNSUPPORTED_MEDIA" }]);
    expect(w.tab().notices[0]).toStartWith("letter.odt: Studio can't use this file.");
    await w.idle();
    expect(w.tab().document.assets.assets.map(a => a.facts.sourceName)).toEqual(["p.png"]);
    expect(w.tab().jobs.find(j => j.file === "broken.mp4")).toMatchObject({ status: "failed", error: { code: "STUDIO_UNSUPPORTED_MEDIA" } });
    expect(tracks()).toEqual([]);
  });

  test("a file still being added can be stopped: nothing of it is in the video", async () => {
    await w.run("createProject", { title: "My trip" });
    let release;
    w.service.importQueue = new Promise(r => { release = r; });
    const { jobs } = await w.run("addMedia", { files: [still("p.png", "blue")], place: true });
    expect(w.app.readStudioState({}).imports).toMatchObject([{ file: "p.png", status: "queued" }]);
    const stopped = await w.run("cancelJob", { job: jobs[0].job });
    expect(stopped.status).toBe("cancelled");
    release();
    await w.idle();
    expect(w.tab().document.assets.assets).toEqual([]);
    expect(tracks()).toEqual([]);
  });

  test("an empty video says what is missing instead of a failed preview", async () => {
    await w.run("createProject", { title: "Empty" });
    delete w.tab().openPreview;
    let error = null;
    try { await w.run("openPreview", {}); } catch (e) { error = e; }
    expect(error?.message).toMatch(/nothing to play yet/);
  });
});

describe.skipIf(!hasFfmpeg)("the timeline's buttons", () => {
  test("split, delete, undo and redo with what each button runs; deleting the last clip leaves a way back", async () => {
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [clip("a.mp4", "red", 440, 4)], place: true });
    await w.idle();
    const view = (time, selection = []) => {
      const c = tracks().flatMap(t => t.clips.map((k, i, all) => { const at = all.slice(0, i).reduce((n, x) => n + (x.duration ?? 4), 0); return [k.id, { id: k.id, lane: "video", at, end: at + (k.duration ?? 4) }]; }));
      return buttonEdits({ clips: new Map(c), selection, time });
    };
    expect(view(0)).toEqual({ split: null, delete: null, duplicate: null });
    await w.run("editTimeline", view(1.5).split); // nothing selected: the picture under the playhead
    expect(tracks()[0].clips.map(c => c.duration)).toEqual([1.5, 2.5]);
    await w.run("editTimeline", view(0, [tracks()[0].clips[0].id]).delete);
    expect(tracks()[0].clips.length).toBe(1);
    await w.tab().loadHistory();
    expect(w.tab().history).toEqual({ undo: true, redo: false });
    await w.run("undoEdit");
    expect(tracks()[0].clips.length).toBe(2);
    await w.tab().loadHistory();
    expect(w.tab().history).toEqual({ undo: true, redo: true });
    await w.run("redoEdit");
    await w.run("editTimeline", { op: "delete", clip: tracks()[0].clips[0].id });
    expect(w.tab().clipCount).toBe(0);
    await w.tab().loadHistory();
    expect(w.tab().history.undo).toBe(true);
    await w.run("undoEdit");
    expect(w.tab().clipCount).toBe(1);
  });

  test("an edit that cannot be made is explained without the engine's words", async () => {
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [clip("a.mp4", "red", 440, 2)], place: true });
    await w.idle();
    const edit = { op: "trim", clip: tracks()[0].clips[0].id, edge: "out", by: 5 };
    let error = null;
    try { await w.run("editTimeline", edit); } catch (e) { error = e; }
    expect(w.tab().editRefusal(error, edit)).toMatch(/can't be trimmed that far/);
  });
});

describe.skipIf(!hasFfmpeg)("titles", () => {
  test("a title goes over the picture at the playhead, on its own track, and its words can be changed", async () => {
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [still("p.png", "blue")], place: true });
    await w.idle();
    const [over, , name] = TITLE_KINDS;
    const t = await w.run("editTimeline", { op: "insert", template: over.template, params: titleParams(over, { text: " Our trip ", second: "" }), at: 1, duration: 2 });
    expect(tracks().map(x => [x.id, x.kind])).toEqual([["video", "video"], ["titles", "composition"]]);
    const title = () => tracks()[1].clips[0];
    expect(title()).toMatchObject({ id: t.clip, template: "title-card", at: 1, duration: 2, params: { title: "Our trip", background: "transparent" } });
    expect(titleKindOf(title())).toBe(over);
    // the panel's fields are the same edit
    const panel = new ClipPanel({ session: w.tab(), root: null });
    const [text, second] = panel.fields({ clip: title() });
    await w.run("editTimeline", { op: "set", clip: t.clip, ...text.edit("Our summer") });
    await w.run("editTimeline", { op: "set", clip: t.clip, ...second.edit("2026") });
    expect(title().params).toEqual({ title: "Our summer", subtitle: "2026", background: "transparent" });
    await w.run("editTimeline", { op: "set", clip: t.clip, ...second.edit("") });
    expect(title().params.subtitle).toBeUndefined();
    await w.run("editTimeline", { op: "insert", template: name.template, params: titleParams(name, { text: "Beach" }), at: 3, duration: 1 });
    expect(tracks()[1].clips.length).toBe(2);
    // a picture added later goes under the titles
    await w.run("addMedia", { files: [still("q.png", "green")], place: true });
    await w.idle();
    expect(tracks().map(x => x.id)).toEqual(["video", "titles"]);
    expect(w.tab().lint.formats.wide).toMatchObject({ ok: true, duration: 8 });
  });

  test("a title without words is refused, and nothing is written", async () => {
    await w.run("createProject", { title: "My trip" });
    let error = null;
    try { await w.run("editTimeline", { op: "insert", template: "title-card", params: { background: "brand" } }); } catch (e) { error = e; }
    expect(error?.code).toBe("STUDIO_INVALID_ARGS");
    expect(tracks()).toEqual([]);
  });
});

describe.skipIf(!hasFfmpeg)("sound", () => {
  test("volume, mute and fades of the selected clip are edits a person can undo", async () => {
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [clip("a.mp4", "red", 440, 4), still("p.png", "blue"), tone("song.wav", 220, 3)], place: true });
    await w.idle();
    const panel = new ClipPanel({ session: w.tab(), root: null });
    const field = (id, key) => panel.fields(panel.find(id)).find(f => f.key === key);
    const set = (id, key, v) => w.run("editTimeline", { op: "set", clip: id, ...field(id, key).edit(v) });
    const [film, picture] = tracks()[0].clips.map(c => c.id), song = tracks()[1].clips[0].id;
    await set(film, "volume", "60");
    await set(film, "mute", true);
    expect(panel.find(film).clip.volume).toBe(0);
    expect(field(film, "mute").value).toBe(true);
    await set(film, "mute", false);
    expect(panel.find(film).clip.volume).toBe(0.6);
    expect(field(picture, "volume")).toBeUndefined(); // a picture has no sound
    let error = null;
    try { await w.run("editTimeline", { op: "set", clip: picture, volume: 0 }); } catch (e) { error = e; }
    expect(w.tab().editRefusal(error)).toBe("This clip has no sound.");
    await set(picture, "fadeOut", "1");
    expect(panel.find(picture).clip.effects).toEqual([{ plugin: "fade", params: { in: 0, out: 1 } }]);
    await set(picture, "fadeOut", "0");
    expect(panel.find(picture).clip.effects).toEqual([]);
    await set(song, "fadeOut", "2"); // music fades in its own bed, so it still ends with the video
    expect(panel.find(song).clip.effects).toMatchObject([{ plugin: "bed", params: { fadeOut: 2 } }]);
    expect(field(song, "fadeOut").value).toBe(2);
    await w.run("undoEdit");
    expect(panel.find(song).clip.effects[0].params.fadeOut).toBeUndefined();
  });

  test("the preview fades as the render does", () => {
    const filters = ["fade=t=in:st=0:d=1:alpha=1", "fade=t=out:st=3.000:d=1:alpha=1"];
    expect([0, 0.5, 2, 3.5, 4].map(t => fadeAt(filters, t))).toEqual([0, 0.5, 1, 0.5, 0]);
    expect(fadeAt(["afade=t=out:st=2.000:d=2"], 3)).toBe(0.5);
    expect(fadeAt([{ redact: {} }, "eq=contrast=1"], 1)).toBe(1);
  });
});

describe.skipIf(!hasFfmpeg)("the render queue", () => {
  test("a render can be stopped while it runs and while it waits; the earlier render stays", async () => {
    await w.close();
    let started = 0;
    // a renderer that works until it is told to stop, so the stop is what ends it
    w = await studioWindow();
    w.service.renderer.render = (_doc, _state, { signal, onProgress }) => new Promise((_ok, fail) => {
      started += 1;
      onProgress({ phase: "encode", fraction: 0.25 });
      signal.addEventListener("abort", () => fail(Object.assign(new Error("stopped"), { code: "CANCELLED" })), { once: true });
    });
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [still("p.png", "blue")], place: true });
    await w.idle();
    const one = await w.run("startRender", { draft: true });
    const two = await w.run("startRender", { draft: true });
    while (!started) await new Promise(r => setTimeout(r, 10));
    expect((await w.run("cancelJob", { job: two.job })).status).toBe("cancelled");
    expect((await w.run("cancelJob", { job: one.job })).status).toBe("cancelled");
    await w.idle();
    expect(started).toBe(1);
    expect(w.tab().activeJobs()).toEqual([]);
  });

  test("a job row offers Cancel while its job is active, on the same button from start to end", async () => {
    const bound = [];
    const el = (tag) => ({ tag, dataset: {}, style: {}, children: [], setAttribute(k, v) { this[k] = v; }, getAttribute() { return null; }, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } });
    const session = { el: (tag, cls) => Object.assign(el(tag), { className: cls }), t: s => s, scope: x => ({ tab: "t1", ...x }), bind: (b, o) => bound.push([b, o]), app: { bindCommand: (b, o) => bound.push([b, o]), releaseCommandBindings() {} } };
    const host = el("div");
    const list = new JobList({ session, host, words: job => jobWords(job, s => s) });
    list.update([{ id: "j", format: "wide", status: "running", phase: "encode", fraction: 0.2 }]);
    list.update([{ id: "j", format: "wide", status: "running", phase: "encode", fraction: 0.4 }]);
    expect(bound.length).toBe(1);
    expect(bound[0][1].commandId).toBe("studio.job.cancel");
    expect(bound[0][1].input()).toEqual({ tab: "t1", job: "j" });
    const row = host.children[0];
    expect(row.children.map(c => c.textContent).slice(0, 3)).toEqual(["wide — Encoding", "40%", "Cancel"]);
    list.update([{ id: "j", format: "wide", status: "failed", fraction: 0.4, error: { code: "ENGINE", message: "ffmpeg exited 1" } }]);
    expect(host.children[0]).toBe(row);
    expect(row.children[2].hidden).toBe(true);
    expect(row.children[4].textContent).not.toContain("ffmpeg");
  });
});

describe.skipIf(!hasFfmpeg)("Export's choices", () => {
  test("the shape and quality chosen are what is rendered, and a copy goes where the person says, never over a file", async () => {
    await w.run("createProject", { title: "Trip: part 1/2", format: "vertical" });
    await w.run("addMedia", { files: [still("p.png", "blue")], place: true });
    await w.idle();
    const asked = [];
    w.service.renderGate = async () => ({ passed: true });
    w.service.renderer.render = async (doc, _state, { formatId, exporter }) => {
      asked.push([formatId, exporter.crf, exporter.encoder]);
      const file = path.join("renders", `r${asked.length}.mp4`);
      await writeFile(path.join(doc.dir, file), "video bytes");
      const rec = { key: `r${asked.length}`, file, duration: 4, format: { id: formatId }, renderedAt: new Date(Date.now() + asked.length).toISOString() };
      await writeFile(path.join(doc.dir, "renders", `r${asked.length}.json`), JSON.stringify(rec));
      return rec;
    };
    await w.run("startRender", { format: "vertical", quality: "small" });
    await w.run("startRender", { format: "vertical", quality: "best" });
    await w.run("startRender", { format: "vertical", quality: "standard" });
    await w.idle();
    expect(asked).toEqual([["vertical", 27, "cpu"], ["vertical", 15, "cpu"], ["vertical", 18, "auto"]]);

    const folder = path.join(w.home, "Desktop");
    await mkdir(folder);
    await w.run("saveRender", { key: "r1", folder });
    await w.run("saveRender", { key: "r1", folder });
    await w.idle();
    expect((await readdir(folder)).sort()).toEqual(["Trip part 1 2 (2).mp4", "Trip part 1 2.mp4"]);
    // a folder that can't be written, and a full disk: said, and nothing half-written is left
    await chmod(folder, 0o555);
    await w.run("saveRender", { key: "r1", folder });
    await w.idle();
    if (process.getuid() !== 0) expect(w.tab().jobs.find(j => j.type === "save" && j.status === "failed")?.error.code).toBe("STUDIO_FILE_UNREADABLE");
    await chmod(folder, 0o755);
    const kept = await readdir(folder); // root may write anywhere, so it saved a third one
    let full = null;
    try { await saveCopy(w.tab().pickRender("r1").path, folder, "x.mp4", { free: async () => 3 }); } catch (e) { full = e; }
    expect(full.code).toBe("STUDIO_DISK_FULL");
    const stop = new AbortController();
    try { await saveCopy(w.tab().pickRender("r1").path, folder, "x.mp4", { signal: stop.signal, onProgress: () => stop.abort() }); } catch (e) { full = e; }
    expect(full.code).toBe("CANCELLED");
    expect(await readdir(folder)).toEqual(kept);
  });
});

describe("Render in Edit", () => {
  test("a grey Render says why, and a render started there is followed there", async () => {
    await w.run("createProject", { title: "My trip" });
    const s = w.tab();
    const lines = [{}, {}], host = { hidden: true };
    s.root.querySelectorAll = sel => (sel === "[data-render-why]" ? lines : []);
    s.root.querySelector = sel => (sel === "[data-edit-jobs]" ? host : null);
    s.renderWhy();
    expect(lines.map(l => [l.hidden, l.textContent])).toEqual(Array(2).fill([false, "Add a video, a picture or a title first. Then you can render."]));
    s.document.presentation.tracks = [{ clips: [{ id: "a" }] }];
    s.lint = { ok: false };
    s.renderWhy();
    expect(lines[0].textContent).toMatch(/Export shows what/);
    s.lint = { ok: true };
    s.renderWhy();
    expect(lines[0]).toEqual({ hidden: true, textContent: "" });

    const shown = [];
    s.editQueue = { update: rows => shown.push(rows.map(j => `${j.id} ${j.status}`)), destroy() {} };
    s.jobs = [{ id: "old", status: "done" }];
    s.renderEditJobs();
    expect(host.hidden).toBe(true); // an earlier session's render is Export's business
    s.jobs = [{ id: "r", status: "running" }, ...s.jobs];
    s.renderEditJobs();
    s.jobs[0] = { id: "r", status: "done", result: { key: "k" } };
    s.renderEditJobs();
    expect(shown).toEqual([[], ["r running"], ["r done"]]);
    expect(host.hidden).toBe(false);
  });
});

// Titles are drawn by the browser engine on a headless display; without one here, the same video is made without its title.
const hasDisplay = spawnSync("which", ["wayfire"]).status === 0;
describe.skipIf(!hasFfmpeg)("from an empty video to a file", () => {
  /** The average colour of a region at `t`: [r, g, b]. */
  const colour = (file, t, crop = "iw:ih/8:0:0") => [...spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `crop=${crop},scale=1:1:flags=area,format=rgb24`, "-f", "rawvideo", "-"]).stdout];
  /** How loud a pitch is from `from` for `length` s, in dB. */
  const pitch = (file, hz, from, length = 0.8) => Number(/mean_volume: (-?[\d.]+)/.exec(String(spawnSync("ffmpeg", ["-hide_banner", "-ss", String(from), "-t", String(length), "-i", file, "-vn", "-af", `bandpass=f=${hz}:width_type=h:w=20,bandpass=f=${hz}:width_type=h:w=20,volumedetect`, "-f", "null", "-"]).stderr))?.[1]);

  test("add, trim, split, delete, undo, title, mute, render: the file has that length, picture and sound", async () => {
    await w.run("createProject", { title: "My trip" });
    await w.run("addMedia", { files: [clip("beach.mp4", "red", 440, 4), clip("boat.mp4", "green", 880, 4), tone("song.wav", 220, 3)], place: true });
    await w.idle();
    const [beach, boat] = tracks()[0].clips.map(c => c.id);
    await w.run("editTimeline", { op: "trim", clip: beach, edge: "out", by: -1 });     // beach 0-3, boat 3-7
    const cut = await w.run("editTimeline", { op: "split", clip: boat, at: 5 });
    await w.run("editTimeline", { op: "delete", clip: cut.clip });                      // boat 3-5
    await w.run("undoEdit");
    await w.run("redoEdit");
    if (hasDisplay) await w.run("editTimeline", { op: "insert", template: "title-card", params: titleParams(TITLE_KINDS[0], { text: "OUR TRIP" }), at: 0.5, duration: 2 });
    await w.run("editTimeline", { op: "set", clip: boat, volume: 0 });

    const { job } = await w.run("startRender");
    await w.idle();
    const done = w.tab().jobs.find(j => j.id === job);
    expect([done.status, done.error]).toEqual(["done", null]); // the checks let a simple video through
    const file = w.tab().pickRender().path;
    expect(file.startsWith(path.join(w.home, "Videos/Studio"))).toBe(true);

    const probe = JSON.parse(String(spawnSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]).stdout));
    expect(Number(probe.format.duration)).toBeCloseTo(5, 1);
    expect(probe.streams.map(s => s.codec_type).sort()).toEqual(["audio", "video"]);
    const [beachAt, boatAt] = [colour(file, 1.5), colour(file, 4)];
    expect(beachAt[0]).toBeGreaterThan(200);
    expect(beachAt[1]).toBeLessThan(40);
    expect(boatAt[1]).toBeGreaterThan(90);
    expect(boatAt[0]).toBeLessThan(40);
    if (hasDisplay) {
      const middle = "iw/2:ih/8:iw/4:7*ih/16";
      expect(colour(file, 1.5, middle)[1]).toBeGreaterThan(colour(file, 0.2, middle)[1] + 20); // white words over the red
      expect(colour(file, 2.8, middle)[1]).toBeLessThan(40);                                  // gone again
    }
    expect(pitch(file, 440, 1)).toBeGreaterThan(-35);
    expect(pitch(file, 880, 3.8)).toBeLessThan(pitch(file, 440, 1) - 30);                     // the muted clip
    expect(pitch(file, 220, 3.2)).toBeGreaterThan(-60);                                       // the music plays on, into its second round
  }, 600_000);
});
