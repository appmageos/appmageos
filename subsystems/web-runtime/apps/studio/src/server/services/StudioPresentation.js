// The presentation layer's operations (brand kit, caption styles, transitions, speed ramps), kept out of
// StudioService so it stays a thin domain boundary. Each function takes the service (documents, registry,
// renderer) and its StudioError class; StudioService exposes them one to one and StudioRpc maps them.
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { compile, CompileError } from "../engine/Compiler.js";
import { resolveTimeline, clipDuration } from "../engine/Timeline.js";
import { HIGHLIGHT_TIMING } from "../engine/Highlights.js";
import { describeKits } from "../engine/BrandKit.js";
import { CAPTION_STYLES, CAPTION_STYLE_IDS, cueReport } from "../engine/CaptionStyles.js";
import { normalizeRamps, rampArgs, remapTake, outputRanges, timeMap } from "../render/SpeedRamp.js";
import { probeMedia } from "../render/MediaProbe.js";

const r3 = v => Math.round(v * 1000) / 1000;

/** Brand kits and the templates that draw with them. */
export function brandKits(service) {
  const templates = service.registry.list("template").filter(t => service.registry.get(t.id).impl.brand).map(t => ({ id: t.id, title: t.title }));
  return {
    kits: describeKits(),
    templates,
    use: "Set document.style.brandKit (default appmageos); override tokens with document.style.brand {colors, fonts, logo: \"asset:<image>\", tagline}. Brand templates: template: \"brand-title\" etc.",
    captionStyles: CAPTION_STYLE_IDS.map(id => ({ id, template: CAPTION_STYLES[id].template, description: CAPTION_STYLES[id].description })),
  };
}

function compileOrThrow(state, registry, formatId, StudioError) {
  try { return compile(state, registry, { formatId }); } catch (err) {
    if (err instanceof CompileError) throw new StudioError("STUDIO_COMPILE_FAILED", err.message, { problems: err.problems });
    throw err;
  }
}

/** The caption cues a style produces for one format, with a readability report; nothing is changed. */
export async function captionsPreview(service, StudioError, { project, style, from, format }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  if (style && !CAPTION_STYLES[style]) throw new StudioError("STUDIO_INVALID_INPUT", `unknown caption style '${style}' (styles: ${CAPTION_STYLE_IDS.join(", ")})`);
  const current = state.presentation.captions ?? {};
  const captions = { ...current, from: from ?? (current.from === "none" ? "narration" : current.from), burnIn: true, ...(style ? { style, template: "captions" } : {}) };
  const trial = { ...state, presentation: { ...state.presentation, captions } };
  const plan = compileOrThrow(trial, service.registry, format, StudioError);
  const cues = plan.layers.filter(l => l.trackId === "captions").map(l => ({ start: l.at, end: r3(l.at + l.duration), text: l.params.text, words: l.params.words?.length ?? 0 }));
  return { format: plan.format, style: captions.style ?? null, template: plan.layers.find(l => l.trackId === "captions")?.template ?? null, cues, report: cueReport(cues) };
}

/** Choose a caption style (and source) for the document: one patch of presentation.captions. */
export async function captionsStyle(service, StudioError, { project, style, from, position, actor, ifRevision }) {
  if (!CAPTION_STYLES[style]) throw new StudioError("STUDIO_INVALID_INPUT", `unknown caption style '${style}' (styles: ${CAPTION_STYLE_IDS.join(", ")})`);
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const current = state.presentation.captions ?? {};
  const value = { ...current, from: from ?? (current.from === "none" ? "narration" : current.from), style, template: "captions", burnIn: true };
  const ops = [{ op: "replace", path: "/presentation/captions", value }];
  if (position) {
    for (const f of state.document.formats) {
      if (!state.presentation.overrides?.[f.id]) ops.push({ op: "add", path: `/presentation/overrides/${f.id}`, value: {} });
      ops.push({ op: "add", path: `/presentation/overrides/${f.id}/captions`, value: { ...(state.presentation.overrides?.[f.id]?.captions ?? {}), position } });
    }
  }
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: `caption style ${style}` });
  const preview = await captionsPreview(service, StudioError, { project });
  return { revision: r.revision, captions: value, ...preview };
}

/**
 * Put a transition on the join into `clip` (its transitionIn), or remove it (`plugin: "none"`), and report
 * where it runs in each format (span, cut, whether it had to be shortened).
 */
export async function transitionSet(service, StudioError, { project, clip: clipId, plugin, params = {}, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  let found = null;
  state.presentation.tracks.forEach((track, ti) => track.clips.forEach((c, ci) => { if (c.id === clipId) found = { track, ti, ci, clip: c }; }));
  if (!found) throw new StudioError("STUDIO_NOT_FOUND", `no clip '${clipId}'`);
  if (found.track.kind !== "video") throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' is not on a video track`);
  const where = `/presentation/tracks/${found.ti}/clips/${found.ci}/transitionIn`;
  let ops;
  if (plugin === "none") {
    if (!found.clip.transitionIn) return { clip: clipId, removed: false, revision: state.revision };
    ops = [{ op: "remove", path: where }];
  } else {
    if (!service.registry.has(plugin) || service.registry.get(plugin).manifest.kind !== "transition") {
      throw new StudioError("STUDIO_INVALID_INPUT", `'${plugin}' is not a transition (transitions: ${service.registry.list("transition").map(p => p.id).join(", ")})`);
    }
    try { service.registry.parseParams(plugin, params); } catch (err) {
      throw new StudioError("STUDIO_INVALID_INPUT", `${plugin} parameters: ${err.issues?.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") ?? err.message}`);
    }
    ops = [{ op: found.clip.transitionIn ? "replace" : "add", path: where, value: { plugin, params } }];
  }
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: plugin === "none" ? `no transition into ${clipId}` : `${plugin} into ${clipId}` });
  const after = await doc.state(service.registry);
  const formats = {};
  for (const f of after.document.formats) {
    try {
      const plan = compile(after, service.registry, { formatId: f.id });
      formats[f.id] = { ok: true, transition: (plan.transitions ?? []).find(t => t.to === clipId) ?? null };
    } catch (err) {
      if (!(err instanceof CompileError)) throw err;
      formats[f.id] = { ok: false, problems: err.problems };
    }
  }
  return { clip: clipId, plugin, revision: r.revision, formats };
}

/** Mark anchors ({mark, offset}) or seconds -> source seconds of the take. */
function rampTime(v, asset, StudioError) {
  if (typeof v === "number") return v;
  const marks = asset.facts?.take?.markList ?? [];
  const hits = marks.filter(m => m.label === v?.mark || `${m.kind}:${m.label}` === v?.mark);
  if (hits.length !== 1) throw new StudioError("STUDIO_INVALID_INPUT", `mark '${v?.mark}' ${hits.length ? "is ambiguous" : "is not in"} take ${asset.id}`);
  return hits[0].v + (v.offset ?? 0);
}

/**
 * Speed up stretches of a video asset with eased ramps: writes a ramped copy as a new derived asset (marks
 * moved, `ramp` marks added), and optionally switches a clip to it (its in/out moved through the same time
 * map) and places a speed badge over each ramp.
 */
export async function speedRamp(service, StudioError, { project, asset: assetId, id, ramps, audio = "mute", clip: clipId, badge = false, actor, signal }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const asset = state.assets.assets.find(a => a.id === assetId);
  if (!asset?.media || asset.kind !== "video") throw new StudioError("STUDIO_INVALID_INPUT", `'${assetId}' is not a video asset of this document`);
  const duration = Number(asset.facts?.duration);
  if (!(duration > 0)) throw new StudioError("STUDIO_INVALID_INPUT", `asset ${assetId} has no measured duration`);
  let normalized;
  try {
    normalized = normalizeRamps(ramps.map(r => ({ from: rampTime(r.from, asset, StudioError), to: rampTime(r.to, asset, StudioError), rate: r.rate, ease: r.ease })), { duration });
  } catch (err) {
    if (err instanceof StudioError) throw err;
    throw new StudioError("STUDIO_INVALID_INPUT", err.message, { problems: err.problems });
  }
  const newId = id ?? `${assetId}-ramped`;
  // The same ramps of the same recording are encoded once: an edit that only switches the clip back to its ramped copy
  // (a label edit, `just showcase edit`, 2026-12-11) reuses it instead of a 40-50 s encode
  const reuse = reusableRamp(state.assets.assets.find(a => a.id === newId), asset, { ramps: normalized, audio });
  if (reuse) {
    const result = { asset: newId, duration: reuse.facts?.duration ?? null, sourceDuration: duration, saved: r3(duration - (reuse.facts?.duration ?? duration)), ranges: reuse.facts.speedRamps.ranges, encodeSeconds: 0, reused: true };
    if (!clipId) return result;
    try { return { ...result, ...(await applyRampToClip(service, StudioError, doc, { clipId, assetId, newId, ramps: normalized, badge, actor })) }; } catch (err) { throw service.mapError(err); }
  }
  const fps = Number(asset.facts?.fps) > 0 ? Math.round(Number(asset.facts.fps)) : state.document.fps;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-ramp-"));
  const started = Date.now();
  try {
    const out = path.join(tmp, "ramped.mp4");
    const args = rampArgs({ input: doc.resolveMedia(asset.media), output: out, ramps: normalized, duration, fps, audio, hasAudio: asset.facts?.hasAudio === true });
    await service.renderer.runFfmpeg(args, { signal });
    const probed = await probeMedia(out);
    const ranges = outputRanges(normalized);
    const facts = { ...probed.facts, sourceName: `${assetId} (speed ramps)`, speedRamps: { source: assetId, sourceSha256: asset.sha256 ?? null, audio, ranges },
      ...(asset.facts?.take ? { take: remapTake(asset.facts.take, normalized) } : {}) };
    const imported = await doc.importMedia(out, {
      id: newId, kind: "video", facts, actor: actor ?? "unknown", registry: service.registry, license: asset.license,
      derivation: { generator: "studio.speed-ramp", inputs: { ramps: normalized, audio }, dependsOn: [assetId] },
    });
    const result = { asset: imported.id, duration: probed.facts?.duration ?? null, sourceDuration: duration, saved: r3(duration - (probed.facts?.duration ?? duration)), ranges, encodeSeconds: r3((Date.now() - started) / 1000) };
    if (!clipId) return result;
    return { ...result, ...(await applyRampToClip(service, StudioError, doc, { clipId, assetId, newId, ramps: normalized, badge, actor })) };
  } catch (err) {
    throw service.mapError(err);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * A ramped copy already in the document that is these ramps of this recording: made by speed-ramp from the same source
 * file (its sha256; a copy from before that was recorded counts while it is not stale) with the same ramps and audio.
 */
export function reusableRamp(existing, source, inputs) {
  if (!existing?.media || existing.derivation?.generator !== "studio.speed-ramp" || existing.stale) return null;
  if (!(existing.derivation.dependsOn ?? []).includes(source.id) || existing.facts?.speedRamps?.source !== source.id) return null;
  const sha = existing.facts.speedRamps.sourceSha256;
  if (sha !== undefined && sha !== (source.sha256 ?? null)) return null;
  return JSON.stringify(existing.derivation.inputs ?? null) === JSON.stringify(inputs) ? existing : null;
}

/**
 * The patch that switches a clip to its ramped copy, and with it each of its sound twins: another clip that plays the
 * same take placed `with` it (at its start, or at one of its marks) and cut either at the same in/out or on marks (a
 * showcase voice scene's `take-voice` copy, which carries the take's sound on the voice track, or a piece of it). A
 * twin left on the unramped take would drift out of sync after the first ramp (2026-12-10). Mark anchors stay (the
 * ramped take's marks moved); seconds move through the time map.
 */
export function rampClipOps(state, { clipId, assetId, newId, map, srcIn = null, srcDuration = null }) {
  const tracks = state.presentation.tracks;
  let main = null;
  tracks.forEach((t, ti) => t.clips.forEach((c, ci) => { if (c.id === clipId) main = { ti, ci, clip: c }; }));
  if (!main) return [];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const twins = [];
  tracks.forEach((t, ti) => t.clips.forEach((c, ci) => {
    if (c.id === clipId || c.asset !== main.clip.asset || c.with?.clip !== clipId) return;
    const placed = c.with.mark !== undefined || !c.with.offset;
    const cut = (same(c.in, main.clip.in) && same(c.out, main.clip.out) && same(c.duration, main.clip.duration))
      || (typeof c.in === "object" && c.in !== null && typeof c.out === "object" && c.out !== null);
    if (placed && cut) twins.push({ ti, ci, clip: c });
  }));
  const ops = [];
  ops.dropped = [];
  for (const { ti, ci, clip } of [main, ...twins]) {
    const base = `/presentation/tracks/${ti}/clips/${ci}`;
    ops.push({ op: "replace", path: `${base}/asset`, value: `asset:${newId}` });
    for (const field of ["in", "out"]) if (typeof clip[field] === "number") ops.push({ op: "replace", path: `${base}/${field}`, value: r3(map(clip[field])) });
    if (typeof clip.duration === "number") {
      const rin = typeof clip.in === "number" ? clip.in : 0;
      ops.push({ op: "replace", path: `${base}/duration`, value: r3(map(rin + clip.duration) - map(rin)) });
    }
    // Times in the clip's own seconds (highlight marks, redaction windows, camera keys, keyframes) move with the
    // ramp too: left alone, a highlight drifted past the shortened clip and refused the film's plan, and a redaction
    // would have covered the wrong seconds (b0b on a test laptop, 2026-12-11)
    const rin = typeof clip.in === "number" ? clip.in : srcIn ?? 0;
    const at = t => (typeof t === "number" ? r3(Math.max(0, map(rin + t) - map(rin))) : t);
    const ends = typeof clip.duration === "number" ? r3(map(rin + clip.duration) - map(rin)) : clip.id === clipId && typeof srcDuration === "number" ? r3(map(rin + srcDuration) - map(rin)) : null;
    const timed = list => list.map(k => (typeof k?.t === "number" ? { ...k, t: at(k.t) } : k));
    const spans = list => list.map(x => ({ ...x, ...(typeof x.from === "number" ? { from: at(x.from) } : {}), ...(typeof x.to === "number" ? { to: at(x.to) } : {}) }));
    if (Array.isArray(clip.effects) && clip.effects.some(e => e.plugin === "highlight" || e.plugin === "redact")) {
      const effects = clip.effects.map(e => {
        // a highlight starts where its moment moved to and keeps its reading time (a 2.4 s mark inside a 4x ramp
        // became 0.6 s, under Studio's 0.8 s minimum: b6 on a test laptop, 2026-12-11); a redaction covers its whole span
        if (e.plugin === "highlight" && Array.isArray(e.params?.marks)) return { ...e, params: { ...e.params, marks: e.params.marks.map(m => {
          if (typeof m.from !== "number") return m;
          const from = at(m.from);
          return { ...m, from, ...(typeof m.to === "number" ? { to: r3(from + (m.to - m.from)) } : {}) };
        }).filter(m => {
          // A mark that no longer has its reading time before the ramped clip ends is left out, said, not left to
          // refuse the whole timeline (s09d c-ask, 2026-12-11: "highlight at 6.96 s starts after the clip ends (6.5 s)")
          if (typeof m.from !== "number" || !(ends > 0) || m.from <= ends - HIGHLIGHT_TIMING.minDuration) return true;
          ops.dropped.push(`clip ${clip.id}: highlight ${m.tag ?? m.style ?? ""} at ${m.from} s is past the ramped clip's end (${ends} s); left out`);
          return false;
        }) } };
        if (e.plugin === "redact" && Array.isArray(e.params?.regions)) return { ...e, params: { ...e.params, regions: spans(e.params.regions) } };
        return e;
      // an effect left with nothing to draw goes too: `marks: []` fails the schema and refused the whole ramp
      // (s09d c-ask on a test laptop, 2026-12-11: its only mark was past the ramped clip's end)
      }).filter(e => !(e.plugin === "highlight" && Array.isArray(e.params?.marks) && !e.params.marks.length)
        && !(e.plugin === "redact" && Array.isArray(e.params?.regions) && !e.params.regions.length));
      ops.push({ op: "replace", path: `${base}/effects`, value: effects });
    }
    for (const field of ["camera", "keyframes"]) if (Array.isArray(clip[field]) && clip[field].length) ops.push({ op: "replace", path: `${base}/${field}`, value: timed(clip[field]) });
    // where the clip's sound is speech ([from, to] on the take's own clock): onto the ramped copy's clock, or the
    // bed ducked under the wrong seconds and a check reading it heard a ramped clip talk to its end (b0b, s07 on the
    // host, 2026-12-11)
    if (Array.isArray(clip.speech) && clip.speech.length) ops.push({ op: "replace", path: `${base}/speech`, value: clip.speech.map(([a, b]) => [r3(map(a)), r3(map(b))]) });
  }
  return ops;
}

async function applyRampToClip(service, StudioError, doc, { clipId, assetId, newId, ramps, badge, actor }) {
  const state = await doc.state(service.registry);
  const { state: resolved } = resolveTimeline(state, service.registry);
  let found = null;
  state.presentation.tracks.forEach((track, ti) => track.clips.forEach((c, ci) => { if (c.id === clipId) found = { ti, ci, clip: c }; }));
  if (!found) throw new StudioError("STUDIO_NOT_FOUND", `no clip '${clipId}'`);
  if (found.clip.asset !== `asset:${assetId}`) throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' does not use asset ${assetId}`);
  const { map } = timeMap(ramps);
  const placed0 = resolved.presentation.tracks[found.ti].clips[found.ci];
  let srcDuration = null;
  try { srcDuration = clipDuration(placed0, state.assets.assets.find(a => a.id === assetId), service.registry, []); } catch { srcDuration = null; }
  const ops = rampClipOps(state, { clipId, assetId, newId, map, srcIn: placed0.in ?? 0, srcDuration });
  const badges = [];
  if (badge) {
    const placed = resolved.presentation.tracks[found.ti].clips[found.ci];
    const asset = state.assets.assets.find(a => a.id === assetId);
    const srcIn = placed.in ?? 0;
    const srcDuration = clipDuration(placed, asset, service.registry, []);
    const outIn = map(srcIn);
    for (const [i, r] of ramps.entries()) {
      const s = Math.max(map(r.from), outIn), e = Math.min(map(r.to), map(srcIn + srcDuration));
      if (e - s < 0.5) continue;
      badges.push({ id: `${clipId}-ramp-${i + 1}`, template: "speed-badge", with: { clip: clipId, offset: r3(s - outIn) }, duration: r3(e - s), params: { rate: r.rate } });
    }
    if (badges.length) {
      const ti = state.presentation.tracks.findIndex(t => t.id === "speed-badges");
      const kept = ti >= 0 ? state.presentation.tracks[ti].clips.filter(c => !c.id.startsWith(`${clipId}-ramp-`)) : [];
      const track = { id: "speed-badges", kind: "composition", role: "overlay", clips: [...kept, ...badges] };
      ops.push(ti >= 0 ? { op: "replace", path: `/presentation/tracks/${ti}`, value: track } : { op: "add", path: "/presentation/tracks/-", value: track });
    }
  }
  const r = await doc.patch(ops, { actor: actor ?? "unknown", registry: service.registry, note: `speed ramps on ${clipId}` });
  return { clip: clipId, applied: true, badges: badges.map(b => b.id), revision: r.revision, ...(ops.dropped.length ? { warnings: ops.dropped } : {}) };
}
