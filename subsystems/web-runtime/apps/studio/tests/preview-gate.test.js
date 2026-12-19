// Never a blank frame: the preload gate (what Play waits for) and the commit gate (a visible
// layer that cannot show its picture holds the last frame instead). The browser proof, which plays a cut-heavy plan
// from a cold cache and samples the presented frame every 100 ms, is in the spec (§6.10); these pin the rules.
import { describe, test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { preloadPlan, preloadNeeded, layerBlocker } from "../src/client/preview/PreviewEngine.js";

const manifest = {
  plan: {
    layers: [
      { clipId: "v1", type: "media", media: "media/a.mp4", at: 0, duration: 5, hasAudio: true, volume: 1 },
      { clipId: "o1", type: "overlay", at: 2, duration: 3 },
      { clipId: "v2", type: "media", media: "media/b.mp4", at: 40, duration: 5 },
      { clipId: "v3", type: "media", media: "media/a.mp4", at: 50, duration: 5 },
    ],
    audio: [{ clipId: "n1", media: "media/vo.wav", at: 1, duration: 3 }, { clipId: "m1", media: "media/bed.mp3", at: 0, duration: 60 }],
  },
  media: { "media/a.mp4": "proxies/a.mp4", "media/b.mp4": "proxies/b.mp4" },
  overlays: { o1: { url: "compositions/ov-1.html" } },
  pageFiles: { o1: ["media/logo.svg"] },
  audio: { mix: "audio/mix.m4a", sources: { "media/a.mp4": "audio/a.m4a", "media/vo.wav": "media/vo.wav", "media/bed.mp3": "media/bed.mp3" } },
  sizes: { "proxies/a.mp4": 10e6, "proxies/b.mp4": 20e6, "compositions/ov-1.html": 3000 },
};

describe("the preload gate", () => {
  test("every file the plan plays, once, at its first use, in timeline order: proxies, pages and their files, the live mix's sources", () => {
    const files = preloadPlan(manifest);
    expect(files.map(f => [f.url, f.at])).toEqual([
      ["audio/a.m4a", 0], ["media/bed.mp3", 0], ["proxies/a.mp4", 0], ["media/vo.wav", 1], ["compositions/ov-1.html", 2], ["media/logo.svg", 2], ["proxies/b.mp4", 40],
    ]);
    expect(files.find(f => f.url === "proxies/b.mp4").bytes).toBe(20e6);
    expect(files.find(f => f.url === "media/vo.wav").bytes).toBe(null);
    // exact sound: the render's mix instead of the sources
    expect(preloadPlan(manifest, { audioMode: "exact" }).map(f => f.url)).toEqual(["audio/mix.m4a", "proxies/a.mp4", "compositions/ov-1.html", "media/logo.svg", "proxies/b.mp4"]);
  });

  test("small: Play waits for everything; large: for the first 12 s (the opening), the rest streams in behind", () => {
    const files = preloadPlan(manifest);
    const small = preloadNeeded(files, { allBytes: 100e6 }); // unknown sizes count as the average known size: ~70 MB
    expect(small.all).toBe(true);
    expect(small.files.length).toBe(files.length);
    const large = preloadNeeded(files, { allBytes: 25e6 });
    expect(large.all).toBe(false);
    expect(large.files.map(f => f.url)).not.toContain("proxies/b.mp4");
    expect(large.files.map(f => f.url)).toContain("compositions/ov-1.html");
    // from a later start, the opening is counted from there
    expect(preloadNeeded(files, { from: 35, allBytes: 1 }).files.map(f => f.url)).toEqual(["media/bed.mp3", "proxies/b.mp4"]); // the bed still plays; a.mp4 only at 50
    expect(preloadNeeded(files, { from: 35, allBytes: 1, opening: 20 }).files.map(f => f.url)).toEqual(["media/bed.mp3", "proxies/a.mp4", "proxies/b.mp4"]);
  });
});

describe("the commit gate: what may be shown", () => {
  const video = over => ({ src: "x", currentSrc: "x", readyState: 4, seeking: false, currentTime: 3, ...over });
  const media = (v, extra = {}) => layerBlocker({ kind: "media", mediaKind: "video", rec: { seeking: false }, v, target: 3, playing: true, fps: 30, ...extra });

  test("a video plays into view only with data ahead (readyState 3), not seeking, at its frame", () => {
    expect(media(video())).toBe(null);
    expect(media(video({ readyState: 2 }))).toBe("data");
    expect(media(video({ readyState: 2 }), { cached: true })).toBe(null); // fully in the cache: its current frame is enough
    expect(media(video({ readyState: 1 }), { cached: true })).toBe("data");
    expect(media(video({ seeking: true }))).toBe("seeking");
    expect(media(video({ currentTime: 2.6 }))).toBe("frame");               // behind the clock: not its frame
    expect(media(video({ currentTime: 3.2 }))).toBe(null);                  // playing: within the drift limit
    expect(media(video({ currentTime: 3.4 }))).toBe(null);                  // a little ahead: it waits on its frame (no seek back)
    expect(media(video({ currentTime: 4.1 }))).toBe("frame");               // far ahead: not its frame
    expect(media(video(), { missing: true })).toBe("file");                 // its file is not in the store: the clean wait
  });

  test("paused (a seek), the exact frame is needed; a layer never mounted or a page that never drew blocks; given up, it does not", () => {
    expect(media(video({ currentTime: 3.03, readyState: 2 }), { playing: false })).toBe("frame");
    expect(media(video({ currentTime: 3.01, readyState: 2 }), { playing: false })).toBe(null);
    expect(layerBlocker({ kind: "media", rec: null })).toBe("not mounted");
    expect(layerBlocker({ kind: "overlay", rec: { shown: null, error: null } })).toBe("page");
    expect(layerBlocker({ kind: "overlay", rec: { shown: 0, error: null } })).toBe(null);
    expect(layerBlocker({ kind: "overlay", rec: { shown: null, error: "boom" } })).toBe(null); // a broken page never freezes play
    expect(layerBlocker({ kind: "media", mediaKind: "image", rec: { ready: false, el: { complete: false } } })).toBe("image");
    expect(media(video({ readyState: 0 }), { rec: { giveUp: true } })).toBe(null);
    expect(media({ src: "", currentSrc: "", readyState: 0 })).toBe(null); // no file at all: logged at mount, nothing to wait for
  });

  test("the engine renders through the gate: blocked frames keep the last frame, stalls hold the clock, Play waits for the preload", async () => {
    const src = await readFile(new URL("../src/client/preview/PreviewEngine.js", import.meta.url), "utf8");
    expect(src).toMatch(/const blocked = this\.blockers\(s0, playing\);\s*if \(blocked\.length\) \{\s*this\.prepare\(s0\);/);
    expect(src).toMatch(/if \(!this\.render\(t, this\.clock\.playing\)\) \{/);
    expect(src).toMatch(/this\.clock\.set\(this\.seekTarget \?\? \(this\.stallAt \?\?= this\.onScreenAt\(t\)\)\);/);
    expect(src).toMatch(/await this\.gate;/);
    expect(src).toMatch(/else \{ this\.retire\(id\); dropped\+\+; \}/); // a swap keeps what is on screen until the new frame is ready
  });
});

// Found in the Studio window (2026-12-10): a seek whose frame was not ready kept the last frame (never blank), emitted
// at once with that old time, and said nothing when the new frame showed, so the toolbar read one seek behind.
test("a seek whose frame is held tells the listeners again once the new frame shows", async () => {
  const { PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
  const e = Object.create(PreviewEngine.prototype);
  let now = 0;
  Object.assign(e, {
    plan: { fps: 30 }, range: { from: 0, to: 60 }, clips: new Map(), stats: {}, listeners: new Set(), t: 0,
    clock: { playing: false, set(v) { now = v; }, time: () => now },
    render() { return false; },                         // blocked: the last frame stays, t is unchanged
    async settled() { e.t = now; return true; },        // the frame shows a moment later
    state() { return { loaded: true, t: e.t }; },
  });
  const seen = [];
  e.onChange(s => seen.push(s.t));
  await e.seek(30);
  expect(seen.at(-1)).toBe(30);
});
