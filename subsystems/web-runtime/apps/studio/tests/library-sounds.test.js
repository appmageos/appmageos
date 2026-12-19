// A clip can name a sound from Studio's library directly (asset "library:<id>"): Studio imports it into the document
// (licence and provenance kept, `sfx-<id>` / `music-<id>`) before it compiles, and after a patch. Nothing is special
// to one sound. The phone ring is the first sound added for it: synthesised by our own recipe, CC0.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { resolveAssetRef, resolveTimeline } from "../src/server/engine/Timeline.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { builtinSounds, renderSound } from "../src/server/render/SoundLibrary.js";
import { runProcess } from "../src/server/render/MediaProbe.js";
import { importLibraryRefs, libraryRefs, scanFile } from "../src/server/services/StudioSound.js";

const registry = createDefaultRegistry();
class StudioError extends Error { constructor(code, message) { super(message); this.code = code; } }
let dir;
beforeAll(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "studio-libsound-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

test("library:<id> resolves to the imported sound, and to nothing (a clear problem) before it is imported", () => {
  const assets = new Map([["sfx-phone-ring", { id: "sfx-phone-ring" }], ["music-calm-pad", { id: "music-calm-pad" }], ["v", { id: "v" }]]);
  expect(resolveAssetRef("library:phone-ring", assets).id).toBe("sfx-phone-ring");
  expect(resolveAssetRef("library:calm-pad", assets).id).toBe("music-calm-pad");
  expect(resolveAssetRef("asset:v", assets).id).toBe("v");
  expect(resolveAssetRef("library:nope", assets)).toBe(null);
  const state = {
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [] }, structure: { scenes: [] },
    presentation: { tracks: [{ id: "fx", kind: "audio", role: "sfx", muted: false, effects: [], clips: [{ id: "ring", asset: "library:phone-ring", at: 2, duration: 6, loop: true, effects: [] }] }],
      captions: { from: "none" }, overrides: {} },
  };
  expect(libraryRefs(state)).toEqual(["phone-ring"]);
  let err;
  try { compile(state, registry); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(CompileError);
  expect(err.problems.join("\n")).toContain("library sound phone-ring is not in the document yet");
});

test("the phone ring is a CC0 recipe of our own: double ring, loops, no clicks, no clipping", async () => {
  const ring = (await builtinSounds()).find(s => s.id === "phone-ring");
  expect(ring).toMatchObject({ kind: "sfx", loop: true, license: { id: "CC0-1.0" }, recipe: { type: "eval", duration: 3 } });
  expect(ring.license.source).toMatch(/self-synthesised by AppMageOS Studio/);
  const file = await renderSound(ring, { cacheDir: dir, run: runProcess });
  const scan = await scanFile(file);
  expect(scan.clicks).toEqual([]);
  expect(scan.clippedRuns).toBe(0);
  expect(scan.peakDb).toBeLessThan(-3);
}, 60000);

test("Studio imports a named library sound once, with its licence, and the clip then compiles on its track", async () => {
  const doc = await StudioDocument.create(path.join(dir, "call.amstudio"), { title: "Call" }, { registry });
  await doc.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "fx", kind: "audio", role: "sfx", clips: [{ id: "ring", asset: "library:phone-ring", at: 1, duration: 6, loop: true }] } }], { registry });
  const service = { registry, home: dir, libraryRoot: path.join(dir, "library"), open: async () => doc };
  const first = await importLibraryRefs(service, doc, StudioError);
  expect(first).toEqual({ imported: ["phone-ring"], problems: [] });
  const state = await doc.state(registry);
  const asset = state.assets.assets.find(a => a.id === "sfx-phone-ring");
  expect(asset.license.id).toBe("CC0-1.0");
  expect(asset.facts).toMatchObject({ sound: "phone-ring", soundKind: "sfx" });
  expect((await importLibraryRefs(service, doc, StudioError)).imported).toEqual([]); // once
  const plan = compile(state, registry);
  const clip = plan.audio.find(a => a.clipId === "ring");
  expect(clip).toMatchObject({ at: 1, duration: 6, media: asset.media });
  await doc.patch([{ op: "add", path: "/presentation/tracks/0/clips/-", value: { id: "bad", asset: "library:no-such-sound", at: 8, duration: 1 } }], { registry });
  expect((await importLibraryRefs(service, doc, StudioError)).problems[0]).toMatch(/no-such-sound/);
}, 60000);

test("until can end at a take's mark: a ring placed at 'calling' lasts exactly to 'connected', and follows the take", () => {
  const take = { id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 40, take: { markList: [{ kind: "director", label: "calling", v: 12 }, { kind: "director", label: "connected", v: 21.5 }] } } };
  const ring = { id: "ring", asset: "library:phone-ring", with: { clip: "take", mark: "calling", offset: 0.1 }, until: { clip: "take", mark: "connected", offset: -0.2 }, loop: true };
  const state = {
    assets: { assets: [take, { id: "sfx-phone-ring", kind: "audio", media: "media/r.flac", facts: { duration: 3 } }] },
    presentation: { tracks: [
      { id: "v", kind: "video", clips: [{ id: "take", asset: "asset:t", at: 5, in: 2, out: 30 }] },
      { id: "fx", kind: "audio", role: "sfx", clips: [ring] },
    ] },
  };
  const { state: out, problems } = resolveTimeline(state, registry);
  expect(problems).toEqual([]);
  const r = out.presentation.tracks[1].clips[0];
  expect(r.at).toBe(15.1);          // 5 + (12 - 2) + 0.1
  expect(r.duration).toBe(9.2);     // ends at 5 + (21.5 - 2) - 0.2 = 24.3
  const bad = resolveTimeline({ ...state, presentation: { tracks: [state.presentation.tracks[0], { ...state.presentation.tracks[1], clips: [{ ...ring, until: { clip: "take", mark: "nope" } }] }] } }, registry);
  expect(bad.problems.join("\n")).toMatch(/until mark "nope" is not in take t/);
});

// s09d on a test VM (2026-12-11): "calm ambient ocean waves soft piano" was refused as a sound id on camera; the proposal
// now names the closest bed of the library, and an id is still exact
test("a described bed proposes the closest library music, never an effect; nothing near gives null", async () => {
  const { closestSound } = await import("../src/server/services/StudioSound.js");
  const sounds = await builtinSounds();
  expect(closestSound(sounds, "calm ambient ocean waves soft piano", "music").id).toBe("calm-pad");
  expect(closestSound(sounds, "gentle arpeggio heartbeat", "music").id).toBe("soft-pulse");
  expect(closestSound(sounds, "soft whoosh", "music")?.kind ?? "music").toBe("music");
  expect(closestSound(sounds, "zzz qqq", "music")).toBe(null);
});

// s09d on a test VM (2026-12-11): `license: "own"` was refused and the import retried twice on camera
test("an import's licence may be a bare id; the service stores it as { id }", async () => {
  const { readFile } = await import("node:fs/promises");
  const rpc = await readFile(new URL("../src/server/rpc/StudioRpc.js", import.meta.url), "utf8");
  expect(rpc).toMatch(/const License = z\.union\(\[z\.string\(\)/);
  const svc = await readFile(new URL("../src/server/services/StudioService.js", import.meta.url), "utf8");
  expect(svc).toMatch(/if \(typeof license === "string"\) license = \{ id: license \};/);
});
