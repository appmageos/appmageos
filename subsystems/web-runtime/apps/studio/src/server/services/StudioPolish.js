// Screen-recording polish operations of StudioService: the synthetic cursor (a composition clip drawn from the
// take's pointer/click log) and click-driven auto-zoom (camera keys on the clip, with motion blur). Each proposes
// by default and writes with `apply`; everything it writes is ordinary document state (a composition asset and
// clip, camera keys, a motion-blur effect, settings in the clip's params), so it is edited, undone and reviewed
// like any other change.
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolveTimeline, clipDuration } from "../engine/Timeline.js";
import { buildCursorTrack } from "../render/CursorTrack.js";
import { planAutoZoom } from "../render/AutoZoom.js";
import { cursorCompositionHtml, CURSOR_STYLE_DEFAULTS } from "../render/CursorOverlay.js";
import { MOTION_BLUR_DEFAULTS } from "../render/MotionBlur.js";
import { runProcess } from "../render/MediaProbe.js";
import { readGrayFrames, changeBoxes, novelChanges, stillStretches } from "../render/FrameActivity.js";
import { followActivity, holds } from "../engine/CameraFollow.js";
import { windowStates, cameraAt } from "../engine/CameraPlanner.js";

const CURSOR_TRACK_ID = "cursor";
const EVENT_TYPES = ["pointer", "button", "key", "window", "windows", "director"];
const r3 = v => Math.round(v * 1000) / 1000;

/** The focused (else the first visible) window at video time v, as fractions of the output; null when none. */
function windowRegion(events, v, output) {
  let state = null;
  for (const s of windowStates(events)) { if (s.v <= v + 1e-6) state = s; else break; }
  const views = state ? [...state.views.values()].filter(w => w.mapped !== false && !w.minimized && w.width > 0 && w.height > 0) : [];
  const w = views.find(x => x.id === state.focused) ?? views[0];
  if (!w) return null;
  const x0 = Math.max(0, (w.x - output.x) / output.width), y0 = Math.max(0, (w.y - output.y) / output.height);
  const x1 = Math.min(1, (w.x + w.width - output.x) / output.width), y1 = Math.min(1, (w.y + w.height - output.y) / output.height);
  return x1 - x0 > 0.02 && y1 - y0 > 0.02 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/**
 * When a close-up should keep the action in frame (CameraFollow): typing (key presses, scripted `type` steps) and
 * zoom-hint close-ups (a hint with data.follow false keeps its rectangle exactly), in clip seconds.
 */
export function followSpans({ events, clipIn = 0, duration, output, typing = null }) {
  const spans = [...(typing ?? buildCursorTrack({ events, clipIn, duration, output }).typing)];
  for (const e of events) {
    if (e.type !== "director" || e.kind !== "zoom-hint" || !e.data?.rect || e.data.follow === false) continue;
    const from = e.v - clipIn, to = from + (Number(e.data.hold) || 2.5);
    if (to > 0 && from < duration) spans.push({ from: r3(Math.max(0, from)), to: r3(Math.min(duration, to)) });
  }
  return spans.sort((a, b) => a.from - b.from);
}

/**
 * Re-frames held close-ups that overlap `spans` so what changes on screen (typed text running on past the shot)
 * stays in frame: the take's frames are read in the followed window's region while each close-up holds, and the
 * keys are adjusted by CameraFollow.followActivity. Returns {keys, follows, problems}; a take whose video cannot be
 * read keeps its keys and says why.
 */
export async function followTyping(doc, { asset, output, events, clipIn = 0, duration, keys, spans, run = runProcess }) {
  const overlaps = h => spans.some(s => s.from < h.to && s.to > h.from);
  const prevT = h => (h.i > 0 ? keys[h.i - 1].t : h.from);
  const todo = holds(keys, duration).map(h => ({ ...h, from: prevT(h) })).filter(overlaps);
  if (!todo.length || !asset?.media) return { keys, follows: [], problems: [] };
  const file = doc.resolveMedia(asset.media);
  const samples = [], problems = [];
  for (const h of todo) {
    const region = windowRegion(events, clipIn + (h.from + h.to) / 2, output) ?? { x: 0, y: 0, w: 1, h: 1 };
    try {
      const frames = await readGrayFrames({ file, from: clipIn + h.from, duration: h.to - h.from, region, source: output, width: 640, fps: 6, run });
      samples.push(...changeBoxes(frames, { t0: h.from, region }));
    } catch (err) {
      problems.push(`could not read the take to follow the action at ${r3(h.from)}-${r3(h.to)} s: ${err.message}`);
    }
  }
  const r = followActivity({ keys, duration, samples, spans, aspect: output.width / output.height });
  return { keys: r.keys, follows: r.follows, problems: [...problems, ...r.problems] };
}

/**
 * Review: every frozen stretch long enough to be a finding (`minWarn`) that lies on a take clip is looked at again
 * (recheckFreeze); stretches where the take shows typing or other new content are dropped or shortened. Returns
 * {freeze, notes}; a stretch that cannot be re-read stays as measured.
 */
export async function recheckFreezes(service, doc, state, plan, freezes, { duration, minWarn = 2.5, run = runProcess } = {}) {
  const out = [], notes = [];
  for (const f of freezes) {
    const e = f.e ?? duration, mid = (f.s + e) / 2;
    const layer = plan.layers.filter(l => l.type === "media" && !l.transitionOf && mid >= l.at && mid < l.at + l.duration).at(-1);
    const asset = layer ? state.assets.assets.find(a => a.media === layer.media) : null;
    const take = asset?.facts?.take;
    if (e - f.s < minWarn || !take?.events || !take.outputs?.length || layer.stage) { out.push(f); continue; }
    const src = String(take.source ?? "screen");
    const output = src.startsWith("screen:") ? take.outputs.find(o => o.name === src.slice(7)) ?? take.outputs[0] : take.outputs[0];
    const span = { s: Math.max(f.s, layer.at), e: Math.min(e, layer.at + layer.duration) };
    try {
      const events = await service.readTakeEvents(doc, take, { types: ["windows", "window"] });
      const still = await recheckFreeze(doc, { layer, asset, output, events, freeze: span, run });
      if (!still) { out.push(f); continue; }
      if (f.s < span.s) out.push({ s: f.s, e: span.s });
      out.push(...still);
      if (e > span.e) out.push({ s: span.e, e: f.e });
      if (still.reduce((n, x) => n + x.e - x.s, 0) < span.e - span.s - 0.05) notes.push(`${r3(span.s)}-${r3(span.e)} s in ${layer.clipId}: the take changes there at a finer scale (typing); ${still.length ? "only the still parts are reported" : "not frozen"}`);
    } catch (err) {
      out.push(f);
      notes.push(`could not re-check the still picture at ${r3(f.s)} s in ${layer.clipId}: ${err.message}`);
    }
  }
  return { freeze: out, notes };
}

/**
 * Review's second look at a frozen stretch inside a take clip. The whole-frame detector (320 px) cannot see a few
 * characters being typed, so the stretch is read again from the take at a finer scale, in the region of the window
 * the viewer is looking at (inside the camera's view; the panel clock and meters are outside it), and only the parts
 * where nothing new appears stay frozen. A real freeze (a hung app, a stuck loading screen) shows nothing new and is
 * kept; a blinking caret is not "new" (FrameActivity.novelChanges). Returns the stretches still frozen, in render time,
 * or null when the clip is not a readable take (the finding then stands as measured).
 */
export async function recheckFreeze(doc, { layer, asset, output, events, freeze, minFreeze = 1.5, run = runProcess }) {
  if (!asset?.media || !output?.width) return null;
  const from = layer.in + (freeze.s - layer.at), to = layer.in + (freeze.e - layer.at);
  if (!(to > from)) return null;
  const mid = (freeze.s + freeze.e) / 2 - layer.at;
  const cam = cameraAt(layer.motion?.camera ?? [], mid);
  const half = 0.5 / Math.max(1, cam.zoom ?? 1);
  const view = { x0: Math.max(0, (cam.x ?? 0.5) - half), y0: Math.max(0, (cam.y ?? 0.5) - half), x1: Math.min(1, (cam.x ?? 0.5) + half), y1: Math.min(1, (cam.y ?? 0.5) + half) };
  const win = windowRegion(events, (from + to) / 2, output);
  const r = win ? { x0: Math.max(view.x0, win.x), y0: Math.max(view.y0, win.y), x1: Math.min(view.x1, win.x + win.w), y1: Math.min(view.y1, win.y + win.h) } : view;
  const region = r.x1 - r.x0 > 0.02 && r.y1 - r.y0 > 0.02 ? { x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 } : { x: view.x0, y: view.y0, w: view.x1 - view.x0, h: view.y1 - view.y0 };
  const frames = await readGrayFrames({ file: doc.resolveMedia(asset.media), from, duration: to - from, region, source: output, width: 960, fps: 5, run });
  const changes = novelChanges(frames, { t0: freeze.s });
  return stillStretches(freeze.s, freeze.e, changes, { minFreeze });
}

/** The clip, its take and the recorded output geometry, or a StudioError. */
async function takeClip(service, project, clipId, StudioError) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const { state: resolved, problems: timelineProblems } = resolveTimeline(state, service.registry);
  let found = null;
  resolved.presentation.tracks.forEach((track, ti) => track.clips.forEach((c, ci) => { if (c.id === clipId) found = { track, ti, ci, clip: c }; }));
  if (!found) throw new StudioError("STUDIO_NOT_FOUND", `no clip '${clipId}'`);
  if (found.track.kind !== "video") throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' is not on a video track`);
  const asset = state.assets.assets.find(a => `asset:${a.id}` === found.clip.asset);
  const take = asset?.facts?.take;
  if (!take?.events) throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' does not use a capture take (asset ${found.clip.asset})`);
  const notes = timelineProblems.filter(p => p.startsWith(`clip ${clipId}:`));
  let outputs = take.outputs;
  if (!outputs?.length) {
    outputs = await (await service.appServer?.getService?.("CaptureService"))?.outputs?.();
    if (!outputs?.length) throw new StudioError("STUDIO_INVALID_INPUT", "the take recorded no output geometry and the current outputs are unavailable");
    notes.push("this take recorded no output geometry; using the outputs measured now (same machine assumed)");
  }
  const source = String(take.source ?? "screen");
  const output = source.startsWith("screen:") ? outputs.find(o => o.name === source.slice(7)) ?? outputs[0] : outputs[0];
  const duration = clipDuration(found.clip, asset, service.registry, notes);
  const events = await service.readTakeEvents(doc, take, { types: EVENT_TYPES });
  return { doc, state, found, asset, output, duration, events, notes };
}

const clipPath = (found, rest = "") => `/presentation/tracks/${found.ti}/clips/${found.ci}${rest}`;

/**
 * Builds (and with `apply` writes) the synthetic cursor of a clip: asset `<clip>-cursor` (an HTML composition with
 * the smoothed track) placed with the clip on the `cursor` composition track. `remove` takes it out again.
 */
export async function cursorTrack(service, StudioError, { project, clip: clipId, smoothing, travel, style = {}, marks, only, show, apply = false, remove = false, actor = "unknown" }) {
  const ctx = await takeClip(service, project, clipId, StudioError);
  const { doc, state, found, asset, output, duration, events, notes } = ctx;
  const overlayId = `${clipId}-cursor`;
  if (remove) return removeCursor(service, doc, state, found, overlayId, actor);
  const saved = found.clip.params?.cursor ?? {};
  // given marks, `only` and `show` are kept in the clip's params.cursor (a plan the edit itself may carry), so a redraw
  // (a new camera, auto-zoom) draws the same cursor; what the call gives wins
  const plan = { marks: marks ?? saved.marks, only: only ?? saved.only, show: show ?? saved.show };
  const track = buildCursorTrack({ events, clipIn: found.clip.in ?? 0, duration, output, ...(smoothing ? { smoothing } : {}), ...(travel ? { travel } : {}),
    ...(plan.marks?.length ? { marks: plan.marks } : {}), ...(plan.only ? { only: plan.only } : {}), ...(plan.show ? { show: plan.show } : {}) });
  const blur = (found.clip.effects ?? []).find(e => e.plugin === "motion-blur")?.params;
  const used = { ...CURSOR_STYLE_DEFAULTS, ...(blur ? { samples: blur.samples ?? MOTION_BLUR_DEFAULTS.samples, shutter: blur.shutter ?? MOTION_BLUR_DEFAULTS.shutter } : {}),
    ...saved.style, ...style };
  const summary = {
    clip: clipId, take: asset.id, mode: track.mode, output: { name: output.name, width: output.width, height: output.height },
    clicks: track.clicks.length, typing: track.typing.length, samples: track.x.length, style: used,
    ...(plan.marks?.length ? { given: plan.marks.length } : {}), ...(plan.only ? { only: plan.only } : {}), ...(track.visible ? { visible: track.visible } : {}),
    problems: [...notes, ...track.problems, ...(track.mode === "static" ? ["no pointer movement or cursor marks in this clip: the cursor stays where the pointer was (record with a shot list, or move the real pointer)"] : [])],
  };
  if (!apply || track.mode === "none") return { ...summary, applied: false };

  const html = cursorCompositionHtml({ track, camera: found.clip.camera ?? [], output, style: used,
    layout: { box: found.clip.transform?.box, fit: found.clip.fit ?? "contain", focus: found.clip.focus } });
  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-cursor-"));
  try {
    const file = path.join(tmp, `${overlayId}.html`);
    await writeFile(file, html);
    await doc.importMedia(file, {
      id: overlayId, kind: "composition", actor, registry: service.registry, facts: { cursor: { mode: track.mode, clicks: track.clicks.length } },
      license: { id: "own-capture", attribution: null, source: "Studio cursor track" },
      derivation: { generator: "studio.cursor", inputs: { clip: clipId, clipIn: found.clip.in ?? 0, duration, style: used,
        ...(plan.marks?.length ? { marks: plan.marks } : {}), ...(plan.only ? { only: plan.only } : {}), ...(plan.show ? { show: plan.show } : {}) }, dependsOn: [asset.id] },
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  // The composition clip rides with the video clip, on a track drawn just above it.
  const fresh = await doc.state(service.registry);
  const ops = [];
  const cursorClip = { id: overlayId, asset: `asset:${overlayId}`, with: { clip: clipId }, duration, params: {} };
  const tracks = fresh.presentation.tracks;
  let ti = tracks.findIndex(t => t.id === CURSOR_TRACK_ID);
  if (ti < 0) {
    ops.push({ op: "add", path: `/presentation/tracks/${found.ti + 1}`, value: { id: CURSOR_TRACK_ID, kind: "composition", role: "overlay", clips: [cursorClip] } });
  } else {
    const ci = tracks[ti].clips.findIndex(c => c.id === overlayId);
    ops.push(ci >= 0 ? { op: "replace", path: `/presentation/tracks/${ti}/clips/${ci}`, value: cursorClip } : { op: "add", path: `/presentation/tracks/${ti}/clips/-`, value: cursorClip });
  }
  const clipNow = tracks[found.ti].clips[found.ci];
  const kept = Object.fromEntries(Object.entries(plan).filter(([, v]) => v !== undefined && v !== null));
  ops.push({ op: "add", path: clipPath(found, "/params"), value: { ...(clipNow.params ?? {}), cursor: { ...kept, asset: overlayId, style: { ...saved.style, ...style } } } });
  // the video clip's own path comes first: adding the cursor track after it does not move it
  const r = await doc.patch(ops, { actor, registry: service.registry, note: `cursor for ${clipId}` });
  return { ...summary, applied: true, asset: overlayId, track: CURSOR_TRACK_ID, revision: r.revision };
}

async function removeCursor(service, doc, state, found, overlayId, actor) {
  const ops = [];
  state.presentation.tracks.forEach((t, ti) => t.clips.forEach((c, ci) => { if (c.id === overlayId) ops.push({ op: "remove", path: `/presentation/tracks/${ti}/clips/${ci}` }); }));
  const params = { ...(state.presentation.tracks[found.ti].clips[found.ci].params ?? {}) };
  if (params.cursor) { delete params.cursor; ops.push({ op: "add", path: clipPath(found, "/params"), value: params }); }
  const ai = state.assets.assets.findIndex(a => a.id === overlayId);
  if (ai >= 0) ops.push({ op: "remove", path: `/assets/assets/${ai}` });
  if (!ops.length) return { clip: found.clip.id, removed: false };
  const r = await doc.patch(ops, { actor, registry: service.registry, note: `remove cursor of ${found.clip.id}` });
  return { clip: found.clip.id, removed: true, revision: r.revision };
}

/**
 * Proposes (and with `apply` writes) auto-zoom camera keys for a clip from its clicks and typing. Settings, including
 * `off` ranges, are kept in the clip's params so a re-run keeps them; `motionBlur` adds (or with false removes) the
 * motion-blur effect. A clip with a synthetic cursor gets its cursor redrawn through the new camera.
 */
export async function autoZoom(service, StudioError, { project, clip: clipId, zoom, maxZoom, off, linger, transition, motionBlur, apply = false, actor = "unknown" }) {
  const { doc, state, found, asset, output, duration, events, notes } = await takeClip(service, project, clipId, StudioError);
  const saved = found.clip.params?.autoZoom ?? {};
  const settings = Object.fromEntries(Object.entries({ ...saved, zoom, maxZoom, off, linger, transition }).filter(([, v]) => v !== undefined));
  const track = buildCursorTrack({ events, clipIn: found.clip.in ?? 0, duration, output });
  const plan = planAutoZoom({ track, duration, ...settings });
  // Typing close-ups keep the text in frame as the line grows (CameraFollow).
  const followed = await followTyping(doc, { asset, output, events, clipIn: found.clip.in ?? 0, duration, keys: plan.keys, spans: track.typing, run: runProcess });
  plan.keys = followed.keys;
  const result = { clip: clipId, take: asset.id, cursor: track.mode, settings, keys: plan.keys, segments: plan.segments, ...(followed.follows.length ? { follows: followed.follows } : {}),
    problems: [...notes, ...track.problems, ...plan.problems, ...followed.problems] };
  if (!apply) return { ...result, applied: false };

  const raw = state.presentation.tracks[found.ti].clips[found.ci];
  const ops = [{ op: "add", path: clipPath(found, "/params"), value: { ...(raw.params ?? {}), autoZoom: settings } }];
  ops.push(plan.keys.length ? { op: "add", path: clipPath(found, "/camera"), value: plan.keys } : (raw.camera ? { op: "remove", path: clipPath(found, "/camera") } : null));
  const effects = (raw.effects ?? []).filter(e => e.plugin !== "motion-blur");
  const existing = (raw.effects ?? []).find(e => e.plugin === "motion-blur");
  if (motionBlur === false) ops.push({ op: "add", path: clipPath(found, "/effects"), value: effects });
  else if (motionBlur || !existing) {
    const params = { ...MOTION_BLUR_DEFAULTS, ...(existing?.params ?? {}), ...(typeof motionBlur === "object" ? motionBlur : {}) };
    ops.push({ op: "add", path: clipPath(found, "/effects"), value: [...effects, { plugin: "motion-blur", params }] });
  }
  const r = await doc.patch(ops.filter(Boolean), { actor, registry: service.registry, note: `auto-zoom for ${clipId}` });
  let cursor = null;
  if (raw.params?.cursor) cursor = await cursorTrack(service, StudioError, { project, clip: clipId, apply: true, actor });
  return { ...result, applied: true, revision: cursor?.revision ?? r.revision, ...(cursor ? { cursorRedrawn: cursor.asset } : {}) };
}
