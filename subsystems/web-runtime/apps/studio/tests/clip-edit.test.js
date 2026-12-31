// clipEdit, the one timeline editing primitive, and projectRevert, selective undo (UI spec §5, Phase 3).
import { describe, test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clipEditOps } from "../src/server/engine/ClipEdit.js";
import { resolveTimeline } from "../src/server/engine/Timeline.js";
import { applyPatch } from "../src/server/engine/jsonPatch.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const registry = createDefaultRegistry();

/** A take (10 s video), a still, and an overlay placed after the first clip; a bed that lasts until the last clip. */
function state() {
  return {
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [
      { id: "take", kind: "video", media: "media/t.mp4", facts: { duration: 10 }, license: { id: "own" } },
      { id: "still", kind: "image", media: "media/s.png", facts: {}, license: { id: "own" } },
      { id: "bed", kind: "audio", media: "media/b.mp3", facts: { duration: 60 }, license: { id: "own" } },
    ] },
    structure: { scenes: [] },
    presentation: { tracks: [
      { id: "v", kind: "video", muted: false, effects: [], clips: [
        { id: "a", asset: "asset:take", at: 0, in: 1, out: 5, params: {}, effects: [] },
        { id: "b", asset: "asset:still", after: { clip: "previous", gap: 0 }, duration: 3, params: {}, effects: [] },
        { id: "c", asset: "asset:take", after: { clip: "previous", gap: 0.5 }, in: 6, out: 8, params: {}, effects: [] },
      ] },
      { id: "o", kind: "video", muted: false, effects: [], clips: [
        { id: "t", asset: "asset:still", with: { clip: "b", offset: 1 }, duration: 1, params: {}, effects: [] },
      ] },
      { id: "m", kind: "audio", role: "music", muted: false, effects: [], clips: [
        { id: "bed", asset: "asset:bed", at: 0, until: { clip: "c", offset: 0 }, params: {}, effects: [] },
      ] },
    ], captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
  };
}

/** Apply an edit and resolve: {start, duration} by clip id. */
function after(edit, s = state()) {
  const { ops, clip } = clipEditOps(s, registry, edit);
  const next = applyPatch(s, ops);
  const { state: r, problems } = resolveTimeline(next, registry);
  const times = {};
  for (const tr of r.presentation.tracks) for (const c of tr.clips) times[c.id] = { at: c.at, end: Math.round((c.at + (c.duration ?? (c.out - (c.in ?? 0)))) * 1000) / 1000 };
  return { ops, clip, next, times, problems };
}
const clipOf = (s, id) => s.presentation.tracks.flatMap(t => t.clips).find(c => c.id === id);

describe("clipEdit", () => {
  test("baseline: a 0–4, b 4–7, c 7.5–9.5, t with b +1, bed until c", () => {
    const { times, problems } = after({ op: "move", clip: "a", by: 0 });
    expect(problems).toEqual([]);
    expect(times).toMatchObject({ a: { at: 0, end: 4 }, b: { at: 4, end: 7 }, c: { at: 7.5, end: 9.5 }, t: { at: 5 }, bed: { at: 0, end: 9.5 } });
  });

  test("move keeps anchors: an anchored clip changes its gap, and what follows it moves with it", () => {
    const { next, times } = after({ op: "move", clip: "b", by: 1 });
    expect(clipOf(next, "b").after).toEqual({ clip: "previous", gap: 1 });
    expect(clipOf(next, "b").at).toBeUndefined();
    expect(times).toMatchObject({ b: { at: 5 }, c: { at: 8.5 }, t: { at: 6 }, bed: { end: 10.5 } });
    expect(after({ op: "move", clip: "t", to: 4.5 }).next.presentation.tracks[1].clips[0].with).toEqual({ clip: "b", offset: 0.5 });
    expect(after({ op: "move", clip: "a", to: 2 }).next.presentation.tracks[0].clips[0].at).toBe(2);
  });

  test("snap rounds to frames and to a nearby clip edge", () => {
    expect(clipOf(after({ op: "move", clip: "t", to: 6.98, snap: true }).next, "t").with.offset).toBe(3); // snapped to b's end (7), b starts at 4
    expect(after({ op: "move", clip: "a", to: 20.012, snap: true }).times.a.at).toBe(20);
  });

  test("trim: the out edge changes the length; the in edge moves the start and the source in-point together", () => {
    const out = after({ op: "trim", clip: "a", edge: "out", by: -1 });
    expect(clipOf(out.next, "a")).toMatchObject({ in: 1, out: 4 });
    expect(out.times).toMatchObject({ a: { end: 3 }, b: { at: 3 } });
    const inn = after({ op: "trim", clip: "c", edge: "in", by: 0.5 });
    expect(clipOf(inn.next, "c")).toMatchObject({ in: 6.5, out: 8, after: { clip: "previous", gap: 1 } });
    expect(inn.times.c).toEqual({ at: 8, end: 9.5 });
    expect(after({ op: "trim", clip: "bed", edge: "out", by: 2 }).next.presentation.tracks[2].clips[0].until).toEqual({ clip: "c", offset: 2 });
    expect(() => clipEditOps(state(), registry, { op: "trim", clip: "a", edge: "out", by: 6 })).toThrow(/past the end of its source/);
    expect(() => clipEditOps(state(), registry, { op: "trim", clip: "a", edge: "in", by: -2 })).toThrow(/beginning of its source/);
  });

  test("split: two clips meeting at the cut; the second continues the source; what followed now follows the second", () => {
    const { next, times, clip } = after({ op: "split", clip: "a", at: 1.5 });
    expect(clip).toBe("a-b");
    expect(clipOf(next, "a")).toMatchObject({ in: 1, duration: 1.5 });
    expect(clipOf(next, "a-b")).toMatchObject({ in: 2.5, out: 5, after: { clip: "a", gap: 0 } });
    expect(times).toMatchObject({ a: { at: 0, end: 1.5 }, "a-b": { at: 1.5, end: 4 }, b: { at: 4 } });
    expect(() => clipEditOps(state(), registry, { op: "split", clip: "a", at: 9 })).toThrow(/not inside/);
  });

  test("delete leaves the others where they are; ripple-delete closes the gap", () => {
    const del = after({ op: "delete", clip: "b" });
    expect(del.problems).toEqual([]);
    expect(del.times).toMatchObject({ c: { at: 7.5 }, t: { at: 5 } });
    expect(clipOf(del.next, "t").at).toBe(5);
    const ripple = after({ op: "ripple-delete", clip: "b" });
    expect(ripple.times).toMatchObject({ a: { at: 0 }, c: { at: 4.5 }, bed: { end: 6.5 } });
    expect(clipOf(ripple.next, "c").after).toEqual({ clip: "previous", gap: 0.5 });
  });

  test("duplicate, insert and anchor", () => {
    const dup = after({ op: "duplicate", clip: "b" });
    expect(dup.clip).toBe("b-copy");
    expect(dup.times).toMatchObject({ "b-copy": { at: 7, end: 10 }, c: { at: 10.5 } });
    const ins = after({ op: "insert", asset: "still", track: "o", at: 2, duration: 1 });
    expect(ins.clip).toBe("c-still");
    expect(ins.times["c-still"]).toEqual({ at: 2, end: 3 });
    expect(ins.next.presentation.tracks[1].clips.map(c => c.id)).toEqual(["c-still", "t"]);
    const anc = after({ op: "anchor", clip: "a", after: "t" });
    expect(clipOf(anc.next, "a").after).toEqual({ clip: "t", gap: -6 });
    expect(() => clipEditOps(state(), registry, { op: "move", clip: "zz", by: 1 })).toThrow(/no clip zz/);
  });

  test("a sound added as music is a bed to the end of the video: levelled, looped, split and followed by its own length", () => {
  const state = { document: { fps: 30 }, assets: { assets: [{ id: "v", kind: "video", facts: { duration: 10 } }, { id: "song", kind: "audio", facts: { duration: 4, loudness: { integrated: -10 } } }] },
    presentation: { tracks: [{ id: "video", kind: "video", clips: [{ id: "a", at: 0, asset: "asset:v" }] }] } };
  const add = (s, edit) => applyPatch(structuredClone(s), clipEditOps(s, registry, edit).ops);
  const one = add(state, { op: "insert", asset: "song" });
  expect(one.presentation.tracks[1]).toMatchObject({ role: "music", clips: [{ id: "c-song", at: 0, loop: true, effects: [{ plugin: "bed", params: { gainDb: -14 } }] }] });
  // it fills 10 s, so half a second off its end leaves 9.5 s, and a cut at 6 s goes on 2 s into its second round
  expect(add(one, { op: "trim", clip: "c-song", edge: "out", by: -0.5 }).presentation.tracks[1].clips[0].duration).toBe(9.5);
  expect(add(one, { op: "split", clip: "c-song", at: 6 }).presentation.tracks[1].clips).toMatchObject([{ duration: 6 }, { in: 2, duration: 4 }]);
  // another song follows it once the first has played; with no room left it is refused
  const two = add(one, { op: "insert", asset: "song" });
  expect(two.presentation.tracks[1].clips).toMatchObject([{ id: "c-song", duration: 4 }, { id: "c-song-2", after: { clip: "c-song", gap: 0 }, loop: true }]);
  const short = structuredClone(state); short.assets.assets[1].facts.duration = 60;
  expect(() => clipEditOps(add(short, { op: "insert", asset: "song" }), registry, { op: "insert", asset: "song" })).toThrow(/already plays to the end/);
});

test("insert without a track: the first that suits the asset, at its end; made when the video has none", () => {
    const end = after({ op: "insert", asset: "still" });
    expect(clipOf(end.next, "c-still").after).toEqual({ clip: "c", gap: 0 });
    expect(end.times["c-still"].at).toBe(9.5);

    const empty = state();
    empty.presentation.tracks = [];
    const add = (s, edit) => { const r = clipEditOps(s, registry, { op: "insert", ...edit }); return { ...r, next: applyPatch(structuredClone(s), r.ops) }; };
    const one = add(empty, { asset: "take" });
    expect(one.next.presentation.tracks).toMatchObject([{ id: "video", kind: "video", clips: [{ id: "c-take", at: 0 }] }]);
    const two = add(one.next, { asset: "bed" });
    expect(two.next.presentation.tracks).toMatchObject([{ id: "video" }, { id: "music", kind: "audio", role: "music", clips: [{ id: "c-bed", asset: "asset:bed", at: 0 }] }]);
    const three = add(two.next, { asset: "bed", role: "narration" });
    expect(three.next.presentation.tracks.map(t => t.role ?? t.kind)).toEqual(["video", "music", "narration"]);
    expect(add(three.next, { asset: "still" }).next.presentation.tracks[0].clips.map(c => c.id)).toEqual(["c-take", "c-still"]);

    // pictures go under a title that was there first
    const titled = state();
    titled.presentation.tracks = [{ id: "titles", kind: "composition", muted: false, effects: [], clips: [{ id: "t1", template: "title-card", at: 0, duration: 2, params: { title: "T" }, effects: [] }] }];
    expect(add(titled, { asset: "still" }).next.presentation.tracks.map(t => t.id)).toEqual(["video", "titles"]);
    expect(() => clipEditOps(empty, registry, { op: "insert", asset: "still", role: "music" })).toThrow(/role is for a sound/);
  });

  test("ops replace only the clips that changed when a track keeps its clips", () => {
    const { ops } = clipEditOps(state(), registry, { op: "move", clip: "t", by: 1 });
    expect(ops).toEqual([{ op: "replace", path: "/presentation/tracks/1/clips/0", value: expect.objectContaining({ id: "t", with: { clip: "b", offset: 2 } }) }]);
  });
});

describe("projectRevert (selective undo)", () => {
  test("puts back one entry when nothing touched the same places since; refuses, naming the later entry, when something did", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-revert-"));
    try {
      const doc = await StudioDocument.create(path.join(dir, "r.amstudio"), { title: "R" }, { registry });
      await doc.patch([{ op: "replace", path: "/document/title", value: "One" }], { actor: "person", registry });
      await doc.patch([{ op: "replace", path: "/document/fps", value: 25 }], { actor: "assistant", registry });
      let h = await doc.history();
      const titleEntry = h.find(e => e.actor === "person").seq;
      const fpsEntry = h.find(e => e.actor === "assistant").seq;
      // the assistant's fps change is reverted; the person's title stays
      await doc.revert(fpsEntry, { actor: "assistant", registry });
      let s = await doc.read();
      expect([s.document.title, s.document.fps]).toEqual(["One", 30]);
      h = await doc.history();
      expect(h.at(-1)).toMatchObject({ action: "revert", reverts: fpsEntry, actor: "assistant" });
      // a later change to the same place blocks reverting the earlier one, and names it
      await doc.patch([{ op: "replace", path: "/document/title", value: "Two" }], { actor: "assistant", registry });
      let error = null;
      try { await doc.revert(titleEntry, { actor: "person", registry }); } catch (e) { error = e; }
      expect(error?.code).toBe("REVERT_CONFLICT");
      expect(error.later.map(l => l.actor)).toEqual(["assistant"]);
      s = await doc.read();
      expect(s.document.title).toBe("Two");
      // reverting the revert redoes the change
      await doc.revert(h.at(-1).seq, { actor: "assistant", registry });
      expect((await doc.read()).document.fps).toBe(25);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

// The acceptance table (Phase 3): each timeline gesture is exactly one command, and that command's input is the
// same clipEdit an agent sends (os-cfg studio clip-edit), so a gesture and an agent's edit give the same ops.
import { keyGesture, dragGesture, grabPart } from "../src/client/timeline/gestures.js";
import { timelineEditSchema } from "../src/client/studio-schemas.js";

describe("gesture = command = clip-edit", () => {
  const ctx = { selection: ["b"], time: 5.5, fps: 30 };
  const f = Math.round(1000 / 30) / 1000;
  const table = [
    ["Ctrl+B", keyGesture({ key: "b", ctrlKey: true }, ctx), { op: "split", clip: "b", at: 5.5 }],
    ["Delete", keyGesture({ key: "Delete" }, ctx), { op: "delete", clip: "b" }],
    ["Backspace", keyGesture({ key: "Backspace" }, ctx), { op: "delete", clip: "b" }],
    ["Shift+Delete", keyGesture({ key: "Delete", shiftKey: true }, ctx), { op: "ripple-delete", clip: "b" }],
    ["Ctrl+D", keyGesture({ key: "d", ctrlKey: true }, ctx), { op: "duplicate", clip: "b" }],
    ["Alt+Left", keyGesture({ key: "ArrowLeft", altKey: true }, ctx), { op: "trim", clip: "b", edge: "out", by: -f }],
    ["Alt+Shift+Right", keyGesture({ key: "ArrowRight", altKey: true, shiftKey: true }, ctx), { op: "trim", clip: "b", edge: "in", by: f }],
    ["Ctrl+Right", keyGesture({ key: "ArrowRight", ctrlKey: true }, ctx), { op: "move", clip: "b", by: f }],
    ["Ctrl+Shift+Left", keyGesture({ key: "ArrowLeft", ctrlKey: true, shiftKey: true }, ctx), { op: "move", clip: "b", by: -1 }],
    ["drag body", dragGesture({ part: "move", clip: { id: "b", at: 4 }, dt: 1.25 }), { op: "move", clip: "b", to: 5.25, snap: true }],
    ["drag in edge", dragGesture({ part: "in", clip: { id: "b", at: 4 }, dt: 0.5 }), { op: "trim", clip: "b", edge: "in", by: 0.5, snap: true }],
    ["drag out edge", dragGesture({ part: "out", clip: { id: "b", at: 4 }, dt: -1 }), { op: "trim", clip: "b", edge: "out", by: -1, snap: true }],
  ];
  test.each(table)("%s is one studio.timeline.edit whose input is a valid clipEdit", (_name, gesture, input) => {
    expect(gesture).toEqual({ id: "edit", input });
    for (const [k, v] of Object.entries(input)) {
      const prop = timelineEditSchema.properties[k];
      expect(prop).toBeDefined();
      if (prop.enum) expect(prop.enum).toContain(v);
    }
    // the same edit an agent would send applies cleanly to the document
    const { ops, problems } = after(input);
    expect(ops.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
  test("undo and redo keys; nothing without a single selected clip; a click is not a drag", () => {
    expect(keyGesture({ key: "z", ctrlKey: true }, ctx)).toEqual({ id: "undo", input: {} });
    expect(keyGesture({ key: "Z", ctrlKey: true, shiftKey: true }, ctx)).toEqual({ id: "redo", input: {} });
    expect(keyGesture({ key: "Delete" }, { ...ctx, selection: [] })).toBeNull();
    expect(keyGesture({ key: "Delete" }, { ...ctx, selection: ["a", "b"] })).toBeNull();
    expect(keyGesture({ key: "ArrowLeft" }, ctx)).toBeNull(); // plain arrows stay navigation
    expect(dragGesture({ part: "move", clip: { id: "b", at: 4 }, dt: 0 })).toBeNull();
    expect([grabPart(2, 100), grabPart(50, 100), grabPart(97, 100), grabPart(2, 10)]).toEqual(["in", "move", "out", "move"]);
  });
});
