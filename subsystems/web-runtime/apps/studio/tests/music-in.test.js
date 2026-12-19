// A music bed can start part-way into its music (`in`, showcase finale 2026-12-11): the score's own build, peak and
// ending are laid under the film's last minute instead of wherever its loop happens to be. Without `in` the bed is
// placed exactly as before.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { importLibraryRefs, soundMusic } from "../src/server/services/StudioSound.js";
import { mediaTimeAt } from "../src/client/preview/curves.js";

const registry = createDefaultRegistry();
class StudioError extends Error { constructor(code, message) { super(message); this.code = code; } }
let dir, n = 0;
beforeAll(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "studio-music-in-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** A document 20 s long (a ring on an sfx track), and a service that opens it. */
async function film() {
  const doc = await StudioDocument.create(path.join(dir, `film-${n++}.amstudio`), { title: "Film" }, { registry });
  await doc.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "fx", kind: "audio", role: "sfx", clips: [{ id: "ring", asset: "library:phone-ring", at: 0, duration: 20, loop: true }] } }], { registry });
  const service = { registry, home: dir, libraryRoot: path.join(dir, "library"), open: async () => doc };
  await importLibraryRefs(service, doc, StudioError);
  return { doc, service };
}
const bedOf = async doc => compile(await doc.state(registry), registry).audio.find(a => a.clipId === "music-bed");

test("in starts the bed that far into the music; the render seeks there and the preview wraps from there", async () => {
  const { doc, service } = await film();
  const r = await soundMusic(service, StudioError, { project: "p", sound: "calm-pad", in: 7.5, apply: true });
  expect(r.clip.in).toBe(7.5);
  const bed = await bedOf(doc);
  expect(bed).toMatchObject({ in: 7.5, loop: true, at: 0, duration: 20 });
  const plan = compile(await doc.state(registry), registry);
  const args = buildFfmpegArgs(plan, { mediaPath: m => `/m/${m}`, out: "/o.mp4", format: plan.format ?? { width: 640, height: 360 } });
  const at = args.findIndex((x, i) => x === "-stream_loop" && args[i + 3] === "7.5");
  expect(at).toBeGreaterThanOrEqual(0);
  // the 32 s pad: 30 s into the clip is 37.5 s into the music, wrapped to 5.5 s
  expect(mediaTimeAt(bed, 30, 32)).toBeCloseTo(5.5, 6);
}, 60000);

test("without in the bed is placed exactly as before (no in on the clip, plays from the start)", async () => {
  const { doc, service } = await film();
  const r = await soundMusic(service, StudioError, { project: "p", sound: "calm-pad", apply: true });
  expect("in" in r.clip).toBe(false);
  expect(Object.keys(r.clip)).toEqual(["id", "asset", "at", "loop", "effects"]);
  expect((await bedOf(doc)).in).toBe(0);
}, 60000);

test("a second bed for the last part: the first ends with a clip, the second starts with one, part-way into the music", async () => {
  const { doc, service } = await film();
  await doc.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "g", kind: "audio", role: "sfx", clips: [{ id: "cut", asset: "library:phone-ring", at: 0, duration: 12 }, { id: "fin", asset: "library:phone-ring", at: 12, duration: 8 }] } }], { registry });
  await soundMusic(service, StudioError, { project: "p", sound: "calm-pad", until: "cut", apply: true });
  await soundMusic(service, StudioError, { project: "p", sound: "calm-pad", clip: "finale-bed", with: "fin", in: 20, apply: true });
  const plan = compile(await doc.state(registry), registry);
  const main = plan.audio.find(a => a.clipId === "music-bed"), fin = plan.audio.find(a => a.clipId === "finale-bed");
  expect(main).toMatchObject({ at: 0, duration: 12, in: 0 });
  expect(fin).toMatchObject({ at: 12, duration: 8, in: 20 });
  // each bed fades out at its own end: the main bed's fade ends where the finale starts
  expect(main.filters.some(f => /^afade=t=out:st=9:d=3/.test(f))).toBe(true);
}, 60000);

test("in must be inside the music", async () => {
  const { service } = await film();
  await expect(soundMusic(service, StudioError, { project: "p", sound: "calm-pad", in: -1, apply: true })).rejects.toThrow(/0 or more/);
  await expect(soundMusic(service, StudioError, { project: "p", sound: "calm-pad", in: 40, apply: true })).rejects.toThrow(/past the end/);
}, 60000);

// 2026-12-11 default VM (launch kit): music imported with `--license own`, as the guide says for
// the kit's files, was refused as an unclear licence; own is the import's word for own-recording.
test("a music asset imported with licence own (or CC0) is a clean bed", async () => {
  const { cleanLicense } = await import("../src/server/render/SoundLibrary.js");
  expect(cleanLicense("own")).toBe("own-recording");
  expect(cleanLicense("CC0")).toBe("CC0-1.0");
  expect(cleanLicense("Pixabay")).toBe("Pixabay");
  const { doc, service } = await film();
  const lib = (await doc.state(registry)).assets.assets.find(a => a.kind === "audio");
  for (const id of ["own", "CC0"]) {
    await doc.patch([{ op: "add", path: "/assets/assets/-", value: { ...lib, id: `music-${id}`, license: { id }, facts: { ...lib.facts, loudness: { integrated: -20, truePeak: -3 } } } }], { registry });
    const r = await soundMusic(service, StudioError, { project: "p", asset: `music-${id}` });
    expect(JSON.stringify(r)).toContain(`music-${id}`);
  }
  // without apply nothing is written, for an asset as for a library sound (a test laptop, 2026-12-11)
  const before = (await doc.state(registry)).revision;
  const proposal = await soundMusic(service, StudioError, { project: "p", asset: "music-own" });
  expect(proposal.proposed).toBe(true);
  expect((await doc.state(registry)).revision).toBe(before);
  const placed = await soundMusic(service, StudioError, { project: "p", asset: "music-own", apply: true });
  expect(placed.applied).toBe(true);
  expect((await doc.state(registry)).revision).not.toBe(before);
  await doc.patch([{ op: "add", path: "/assets/assets/-", value: { ...lib, id: "music-x", license: { id: "unknown-site" } } }], { registry });
  await expect(soundMusic(service, StudioError, { project: "p", asset: "music-x" })).rejects.toThrow(/licence 'unknown-site'/);
}, 60000);
