// Sound design operations, kept out of StudioService so it stays a thin domain boundary.
// Each function takes the service (documents, registry) and its StudioError class; StudioService exposes them
// one to one and StudioRpc maps them. The pure parts live in render/AudioDesign.js and render/SoundLibrary.js.
//
//   soundLibrary  the licence-clean sounds: built-in (synthesised, CC0) and the person's own library
//   soundMusic    a bed from the library (or an asset already in the document) on the music track, at -24 LUFS,
//                 ducked under narration, swelling at chapter cards, faded in and out
//   soundSfx      clicks from take events, whooshes on transitions, pops on cards, on the `sfx-auto` track
//   soundVoice    narration measured and matched (gain, high-pass, de-ess, compression); clipped sources reported
//   soundCheck    a render measured the way a listener would hear it: loudness, true peak, clipping, clicks,
//                 how far the bed ducks under speech, and a waveform plot
import { applyRenderSettings } from "../render/RenderSettings.js";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { compile, CompileError } from "../engine/Compiler.js";
import { LIBRARY_REF } from "../engine/Timeline.js";
import { buildFfmpegArgs } from "../render/FfmpegGraph.js";
import { measureLoudness, probeMedia, runProcess } from "../render/MediaProbe.js";
import {
  BED_DEFAULTS, MixScanner, cardLayers, overlayTransitionCuts, cleanMusicFilters, duckingDepth, planSfx, sectionMarks, speechSpans, templateCues,
  takeClicks, voiceGain, SFX_DEFAULTS, SPEECH_ROLES,
} from "../render/AudioDesign.js";
import { builtinSounds, localSounds, recipeKey, renderSound, CLEAN_LICENSES, cleanLicense } from "../render/SoundLibrary.js";
import { childEnvironment } from "@appmage/app-sdk/server";

const r2 = v => Math.round(v * 100) / 100;
export const BED_LUFS = -24;      // a bed sits about 6 LU under narration before ducking
export const VOICE_LUFS = -18;    // narration lines matched to this before the master
export const SFX_TRACK = "sfx-auto";

function compileOrThrow(state, registry, formatId, StudioError) {
  try { return compile(state, registry, { formatId }); } catch (err) {
    if (err instanceof CompileError) throw new StudioError("STUDIO_COMPILE_FAILED", err.message, { problems: err.problems });
    throw err;
  }
}

const soundCache = service => path.join(service.cacheHome || path.join(service.home, ".cache"), "appmage", "studio", "sounds");

/** Every sound Studio may use, with its licence. */
export async function soundLibrary(service) {
  const builtin = await builtinSounds();
  const local = await localSounds(service.libraryRoot);
  return {
    builtin: builtin.map(({ recipe, ...s }) => ({ ...s, recipe: recipe.type })),
    local: local.sounds.map(({ file, ...s }) => ({ ...s, file })),
    rejected: local.rejected,
    localLibrary: local.dir,
    ...(local.note ? { note: local.note } : {}),
    licences: CLEAN_LICENSES,
    use: "sound music --sound <id> puts a bed on the music track; sound sfx places the built-in effects; any clip can name a sound as asset \"library:<id>\" (imported with its licence when the patch lands). Add your own tracks to the local library's manifest.json with file, id, kind (music|sfx), title and license {id, source, attribution}.",
  };
}

/**
 * The library sound a description names ("calm ambient ocean waves soft piano" -> calm-pad): the one of this kind
 * whose id, title and description share the most words with it, or null. Only a proposal uses it (s09d on a test VM,
 * 2026-12-11: a described bed was refused on camera, then the model looked up the library and asked again).
 */
export function closestSound(sounds, text, kind) {
  const words = v => new Set(String(v ?? "").toLowerCase().split(/[^a-z0-9]+/u).filter(w => w.length >= 3));
  const asked = words(text);
  let best = null, score = 0;
  for (const s of sounds.filter(x => !kind || x.kind === kind)) {
    const have = words(`${s.id} ${s.title ?? ""} ${s.description ?? ""}`);
    const n = [...asked].filter(w => have.has(w)).length;
    if (n > score) { best = s; score = n; }
  }
  return best;
}

async function findSound(service, StudioError, id, kind) {
  const builtin = (await builtinSounds()).find(s => s.id === id);
  if (builtin) { if (kind && builtin.kind !== kind) throw new StudioError("STUDIO_INVALID_INPUT", `'${id}' is a ${builtin.kind} sound, not ${kind}`); return builtin; }
  const local = await localSounds(service.libraryRoot);
  const own = local.sounds.find(s => s.id === id);
  if (own) return own;
  const bad = local.rejected.find(s => s.id === id);
  if (bad) throw new StudioError("STUDIO_LICENSE_UNCLEAR", `'${id}' is not used: ${bad.problems.join("; ")}`);
  throw new StudioError("STUDIO_NOT_FOUND", `no sound '${id}' (see sound library)`);
}

/** A cleaned copy of music that did not come from the built-in recipes (headroom, de-click, true-peak limit). */
export async function cleanMusicFile(input, out, { signal } = {}) {
  const res = await runProcess("ffmpeg", ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", input, "-vn",
    "-af", [...cleanMusicFilters(), "aformat=sample_rates=48000:channel_layouts=stereo"].join(","), "-c:a", "flac", out], { signal });
  if (res.code !== 0) throw new Error(`cleaning music failed: ${res.stderr.trim().slice(-300)}`);
  return out;
}

/** The sound as a local file ready to import, and its licence for the asset. */
async function soundFile(service, entry, tmp) {
  if (entry.builtin) return { file: await renderSound(entry, { cacheDir: soundCache(service), run: runProcess }), cleaned: false };
  if (entry.kind === "music") return { file: await cleanMusicFile(entry.file, path.join(tmp, `${entry.id}.flac`)), cleaned: true };
  return { file: entry.file, cleaned: false };
}

/** Import a library sound into the document as `<prefix>-<id>` (once: an unchanged sound is not imported again). */
async function importSound(service, doc, entry, { prefix, actor }) {
  const assetId = `${prefix}-${entry.id}`;
  const key = entry.builtin ? recipeKey(entry) : `${entry.id}`;
  const state = await doc.state(service.registry);
  const have = state.assets.assets.find(a => a.id === assetId);
  if (have?.facts?.libraryKey === key && have.facts.loudness) return have;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-sound-"));
  try {
    const { file, cleaned } = await soundFile(service, entry, tmp);
    const probed = await probeMedia(file);
    const loudness = await measureLoudness(file);
    const license = { id: entry.license.id, attribution: entry.license.attribution ?? null,
      source: `${entry.builtin ? "AppMageOS Studio sound library" : "local sound library"}: ${entry.id} (${entry.license.source ?? entry.source})` };
    return await doc.importMedia(file, {
      id: assetId, kind: "audio", license, actor: actor ?? "unknown", registry: service.registry,
      facts: { ...probed.facts, libraryKey: key, sound: entry.id, soundKind: entry.kind, loudness, ...(cleaned ? { cleaned: true } : {}) },
      ...(entry.builtin ? { derivation: { generator: "studio.sound-library", inputs: { sound: entry.id, recipe: key }, dependsOn: [] } } : {}),
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** The library sounds a document's clips name (`asset: "library:<sound>"`): [id]. */
export function libraryRefs(state) {
  const ids = new Set();
  for (const t of state.presentation?.tracks ?? []) for (const c of t.clips ?? []) if (c.asset?.startsWith(LIBRARY_REF)) ids.add(c.asset.slice(LIBRARY_REF.length));
  return [...ids];
}

/**
 * Import every library sound a clip names that the document does not hold yet (or holds from an older recipe), as
 * `sfx-<id>` or `music-<id>` with its licence and provenance: the same import `sound sfx` / `sound music` use. Studio
 * runs it before it compiles a document for a preview, a render or the checks, and after a patch, so a clip can
 * name a library sound directly. Returns {imported: [id], problems: [text]}; an unknown sound is left for the
 * compiler to report.
 */
export async function importLibraryRefs(service, doc, StudioError, { actor = "studio" } = {}) {
  const state = await doc.state(service.registry);
  const imported = [], problems = [];
  for (const id of libraryRefs(state)) {
    let entry;
    try { entry = await findSound(service, StudioError, id); } catch (err) { problems.push(`library sound ${id}: ${err.message}`); continue; }
    const assetId = `${entry.kind === "music" ? "music" : "sfx"}-${entry.id}`;
    const have = state.assets.assets.find(a => a.id === assetId);
    if (have?.facts?.libraryKey === (entry.builtin ? recipeKey(entry) : entry.id) && have.facts.loudness) continue;
    await importSound(service, doc, entry, { prefix: entry.kind === "music" ? "music" : "sfx", actor });
    imported.push(id);
  }
  return { imported, problems };
}

function trackIndex(state, id) { return state.presentation.tracks.findIndex(t => t.id === id); }

/**
 * A music bed: a library sound (or an asset already in the document) on the music track as clip `clip`
 * (default music-bed), looped, levelled to -24 LUFS and given the `bed` processor. `until` ends it with a clip
 * (a chapter's bed), otherwise it plays to the end. `in` starts it that far into the music (a looped bed wraps to the
 * file's start), so a section of a score can be laid under a part of the film (the showcase finale's bed).
 */
export async function soundMusic(service, StudioError, { project, sound, asset, clip: clipId = "music-bed", at = 0, with: withClip, until, in: inn, level = BED_LUFS, bed = {}, track: trackId = "music", apply = false, actor, ifRevision }) {
  if (!sound === !asset) throw new StudioError("STUDIO_INVALID_INPUT", "give sound (a library id) or asset (music already in the document)");
  if (inn !== undefined && !(Number.isFinite(inn) && inn >= 0)) throw new StudioError("STUDIO_INVALID_INPUT", `in must be seconds into the music (0 or more), not ${inn}`);
  const doc = await service.open(project);
  let a, loop;
  if (sound) {
    let entry, described = null;
    try { entry = await findSound(service, StudioError, sound, "music"); } catch (err) {
      // a description instead of an id: the proposal names the closest library bed, and apply takes only an id
      const near = !apply && err?.code === "STUDIO_NOT_FOUND" ? closestSound([...(await builtinSounds()), ...(await localSounds(service.libraryRoot)).sounds], sound, "music") : null;
      if (!near) throw err;
      entry = near; described = sound;
    }
    if (entry.kind !== "music") throw new StudioError("STUDIO_INVALID_INPUT", `'${sound}' is a sound effect`);
    if (!apply) {
      const file = entry.builtin ? await renderSound(entry, { cacheDir: soundCache(service), run: runProcess }) : entry.file;
      const loudness = await measureLoudness(file);
      return { proposed: true, sound: entry.id, license: entry.license, loudness, gainDb: r2(level - loudness.integrated),
        note: described ? `'${described}' is not a library id; the closest bed is ${entry.id} (${entry.title}). Call again with sound ${entry.id} and apply to place it` : "add apply to import it and place the bed" };
    }
    a = await importSound(service, doc, entry, { prefix: "music", actor });
    loop = entry.loop ?? true;
  } else {
    const state = await doc.state(service.registry);
    a = state.assets.assets.find(x => x.id === asset);
    if (!a || a.kind !== "audio") throw new StudioError("STUDIO_NOT_FOUND", `no audio asset '${asset}'`);
    // An asset imported with --license own (or CC0) is clean: the import's words for own-recording
    // (CC0-1.0). It was refused as unclear (2026-12-11 default VM, the launch kit's music).
    if (!CLEAN_LICENSES.includes(cleanLicense(a.license?.id))) {
      throw new StudioError("STUDIO_LICENSE_UNCLEAR", `asset '${asset}' has licence '${a.license?.id}'; Studio uses only ${CLEAN_LICENSES.join(", ")} for music`);
    }
    if (!a.facts?.loudness) {
      const loudness = await measureLoudness(doc.resolveMedia(a.media));
      a = { ...a, facts: { ...a.facts, loudness } };
    }
    loop = true;
    // Without apply nothing is written, for an asset as for a library sound (it was placed anyway: a retry
    // "without apply" on a test laptop, 2026-12-11, applied the bed and reported nothing).
    if (!apply) {
      const integrated = a.facts.loudness?.integrated;
      return { proposed: true, asset: a.id, license: a.license, loudness: a.facts.loudness,
        gainDb: Number.isFinite(integrated) ? Math.max(-40, Math.min(20, r2(level - integrated))) : 0, note: "add apply to place the bed" };
    }
  }
  const length = Number(a.facts?.duration);
  if (inn !== undefined && length > 0 && inn >= length) throw new StudioError("STUDIO_INVALID_INPUT", `in ${inn} s is past the end of '${a.id}' (${length} s)`);
  const integrated = a.facts.loudness?.integrated;
  const gainDb = Number.isFinite(integrated) ? Math.max(-40, Math.min(20, r2(level - integrated))) : 0;
  const params = { ...bed, gainDb };
  const clip = { id: clipId, asset: `asset:${a.id}`, ...(withClip ? { with: { clip: withClip, offset: 0 } } : { at }), ...(until ? { until: { clip: until, offset: 0 } } : {}),
    ...(inn ? { in: inn } : {}), loop, effects: [{ plugin: "bed", params }] };
  const state = await doc.state(service.registry);
  const ops = [];
  let ti = trackIndex(state, trackId);
  if (ti < 0) { ops.push({ op: "add", path: "/presentation/tracks/-", value: { id: trackId, kind: "audio", role: "music", clips: [clip] } }); }
  else {
    const t = state.presentation.tracks[ti];
    if (t.kind !== "audio") throw new StudioError("STUDIO_INVALID_INPUT", `track '${trackId}' is not an audio track`);
    const ci = t.clips.findIndex(c => c.id === clipId);
    ops.push(ci >= 0 ? { op: "replace", path: `/presentation/tracks/${ti}/clips/${ci}`, value: clip } : { op: "add", path: `/presentation/tracks/${ti}/clips/-`, value: clip });
  }
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: `music bed ${a.id}` });
  const after = await doc.state(service.registry);
  const plan = compileOrThrow(after, service.registry, undefined, StudioError);
  const placed = plan.audio.find(x => x.clipId === clipId);
  return { applied: true, revision: r.revision, clip, asset: a.id, license: a.license, loudness: a.facts.loudness, gainDb,
    bed: { ...BED_DEFAULTS, ...params }, placed: placed ? { at: placed.at, duration: placed.duration, design: placed.design } : null,
    sections: sectionMarks(plan), speech: speechSpans(plan.audio, { ...BED_DEFAULTS, ...params }).length };
}

/**
 * Sound effects from what happens on screen: clicks from the take event logs, whooshes on transitions, pops
 * on chapter cards and graphics. Replaces the whole `sfx-auto` track, so re-running after an edit is safe.
 */
export async function soundSfx(service, StudioError, { project, clicks = true, transitions = true, cards = true, clips: only, sounds = {}, apply = false, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  // Plan without the old automatic effects, so they never count as content.
  const without = { ...state, presentation: { ...state.presentation, tracks: state.presentation.tracks.filter(t => t.id !== SFX_TRACK) } };
  const plan = compileOrThrow(without, service.registry, undefined, StudioError);
  const assets = new Map(state.assets.assets.map(a => [a.media, a]));
  const media = plan.layers.filter(l => l.type === "media" && !l.clipId.includes("~"));
  const clickList = [];
  const problems = [];
  if (clicks) {
    for (const l of media) {
      if (only?.length && !only.includes(l.clipId)) continue;
      const a = assets.get(l.media);
      if (!a?.facts?.take?.events) continue;
      let events;
      try { events = await service.readTakeEvents(doc, a.facts.take, { types: ["button", "director"] }); } catch (err) { problems.push(`clip ${l.clipId}: event log unreadable (${err.message})`); continue; }
      const offsets = takeClicks(events, { clipIn: l.in ?? 0, duration: l.duration, minGap: sounds.click?.minGap ?? SFX_DEFAULTS.click.minGap });
      if (offsets.length) clickList.push({ clip: l.clipId, offsets });
    }
  }
  // templates that declare click cues (a drawn cursor clicking) get clicks at those times
  if (clicks) {
    const byClip = new Map();
    for (const c of templateCues(plan, "click")) {
      if (only?.length && !only.includes(c.clip)) continue;
      const list = byClip.get(c.clip) ?? [];
      if (!list.length || c.offset - list[list.length - 1] >= (sounds.click?.minGap ?? SFX_DEFAULTS.click.minGap)) list.push(c.offset);
      byClip.set(c.clip, list);
    }
    for (const [clip, offsets] of byClip) clickList.push({ clip, offsets });
  }
  const at = new Map(media.map(l => [l.clipId, l.at]));
  const trans = transitions ? [...(plan.transitions ?? []).filter(t => at.has(t.to)).map(t => ({ to: t.to, cut: t.cut, toAt: at.get(t.to) })), ...overlayTransitionCuts(plan)] : [];
  // a template's hit cues (a word landing) get the card sound at their own time
  const cardList = cards ? [...cardLayers(plan).map(l => ({ clip: l.clipId, at: l.at })),
    ...templateCues(plan, "hit").map(c => ({ clip: c.clip, at: c.at, offset: c.offset }))] : [];
  const placed = planSfx({ clicks: clickList, transitions: trans, cards: cardList, sounds });
  const counts = { click: 0, transition: 0, card: 0 };
  for (const p of placed) counts[p.kind]++;
  const result = { clicks: counts.click, transitions: counts.transition, cards: counts.card, clips: placed, problems };
  if (!apply) return { ...result, proposed: true };

  // the library sounds the placement uses, imported once
  const needed = new Set(placed.map(p => p.asset.slice("asset:sfx-".length)));
  for (const id of needed) await importSound(service, doc, await findSound(service, StudioError, id, "sfx"), { prefix: "sfx", actor });
  const clipsOut = placed.map(({ kind, ...c }) => ({ ...c, params: { sfx: kind } }));
  const fresh = await doc.state(service.registry);
  const ti = trackIndex(fresh, SFX_TRACK);
  const value = { id: SFX_TRACK, kind: "audio", role: "sfx", clips: clipsOut };
  const ops = ti >= 0 ? [clipsOut.length ? { op: "replace", path: `/presentation/tracks/${ti}`, value } : { op: "remove", path: `/presentation/tracks/${ti}` }]
    : clipsOut.length ? [{ op: "add", path: "/presentation/tracks/-", value }] : [];
  if (!ops.length) return { ...result, applied: false, revision: fresh.revision };
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: `sound effects: ${counts.click} clicks, ${counts.transition} transitions, ${counts.card} cards` });
  return { ...result, applied: true, revision: r.revision, track: SFX_TRACK };
}

/** Decode a file to float samples (mono by default; channels null keeps its own), streamed into `onSamples` (never held whole in memory). */
export function decodeMono(file, { rate = 48000, onSamples, signal, filters = null, channels = 1 }) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-i", file, "-vn", ...(filters ? ["-af", filters] : []), ...(channels ? ["-ac", String(channels)] : []), "-ar", String(rate), "-f", "f32le", "pipe:1"], { env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    let rest = Buffer.alloc(0), stderr = "";
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = buf.length - (buf.length % 4);
      const copy = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + whole));
      onSamples(copy);
      rest = Buffer.from(buf.subarray(whole));
    });
    child.stderr.on("data", c => { stderr = (stderr + c).slice(-4000); });
    child.on("error", reject);
    child.on("close", code => {
      signal?.removeEventListener("abort", abort);
      code === 0 ? resolve() : reject(new Error(`decoding ${path.basename(file)} failed: ${stderr.trim().slice(-300)}`));
    });
  });
}

/**
 * Scan a file for clicks and clipping, streamed, in its own channels: a mono fold-down would
 * raise in-phase peaks by 3 dB and hide one-sided clipping.
 */
export async function scanFile(file, { rate = 48000, signal } = {}) {
  const probe = await runProcess("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", file], { signal });
  const channels = Number(probe.stdout.trim()) === 1 ? 1 : 2;
  const scanner = new MixScanner(rate);
  await decodeMono(file, { rate, channels, onSamples: s => scanner.push(s, channels), signal });
  return scanner.result();
}

/**
 * Narration measured line by line and matched to -18 LUFS (or `target`) through the `voice` processor: gain,
 * 80 Hz high-pass, presence, de-esser and compression. Gains are held back so no line peaks over -1 dBTP before
 * the master; source recordings that already clipped are reported.
 */
export async function soundVoice(service, StudioError, { project, target = VOICE_LUFS, voice = {}, apply = false, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const assets = new Map(state.assets.assets.map(a => [a.id, a]));
  const measured = new Map();
  const lines = [];
  const ops = [];
  for (const [ti, track] of state.presentation.tracks.entries()) {
    if (track.kind !== "audio" || !SPEECH_ROLES.includes(track.role)) continue;
    for (const [ci, clip] of track.clips.entries()) {
      const a = clip.asset?.startsWith("asset:") ? assets.get(clip.asset.slice(6)) : null;
      if (!a?.media) continue;
      if (!measured.has(a.id)) {
        const file = doc.resolveMedia(a.media);
        const [loud, scan] = await Promise.all([measureLoudness(file), scanFile(file)]);
        measured.set(a.id, { ...loud, clippedRuns: scan.clippedRuns, peakDb: scan.peakDb });
      }
      const m = measured.get(a.id);
      const g = voiceGain(m, { target });
      const effects = [...(clip.effects ?? []).filter(e => e.plugin !== "voice"), { plugin: "voice", params: { ...voice, gainDb: g.gainDb } }];
      ops.push({ op: "replace", path: `/presentation/tracks/${ti}/clips/${ci}/effects`, value: effects });
      lines.push({ clip: clip.id, asset: a.id, integrated: m.integrated, truePeak: m.truePeak, gainDb: g.gainDb, capped: g.capped,
        expected: g.expected ?? null, sourceClipped: m.clippedRuns > 0, clippedRuns: m.clippedRuns });
    }
  }
  const warnings = [
    ...lines.filter(l => l.sourceClipped).map(l => `${l.clip}: the recording of ${l.asset} clipped (${l.clippedRuns} runs at full scale); regenerate or re-record it`),
    ...lines.filter(l => l.capped).map(l => `${l.clip}: held at ${l.expected?.integrated} LUFS so it does not peak over -1 dBTP (peaky recording); the compressor evens it`),
  ];
  if (!apply || !ops.length) return { lines, warnings, target, proposed: !apply };
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: `voice chain on ${lines.length} narration clips` });
  return { lines, warnings, target, applied: true, revision: r.revision };
}

/** Mix click times sorted by what is playing: a sound effect, speech, or neither (the only ones that are faults). */
export function classifyClicks(times, plan) {
  const within = (t, roles, pad) => plan.audio.some(a => roles.includes(a.role) && t >= a.at - pad && t <= a.at + a.duration + pad);
  const out = { sfx: [], speech: [], other: [] };
  for (const t of times) (within(t, ["sfx"], 0.02) ? out.sfx : within(t, SPEECH_ROLES, 0.05) ? out.speech : out.other).push(t);
  return out;
}

/** The document with every bed's ducking set to 0 dB and every duck processor removed (everything else unchanged). */
export function withoutDucking(state) {
  const undo = effects => (effects ?? []).filter(e => e.plugin !== "duck").map(e => (e.plugin === "bed" ? { ...e, params: { ...e.params, duckDb: 0 } } : e));
  const tracks = state.presentation.tracks.map(t => ({ ...t, effects: undo(t.effects), clips: t.clips.map(c => ({ ...c, effects: undo(c.effects) })) }));
  return { ...state, presentation: { ...state.presentation, tracks } };
}

/** RMS (dB per 100 ms) of a plan's music stem, rendered unmastered. */
async function stemRms(plan, { doc, out, exporter, signal }, StudioError) {
  const args = buildFfmpegArgs({ ...plan, audio: plan.audio.filter(a => a.role === "music"), layers: [] }, { mediaPath: rel => doc.resolveMedia(rel), overlayPath: () => "", out, streams: "a", premaster: true, exporter });
  const res = await runProcess("ffmpeg", args, { signal });
  if (res.code !== 0) throw new StudioError("STUDIO_CHECK_FAILED", `rendering the music stem: ${res.stderr.trim().slice(-300)}`);
  const rms = [];
  const per = 800; // 100 ms at 8 kHz
  let acc = 0, n = 0;
  await decodeMono(out, { rate: 8000, signal, onSamples: x => { for (const v of x) { acc += v * v; if (++n === per) { const r = Math.sqrt(acc / n); rms.push(r > 0 ? 20 * Math.log10(r) : -120); acc = 0; n = 0; } } } });
  return rms;
}

/**
 * A render checked by measurement: EBU R128 loudness and true peak, clipping and clicks in the final mix, the
 * music stem rendered alone to measure how far it ducks under speech, and a waveform plot (mix above, bed
 * below) beside the render.
 */
export async function soundCheck(service, StudioError, { project, render, plot = true, signal }) {
  const doc = await service.open(project);
  const renders = await service.renderList({ project });
  const rec = render ? renders.find(r => r.key === render || r.file === render) : renders[0];
  if (!rec) throw new StudioError("STUDIO_NOT_FOUND", "no finished render; run render.start first");
  const state = await doc.state(service.registry);
  const exporter = { ...(rec.exporter ?? {}), ...(rec.settings ?? {}) };
  // the plan as that render drew it: its ducking and motion-blur settings (RenderSettings)
  const plan = applyRenderSettings(compileOrThrow(state, service.registry, rec.format?.id, StudioError), exporter);
  const target = exporter.loudnessLufs ?? -14, tpTarget = exporter.truePeakDb ?? -1;
  const [loudness, scan] = await Promise.all([measureLoudness(rec.path, { signal }), scanFile(rec.path, { signal })]);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-check-"));
  let ducking = null, stem = null, musicScan = null;
  try {
    const music = plan.audio.filter(a => a.role === "music");
    if (music.length) {
      // the bed alone as mixed, and again without ducking: the per-window difference is the ducking depth
      stem = path.join(tmp, "music.wav");
      const wet = await stemRms(plan, { doc, out: stem, exporter, signal }, StudioError);
      musicScan = await scanFile(stem, { signal }); // the bed alone: a click here is the music's own
      const dryPlan = applyRenderSettings(compileOrThrow(withoutDucking(state), service.registry, rec.format?.id, StudioError), exporter);
      const dry = await stemRms(dryPlan, { doc, out: path.join(tmp, "dry.wav"), exporter, signal }, StudioError);
      ducking = duckingDepth(wet, { dry, window: 0.1, speech: speechSpans(plan.audio, BED_DEFAULTS), sections: sectionMarks(plan), duration: plan.duration });
    }
    let plotFile = null;
    if (plot) {
      plotFile = path.join(doc.dir, "renders", `${rec.key}.sound.png`);
      const inputs = ["-i", rec.path, ...(stem ? ["-i", stem] : [])];
      const graph = stem
        ? "[0:a]aformat=channel_layouts=mono,showwavespic=s=1800x260:colors=0x19c3ff:scale=sqrt[a];[1:a]aformat=channel_layouts=mono,showwavespic=s=1800x260:colors=0xf5a623:scale=sqrt[b];[a][b]vstack=inputs=2[v]"
        : "[0:a]aformat=channel_layouts=mono,showwavespic=s=1800x260:colors=0x19c3ff:scale=sqrt[v]";
      const res = await runProcess("ffmpeg", ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", ...inputs, "-filter_complex", graph, "-map", "[v]", "-frames:v", "1", plotFile], { signal });
      if (res.code !== 0) plotFile = null;
    }
    const warnings = [];
    if (!Number.isFinite(loudness.integrated)) warnings.push("the render is silent");
    else if (Math.abs(loudness.integrated - target) > 1) warnings.push(`integrated loudness ${loudness.integrated} LUFS is more than 1 LU from ${target} LUFS`);
    if (Number.isFinite(loudness.truePeak) && loudness.truePeak > tpTarget) warnings.push(`true peak ${loudness.truePeak} dBTP is over ${tpTarget} dBTP`);
    if (scan.clippedRuns > 0) warnings.push(`the mix clips: ${scan.clippedRuns} runs of samples at full scale`);
    // Speech consonants and the sound effects themselves are transients by design: a click there is listed, not a fault.
    const clicks = classifyClicks(scan.clicks, plan);
    if (musicScan?.clicks.length) warnings.push(`the music clicks in ${musicScan.clicks.length} 10 ms frames (first at ${musicScan.clicks.slice(0, 5).join(", ")} s): import it through sound music (de-clicked) or use another track`);
    if (clicks.other.length) warnings.push(`${clicks.other.length} clicking 10 ms frames outside speech and sound effects (first at ${clicks.other.slice(0, 5).join(", ")} s): find the clip there and fade or move its cut`);
    if (ducking?.depthDb !== null && ducking?.depthDb !== undefined && ducking.depthDb < 6) warnings.push(`the bed only goes ${ducking.depthDb} dB down under speech; give it the bed processor (duckDb 10-14)`);
    return {
      render: rec.key, file: rec.path, duration: rec.duration,
      loudness: { integrated: loudness.integrated, truePeak: loudness.truePeak, range: loudness.range, target, truePeakTarget: tpTarget },
      clipping: { runs: scan.clippedRuns, samplePeakDb: scan.peakDb }, clicks: { count: scan.clicks.length, music: musicScan ? musicScan.clicks.slice(0, 50) : null, other: clicks.other.slice(0, 50), inSpeech: clicks.speech.length, onEffects: clicks.sfx.length },
      ducking, plot: plotFile && await stat(plotFile).then(() => plotFile, () => null), warnings, ok: warnings.length === 0,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
