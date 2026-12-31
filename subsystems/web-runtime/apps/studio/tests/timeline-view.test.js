// The read-only timeline v0 (UI spec §8 Phase 3): lanes from the tracks, every clip at its compiled time, anchors and
// take marks, the sprites and peaks behind the filmstrips and waveforms, zoom/fit/follow/select/keyboard moves, and
// the parity rule (each gesture is a Studio command).
import { describe, test, expect } from "bun:test";
import { readFile, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { ClipSchema, PresentationSchema } from "../src/server/engine/schemas.js";
import { timelineInfo, timelineMedia, spriteLayout, peaksFromPcm, makeSprite, makePeaks, SPRITE, PEAKS_RATE } from "../src/server/services/PreviewTimeline.js";
import { buildTimeline, laneOf, packRows, rulerStep, formatTime, TimelineModel } from "../src/client/timeline/TimelineModel.js";

const registry = createDefaultRegistry();
const take = (id, duration, marks) => ({ id, kind: "video", media: `media/${id}.mp4`, sha256: `sha-${id}`, facts: { duration, width: 1920, height: 1080, hasAudio: true, take: { markList: marks } } });
const clip = c => ClipSchema.parse(c);

function documentState() {
  return {
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [
      take("a", 12, [{ kind: "say", label: "hello", v: 2 }, { kind: "spark", label: "answer", v: 5.5 }, { kind: "done", label: "end", v: 11 }]),
      take("b", 8, [{ kind: "say", label: "next", v: 3 }]),
      { id: "vo", kind: "audio", media: "media/vo.wav", sha256: "sha-vo", facts: { duration: 3 } },
      { id: "bed", kind: "audio", media: "media/bed.mp3", sha256: "sha-bed", facts: { duration: 60 } },
      { id: "ding", kind: "audio", media: "media/ding.wav", sha256: "sha-ding", facts: { duration: 0.4 } },
    ] },
    structure: { scenes: [] },
    presentation: PresentationSchema.parse({
      tracks: [
        { id: "v", kind: "video", role: "visual", clips: [
          { id: "c1", asset: "asset:a", in: { mark: "hello", offset: -1 }, out: { mark: "end" } },
          { id: "c2", asset: "asset:b", after: { clip: "previous" }, in: 0, duration: 6 },
        ] },
        { id: "o", kind: "composition", role: "overlay", clips: [
          { id: "lt", template: "lower-third", params: { text: "Hello" }, with: { clip: "c1", offset: 1 }, duration: 3 },
          { id: "lt2", template: "lower-third", params: { text: "Overlap" }, at: 2.5, duration: 2 },
        ] },
        { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", with: { clip: "c2" } }] },
        { id: "m", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:bed", at: 0, until: { clip: "c2" } }] },
        { id: "s", kind: "audio", role: "sfx", clips: [{ id: "x1", asset: "asset:ding", at: 4 }] },
      ],
      scenes: [{ id: "intro", at: 0, title: "Intro" }, { id: "main", start: { clip: "c2" }, title: "Main" }],
      markers: [{ id: "k1", at: 7.5, label: "check this", color: "warning" }],
    }),
  };
}

function manifestOf(state) {
  const plan = compile(state, registry);
  return { plan, timeline: { ...timelineInfo(state, plan), sprites: {}, peaks: {} } };
}

describe("lanes and placement", () => {
  test("every compiled clip is on the timeline once, at its compiled time and length, in the lane its track makes", () => {
    const m = manifestOf(documentState());
    const tl = buildTimeline(m);
    const compiled = [...m.plan.layers, ...m.plan.audio];
    expect(tl.clips.size).toBe(compiled.length);
    for (const it of compiled) {
      const c = tl.clips.get(it.clipId);
      expect(c.at).toBe(it.at);
      expect(c.duration).toBe(it.duration);
    }
    expect(tl.lanes.map(l => l.id)).toEqual(["video", "overlays", "narration", "music", "sfx"]);
    const lane = id => tl.clips.get(id).lane;
    expect([lane("c1"), lane("lt"), lane("n1"), lane("m1"), lane("x1")]).toEqual(["video", "overlays", "narration", "music", "sfx"]);
    // the resolved anchors (c1 from mark hello-1 = 1 s to mark end = 11 s; c2 after it; the bed until c2's end)
    expect(tl.clips.get("c1")).toMatchObject({ at: 0, duration: 10, in: 1 });
    expect(tl.clips.get("c2").at).toBe(10);
    expect(tl.clips.get("m1").end).toBe(16);
    // overlapping overlays stack in two rows (display only)
    expect(tl.lanes.find(l => l.id === "overlays").rows.length).toBe(2);
    expect(tl.scenes).toEqual([{ id: "intro", title: "Intro", start: 0, end: 10 }, { id: "main", title: "Main", start: 10, end: 16 }]);
    expect(tl.markers).toEqual([{ id: "k1", at: 7.5, label: "check this", color: "warning" }]);
  });

  test("anchored clips carry their anchor; take marks are in timeline seconds and only those inside the clip", () => {
    const tl = buildTimeline(manifestOf(documentState()));
    expect(tl.clips.get("c1").anchor).toEqual({ in: "hello", out: "end" });
    expect(tl.clips.get("c2").anchor).toEqual({ after: "previous" });
    expect(tl.clips.get("lt").anchor).toEqual({ with: "c1" });
    expect(tl.clips.get("m1").anchor).toEqual({ until: "c2" });
    expect(tl.clips.get("x1").anchor).toBeUndefined();
    // c1 shows take a from 1 s: say@2 -> 1, spark@5.5 -> 4.5, done@11 -> 10 (its last frame)
    expect(tl.clips.get("c1").marks.map(k => [k.kind, k.t])).toEqual([["say", 1], ["spark", 4.5], ["done", 10]]);
    expect(tl.clips.get("c2").marks.map(k => k.t)).toEqual([13]);
    expect(tl.clips.get("lt").label).toBe("lower-third: Hello");
  });

  test("captions are their own lane from the compiled cues; Spark overlays get theirs", () => {
    expect(laneOf({ trackId: "captions", type: "overlay", template: "captions" })).toBe("captions");
    expect(laneOf({ type: "overlay", template: "spark" })).toBe("spark");
    expect(laneOf({ type: "overlay", template: "callout" })).toBe("overlays");
    expect(laneOf({ role: "dialogue" })).toBe("narration");
    expect(laneOf({ role: "ambient" })).toBe("sfx");
    expect(laneOf({ role: "sfx", music: true })).toBe("music");
    const rows = packRows([{ id: "a", at: 0, end: 2 }, { id: "b", at: 2, end: 3 }, { id: "c", at: 1, end: 4 }]);
    expect(rows.map(r => r.map(c => c.id))).toEqual([["a", "b"], ["c"]]);
  });
});

describe("zoom, fit, follow, select and keyboard moves", () => {
  const model = (width = 1000) => new TimelineModel({ timeline: buildTimeline(manifestOf(documentState())), width });

  test("fit shows the whole video; zoom goes from that to single frames and keeps the anchor time in place", () => {
    const m = model();
    expect(m.pps).toBeCloseTo(1000 / 16, 6);
    expect(m.visibleRange()).toEqual({ from: 0, to: 16 });
    expect(m.zoomTo(0.001)).toBeCloseTo(1000 / 16, 6);  // never smaller than the whole video
    expect(m.zoomTo(1e9)).toBe(30 * 24);                // single frames
    m.fitAll();
    const xBefore = m.x(6);
    m.zoomBy(4, 6);
    expect(m.x(6)).toBeCloseTo(xBefore, 6);
    expect(m.timeAt(m.x(6.01))).toBeCloseTo(6, 6);      // on the frame grid
  });

  test("fit selection and fit scene; resizing at whole-video zoom stays whole", () => {
    const m = model();
    m.select({ clips: ["n1"] });
    m.fit("selection");
    const r = m.visibleRange();
    expect(r.from).toBeLessThanOrEqual(10);
    expect(r.to).toBeGreaterThanOrEqual(13);
    expect(r.to - r.from).toBeLessThan(4);
    m.fit("scene", 11);
    expect(m.visibleRange().from).toBeGreaterThanOrEqual(9.7);
    m.fitAll();
    m.setWidth(500);
    expect(m.visibleRange()).toEqual({ from: 0, to: 16 });
  });

  test("following pages the view when the playhead leaves it", () => {
    const m = model();
    m.zoomTo(200, 0);
    expect(m.followPlayhead(1)).toBe(false);
    expect(m.followPlayhead(9)).toBe(true);
    expect(m.start).toBeCloseTo(9 - m.visibleSeconds * 0.1, 6);
    m.follow = false;
    expect(m.followPlayhead(15)).toBe(false);
  });

  test("select by clips, track, lane, scene or none; unknown ids are errors, not silent", () => {
    const m = model();
    expect(m.select({ clips: ["c1", "lt"] })).toEqual(["c1", "lt"]);
    expect(m.select({ track: "o" }).sort()).toEqual(["lt", "lt2"]);
    expect(m.select({ track: "music" })).toEqual(["m1"]);
    expect(m.select({ scene: "main" }).sort()).toEqual(["c2", "m1", "n1"]);
    expect(m.select({ none: true })).toEqual([]);
    expect(() => m.select({ clips: ["ghost"] })).toThrow(/No clip ghost/);
    expect(() => m.select({ scene: "nope" })).toThrow(/No scene/);
    expect(() => m.select({})).toThrow();
  });

  test("arrow moves: along a lane, and up/down to the nearest clip of the next lane", () => {
    const m = model();
    expect(m.neighbor(null, "right", 11)).toBe("c2");
    expect(m.neighbor("c1", "right")).toBe("c2");
    expect(m.neighbor("c2", "right")).toBe("c2");     // the end stays put
    expect(m.neighbor("c2", "left")).toBe("c1");
    expect(m.neighbor("c2", "down")).toBe("lt2");     // overlays: the clip nearest in time
    expect(m.neighbor("c1", "up")).toBe("c1");
    expect(m.neighbor("n1", "down")).toBe("m1");
  });

  test("ruler steps and labels", () => {
    expect(rulerStep(1)).toBe(120);
    expect(rulerStep(70)).toBe(1);
    expect(rulerStep(720, 30)).toBeCloseTo(5 / 30, 6);   // 120 px labels at the deepest zoom
    expect(formatTime(75, 1)).toBe("1:15");
    expect(formatTime(75.5, 0.5)).toBe("1:15.5");
  });
});

describe("filmstrip sprites and waveform peaks", () => {
  test("a sprite has one frame per second, at most 240 frames, in rows of 10", () => {
    expect(spriteLayout(12)).toEqual({ interval: 1, count: 12, cols: 10, rows: 2, w: SPRITE.w, h: SPRITE.h });
    const long = spriteLayout(1200);
    expect(long.interval).toBe(5);
    expect(long.count).toBe(240);
    expect(spriteLayout(0.4).count).toBe(1);
  });

  test("peaks: the loudest sample per 1/50 s, on a 0..255 square-root scale", () => {
    const rate = 4000, per = rate / PEAKS_RATE;
    const buf = Buffer.alloc(per * 3 * 2);
    buf.writeInt16LE(32767, 0);                    // bin 0: full scale
    buf.writeInt16LE(-8192, (per + 5) * 2);        // bin 1: a quarter (negative counts too)
    const p = peaksFromPcm(buf);
    expect(p.rate).toBe(PEAKS_RATE);
    expect(p.peaks).toEqual([255, 128, 0]);
    expect(p.duration).toBe(0.06);
  });

  test("the live manifest names a sprite per take and peaks per sound source, served under timeline/ and made on demand", () => {
    const state = documentState();
    const plan = compile(state, registry);
    const assetsByMedia = new Map(state.assets.assets.map(a => [a.media, a]));
    const mediaShas = new Map(state.assets.assets.map(a => [a.media, a.sha256]));
    const r = timelineMedia({ plan, assetsByMedia, mediaShas, cacheDir: "/c", resolveMedia: rel => `/doc/${rel}`, ffmpeg: "ffmpeg" });
    expect(Object.keys(r.sprites).sort()).toEqual(["media/a.mp4", "media/b.mp4"]);
    expect(r.sprites["media/a.mp4"]).toMatchObject({ url: "timeline/sprite-shaa-1.jpg", interval: 1, count: 12 });
    expect(Object.keys(r.peaks).sort()).toEqual(["media/a.mp4", "media/b.mp4", "media/bed.mp3", "media/ding.wav", "media/vo.wav"]);
    for (const [url, entry] of r.serve) {
      expect(url.startsWith("timeline/")).toBe(true);
      expect(entry.file.startsWith("/c/timeline/")).toBe(true);
      expect(typeof entry.make).toBe("function");
    }
    const tl = buildTimeline({ plan, timeline: { ...timelineInfo(state, plan), sprites: r.sprites, peaks: r.peaks } });
    expect(tl.clips.get("c1").sprite.url).toBe("timeline/sprite-shaa-1.jpg");
    expect(tl.clips.get("c1").peaks.url).toBe("timeline/peaks-shaa.json");
    expect(tl.clips.get("lt").sprite).toBeUndefined();
  });

  const haveFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
  test.if(haveFfmpeg)("ffmpeg makes the sprite grid and the peaks file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-tl-"));
    const src = path.join(dir, "take.mp4");
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15:duration=3", "-f", "lavfi", "-i", "sine=frequency=300:duration=3",
      "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", src]);
    expect(r.status).toBe(0);
    const layout = spriteLayout(3);
    await makeSprite("ffmpeg", src, path.join(dir, "sprite.jpg"), layout);
    expect((await stat(path.join(dir, "sprite.jpg"))).size).toBeGreaterThan(1000);
    await makePeaks("ffmpeg", src, path.join(dir, "peaks.json"));
    const peaks = JSON.parse(await readFile(path.join(dir, "peaks.json"), "utf8"));
    expect(peaks.peaks.length).toBeGreaterThanOrEqual(149);
    expect(Math.max(...peaks.peaks)).toBeGreaterThan(50);
  }, 30_000);
});

describe("parity: every timeline gesture is a Studio command", () => {
  test("the view's actions are edit, seek, select and zoom, and Studio runs each as its command", async () => {
    const view = await readFile(new URL("../src/client/timeline/TimelineView.js", import.meta.url), "utf8");
    const studio = (await readFile(new URL("../src/client/components/OsStudioApp.js", import.meta.url), "utf8")) + (await readFile(new URL("../src/client/tabs/ProjectTab.js", import.meta.url), "utf8"));
    const acts = new Set([...view.matchAll(/run\("([a-z]+)"/g)].map(m => m[1]));
    expect([...acts].sort()).toEqual(["edit", "seek", "select", "zoom"]); // edit: the toolbar's buttons (gestures.js buttonEdits); and run(edit.id) / run(g.id) from gestures.js below
    expect(studio).toMatch(/seek: \(\{ t \}\) => run\(app\.seekPreview, \{ t \}\)/);
    expect(studio).toMatch(/select: input => run\(app\.selectTimeline, input\)/);
    expect(studio).toMatch(/zoom: input => run\(app\.zoomTimeline, input\)/);
    for (const id of ["studio.timeline.state", "studio.timeline.select", "studio.timeline.zoom", "studio.timeline.check"]) expect(studio).toContain(`id: "${id}"`);
    // editing (Phase 3): every edit gesture goes through gestures.js, and Studio runs edit/undo/redo as commands
    expect(view).not.toMatch(/Read-only/);
    expect(view).toMatch(/this\.run\(edit\.id, edit\.input\)/);
    expect(view).toMatch(/this\.run\(g\.id, g\.input\)/);
    expect(studio).toMatch(/edit: input => said\(run\(app\.editTimeline, input\), input\)/);
    expect(studio).toMatch(/undo: \(\) => said\(run\(app\.undoEdit, \{\}\)\)/);
    expect(studio).toMatch(/redo: \(\) => said\(run\(app\.redoEdit, \{\}\)\)/);
    for (const id of ["studio.timeline.edit", "studio.edit.undo", "studio.edit.redo"]) expect(studio).toContain(`id: "${id}"`);
  });
});
