// Generated sound effects arrive as long clips; trimming keeps just the sound.
import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { trimSilence, trimFilter } from "../src/server/render/AudioTrim.js";
import { probeMedia, runProcess } from "../src/server/render/MediaProbe.js";
import { spawnSync } from "node:child_process";
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("trims leading and trailing silence, and caps length with a fade", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-trim-"));
  try {
    const src = path.join(dir, "in.wav");
    // 0.6 s silence, 0.4 s tone, 3 s silence.
    const { code } = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.6",
      "-f", "lavfi", "-i", "sine=f=880:r=48000:d=0.4", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
      "-filter_complex", "[1]aformat=channel_layouts=stereo[t];[0][t][2]concat=n=3:v=0:a=1", src]);
    expect(code).toBe(0);
    const out = await trimSilence(src, path.join(dir, "out.wav"));
    const d = (await probeMedia(out)).facts.duration;
    expect(d).toBeGreaterThan(0.3);
    expect(d).toBeLessThan(0.55);
    const capped = await trimSilence(src, path.join(dir, "cap.wav"), { maxSeconds: 0.2 });
    expect((await probeMedia(capped)).facts.duration).toBeLessThan(0.25);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("filter only adds the length cap when asked", () => {
  expect(trimFilter()).not.toContain("atrim");
  expect(trimFilter({ maxSeconds: 1 })).toContain("atrim=0:1,afade=t=out:st=0.94:d=0.06");
});

import { generationWarnings } from "../src/server/services/StudioService.js";
test("generated music far from the asked length is reported; sfx and close matches are not", () => {
  expect(generationWarnings({ kind: "music", durationSeconds: 30 }, { facts: { duration: 66.8 } })[0]).toMatch(/asked for about 30 s, got 66.8 s/);
  expect(generationWarnings({ kind: "music", durationSeconds: 30 }, { facts: { duration: 33 } })).toEqual([]);
  expect(generationWarnings({ kind: "music" }, { facts: { duration: 120 } })).toEqual([]);
  expect(generationWarnings({ kind: "sfx", durationSeconds: 1 }, { facts: { duration: 4 } })).toEqual([]);
});

import { shouldTrimSfx } from "../src/server/services/StudioService.js";
test("sound effects are trimmed only when the provider ignored the asked length", () => {
  expect(shouldTrimSfx("sfx", 1.2, 30)).toBe(true);   // Lyria clip
  expect(shouldTrimSfx("sfx", 1.2, 1.23)).toBe(false); // ElevenLabs honored it
  expect(shouldTrimSfx("sfx", undefined, 30)).toBe(true);
  expect(shouldTrimSfx("sfx", undefined, 2)).toBe(false);
  expect(shouldTrimSfx("music", 30, 66)).toBe(false);
});

import { tightenPlan, tightenSpeech, estimateWords, speechSegments } from "../src/server/render/AudioTrim.js";

test("tightening keeps speech, caps long pauses, leaves short ones and reports phrase times", () => {
  const plan = tightenPlan([{ s: 0.4, e: 1.4 }, { s: 2.6, e: 3.6 }, { s: 3.8, e: 4.3 }], { duration: 5, lead: 0.05, tail: 0.15, maxPause: 0.32 });
  expect(plan.keep).toEqual([{ s: 0.35, e: 1.56 }, { s: 2.44, e: 3.7 }, { s: 3.7, e: 4.45 }]);
  expect(plan.phrases).toEqual([{ s: 0.05, e: 1.05 }, { s: 1.37, e: 2.37 }, { s: 2.57, e: 3.07 }]);
  expect(plan.length).toBe(3.22);
  expect(tightenPlan([], { duration: 2 }).keep).toEqual([]);
});

test("estimated words stay inside the phrases and never straddle a pause", () => {
  const phrases = [{ s: 0.05, e: 1.05 }, { s: 1.37, e: 2.37 }];
  const words = estimateWords("This is AppMageOS: built around AI.", phrases);
  expect(words.map(w => w.w)).toEqual(["This", "is", "AppMageOS:", "built", "around", "AI."]);
  for (const w of words) {
    expect(phrases.some(p => w.s >= p.s - 1e-9 && w.e <= p.e + 1e-9)).toBe(true);
    expect(w.e).toBeGreaterThanOrEqual(w.s);
  }
  for (let i = 1; i < words.length; i++) expect(words[i].s).toBeGreaterThanOrEqual(words[i - 1].s);
  expect(estimateWords("", phrases)).toEqual([]);
});

test.skipIf(!hasFfmpeg)("a real clip loses its long pause and keeps every phrase", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tighten-"));
  try {
    const src = path.join(dir, "vo.wav"), out = path.join(dir, "tight.wav");
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='if(between(t,0.4,1.4)+between(t,2.6,3.6)+between(t,3.8,4.3),0.5*sin(2*PI*300*t),0)':s=48000:d=5", src]);
    const r = await tightenSpeech(src, out);
    expect(r.before).toBeCloseTo(5, 1);
    expect(r.after).toBeGreaterThan(3.0);
    expect(r.after).toBeLessThan(3.45);
    const again = await speechSegments(out);
    expect(again.segments.length).toBe(3);
    expect(again.duration).toBeCloseTo(r.after, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spoken lines are aligned to when they were heard in the take, not when they were requested", async () => {
  const { alignSays } = await import("../src/server/render/AudioTrim.js");
  const marks = [
    { kind: "scene", label: "open", v: 0.5 },
    { kind: "say", label: "Hi", v: 1.0, data: { text: "Hi, I'm Spark." } },
    { kind: "say", label: "Files", v: 6.0, data: { text: "Files are built in." } },
    { kind: "say", label: "lost", v: 12.0, data: { text: "Never played." } },
  ];
  const segments = [{ s: 0.6, e: 0.8 }, { s: 2.4, e: 3.1 }, { s: 3.3, e: 4.0 }, { s: 7.9, e: 9.6 }];
  const out = alignSays(marks, segments);
  expect(out[0]).toEqual(marks[0]);
  expect(out[1].data).toEqual({ text: "Hi, I'm Spark.", heardAt: 2.4, heardUntil: 4.0 }); // synthesis delay, then two phrases
  expect(out[2].data).toMatchObject({ heardAt: 7.9, heardUntil: 9.6 });
  expect(out[3].data.heardAt).toBeUndefined(); // nothing heard: left as requested
});
