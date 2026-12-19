// Relative placement and take-mark anchors resolve to plain seconds before compiling.
import { describe, test, expect } from "bun:test";
import { resolveTimeline } from "../src/server/engine/Timeline.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { ClipSchema } from "../src/server/engine/schemas.js";

const registry = createDefaultRegistry();
const take = (id, duration, marks) => ({ id, kind: "video", media: `media/${id}.mp4`, facts: { duration, width: 1920, height: 1080, take: { markList: marks } } });
const state = tracks => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [
    take("a", 10, [{ kind: "scene", label: "open", v: 1.5 }, { kind: "beat", label: "scroll", v: 6.5 }]),
    take("b", 8, [{ kind: "beat", label: "live", v: 4 }, { kind: "note", label: "live", v: 7 }]),
    { id: "vo", kind: "audio", media: "media/vo.wav", facts: { duration: 3 } },
  ] },
  structure: { scenes: [] },
  presentation: { tracks, captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
});
const clips = (r, track) => Object.fromEntries(r.state.presentation.tracks.find(t => t.id === track).clips.map(c => [c.id, c]));

describe("timeline resolution", () => {
  test("clips follow each other, overlays and narration hang off them, marks set in/out", () => {
    const r = resolveTimeline(state([
      { id: "v", kind: "video", clips: [
        { id: "c1", asset: "asset:a", in: { mark: "open", offset: -0.5 }, out: { mark: "scroll" } },
        { id: "c2", asset: "asset:b", after: { clip: "previous" }, in: { mark: "beat:live", offset: -1 }, duration: 3 },
        { id: "c3", asset: "asset:a", after: { clip: "c2", gap: -0.5 }, in: 0, duration: 2 },
      ] },
      { id: "o", kind: "composition", clips: [{ id: "l1", template: "lower-third", params: { text: "Hi" }, with: { clip: "c2", offset: 1.2 }, duration: 2 }] },
      { id: "n", kind: "audio", role: "narration", clips: [
        { id: "n1", asset: "asset:vo", with: { clip: "c1" } },
        { id: "n2", asset: "asset:vo", with: { clip: "c2", offset: 0.2 }, after: { clip: "previous", gap: 0.25 } },
      ] },
    ]), registry);
    expect(r.problems).toEqual([]);
    const v = clips(r, "v");
    expect(v.c1).toMatchObject({ at: 0, in: 1, out: 6.5 });
    expect(v.c2).toMatchObject({ at: 5.5, in: 3 });
    expect(v.c3.at).toBe(8);
    expect(clips(r, "o").l1.at).toBe(6.7);
    const n = clips(r, "n");
    expect(n.n1.at).toBe(0);
    expect(n.n2.at).toBe(5.7); // max(c2 start + 0.2, n1 end + 0.25 = 3.25)
    expect(v.c1.inAnchor).toEqual({ mark: "open", offset: -0.5 });
  });

  test("unknown and ambiguous marks, unknown clips, cycles and a first-clip 'previous' are reported", () => {
    const r = resolveTimeline(state([
      { id: "v", kind: "video", clips: [
        { id: "c1", asset: "asset:b", in: { mark: "live" }, after: { clip: "previous" } },
        { id: "c2", asset: "asset:a", in: { mark: "nope" }, with: { clip: "c3" } },
        { id: "c3", asset: "asset:a", after: { clip: "c2" } },
        { id: "c4", asset: "asset:a", after: { clip: "ghost" } },
      ] },
      { id: "n", kind: "audio", clips: [{ id: "x", asset: "asset:vo", in: { mark: "open" } }] },
    ]), registry);
    const text = r.problems.join("\n");
    expect(text).toContain('mark "live" is ambiguous');
    expect(text).toContain('mark "nope" is not in take a');
    expect(text).toContain('"previous" but it is the first clip');
    expect(text).toContain("placement is circular");
    expect(text).toContain("unknown clip ghost");
    expect(text).toContain("has no take marks");
  });

  test("the schema accepts anchors and relative placement, and compile uses the resolved times", () => {
    expect(ClipSchema.safeParse({ id: "c", asset: "asset:a", in: { mark: "open" }, after: { clip: "previous" } }).success).toBe(true);
    expect(ClipSchema.safeParse({ id: "c", asset: "asset:a", in: { mark: "" } }).success).toBe(false);
    const parsed = c => ClipSchema.parse(c); // the compiler sees validated clips (defaults filled)
    const plan = compile(state([{ id: "v", kind: "video", muted: false, effects: [], clips: [
      parsed({ id: "c1", asset: "asset:a", in: { mark: "open" }, duration: 2 }),
      parsed({ id: "c2", asset: "asset:b", after: { clip: "previous" }, in: 0, duration: 2 }),
    ] }]), registry);
    expect(plan.layers.map(l => [l.clipId, l.at, l.in])).toEqual([["c1", 0, 1.5], ["c2", 2, 0]]);
    expect(plan.duration).toBe(4);
  });
});

test("caption text that differs from the spoken words is re-timed over the phrases, not replaced by them", () => {
  const st = state([{ id: "n", kind: "audio", role: "narration", muted: false, effects: [], clips: [
    ClipSchema.parse({ id: "n1", asset: "asset:vo", params: { text: "Try it at os.appmage.online." } }),
  ] }]);
  st.assets.assets[2].facts = { duration: 3, text: "Try it at os dot appmage dot online.", phrases: [{ s: 0.05, e: 2.9 }],
    words: ["Try", "it", "at", "os", "dot", "appmage", "dot", "online."].map((w, i) => ({ w, s: i * 0.35, e: i * 0.35 + 0.3 })) };
  st.presentation.captions = { from: "narration", template: "captions", burnIn: true };
  const plan = compile(st, registry);
  const shown = plan.cues.map(c => c.text).join(" ");
  expect(shown).toBe("Try it at os.appmage.online.");
  expect(plan.cues.at(-1).end).toBeLessThanOrEqual(2.9 + 1e-6);
});

test("caption wording stored with the voice line (facts.captionText) is used without a per-clip override", () => {
  const st = state([{ id: "n", kind: "audio", role: "narration", muted: false, effects: [], clips: [ClipSchema.parse({ id: "n1", asset: "asset:vo" })] }]);
  st.assets.assets[2].facts = { duration: 3, text: "Try it at os dot appmage dot online.", captionText: "Try it at os.appmage.online.", phrases: [{ s: 0.05, e: 2.9 }] };
  st.presentation.captions = { from: "narration", template: "captions", burnIn: true };
  expect(compile(st, registry).cues.map(c => c.text).join(" ")).toBe("Try it at os.appmage.online.");
});

test("with a mark: a clip starts when another clip's take reaches that mark (a ring under a recorded call)", () => {
  const r = resolveTimeline(state([
    { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:a", in: { mark: "open", offset: -0.5 }, out: { mark: "scroll" } }] },
    { id: "s", kind: "audio", clips: [
      { id: "ring", asset: "asset:vo", with: { clip: "c1", mark: "scroll", offset: -1 } },
      { id: "late", asset: "asset:vo", with: { clip: "c1", mark: "nope" } },
    ] },
  ]), registry);
  // c1 starts at 0 with in 1.0; scroll is at 6.5 in the take -> 5.5 into the clip, -1
  expect(clips(r, "s").ring.at).toBe(4.5);
  expect(r.problems.some(p => p.includes("late") && p.includes("nope"))).toBe(true);
  expect(ClipSchema.safeParse({ id: "x", asset: "asset:vo", with: { clip: "c1", mark: "scroll" } }).success).toBe(true);
});

test("until: a bed lasts to the end of another clip, however the timeline before it changes", () => {
  const r = resolveTimeline(state([
    { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:a", in: 0, duration: 4 }, { id: "c2", asset: "asset:b", after: { clip: "previous" }, in: 0, duration: 5 }] },
    { id: "m", kind: "audio", clips: [{ id: "bed", asset: "asset:vo", at: 0.5, until: { clip: "c2", offset: -0.5 } }, { id: "late", asset: "asset:vo", after: { clip: "bed" } }] },
  ]), registry);
  expect(clips(r, "m").bed.duration).toBe(8);
  expect(r.problems.join("\n")).toContain("whose end is set by until");
});

test("a document whose in/out are both marks validates (mark order is checked once resolved)", async () => {
  const { StudioDocument } = await import("../src/server/engine/StudioDocument.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/studio-marks-");
  try {
    const doc = await StudioDocument.create(dir, { title: "M" }, { registry });
    const raw = await doc.read();
    const withClip = (inp, out) => ({ ...raw, presentation: { ...raw.presentation, tracks: [{ id: "v", kind: "video", clips: [{ id: "c", asset: "asset:x", in: inp, out }] }] } });
    const errors = (inp, out) => doc.validateState(withClip(inp, out), registry).errors.join("\n");
    expect(errors({ mark: "a" }, { mark: "b" })).not.toContain("out <= in");
    expect(errors(3, 2)).toContain("out <= in"); // plain numbers are still checked at once
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("captions from takes: what was said while recording (say marks) captions the clip that shows it", () => {
  const st = state([{ id: "v", kind: "video", muted: false, effects: [], clips: [ClipSchema.parse({ id: "c", asset: "asset:a", in: 1, duration: 6 })] }]);
  st.assets.assets[0].facts.take.markList = [
    { kind: "say", label: "Hi", v: 1.5, data: { text: "Hi, I'm Spark.", heardAt: 1.5, heardUntil: 3 } },
    { kind: "say", label: "Files", v: 4, data: { text: "Files are built in.", heardAt: 4, heardUntil: 6 } },
    { kind: "say", label: "cut", v: 9, data: { text: "Not in this clip.", heardAt: 9, heardUntil: 11 } },
  ];
  st.presentation.captions = { from: "takes", template: "captions", burnIn: true };
  const cues = compile(st, registry).cues;
  expect(cues.map(c => c.text).join(" | ")).toBe("Hi, I'm Spark. | Files are built in.");
  expect(cues[0].start).toBe(0.5);
  expect(cues[1].start).toBe(3);
  expect(cues[0].end).toBeLessThanOrEqual(3);
  st.assets.assets[0].facts.take.markList[0].data = { text: "Hi, Im Spark.", caption: "Hi, I am Spark!", heardAt: 2.1, heardUntil: 3.6 };
  const measured = compile(st, registry).cues[0];
  expect([measured.text, measured.start, measured.end]).toEqual(["Hi, I am Spark!", 1.1, 2.6]);
});
