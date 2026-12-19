// Track regions (engine spec "Track regions"): one model for "from here to there, this track is
// different". A region names a track kind (or one track), a range on the timeline, and either `off` or `set` (the
// kind's own overridable parameters, declared once below). The compiler applies regions once, generically, after
// every clip has its place:
//   - visual kinds off  -> the covered layers get `off: [[s, e]]` gaps (the render's enable gate and the preview's
//                          visibility both skip them; the picture's own time does not move)
//   - audio kinds level/off -> the covered audio entries get gain terms (raised-cosine, like the bed's), applied as a
//                          volume filter in the render and as the same envelope in the live mix
//   - music duck        -> the bed's duck depth inside the region
//   - music asset       -> the bed is silent in the region and the region's asset plays there as a bed
//   - template params   -> merged into the params of the covered overlay layers (caption plate and position,
//                          highlight style, Spark position) before their pages are made
// The default (the track's own settings) applies outside every region. Later regions win where they overlap.
import { z } from "@appmage/app-sdk/server";
import { recolorHighlightLayer } from "./Highlights.js";

const r3 = v => Math.round(v * 1000) / 1000;
const db = z.number().min(-60).max(12);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** Every kind and what a region may set for it (validated with this schema). `audio` kinds take gain terms. */
export const REGION_KINDS = Object.freeze({
  music: { audio: true, set: z.object({ level: db.optional(), duck: z.number().min(0).max(40).optional(), fade: z.number().min(0.01).max(8).optional(), asset: z.string().regex(/^asset:/).optional() }).strict() },
  narration: { audio: true, set: z.object({ level: db.optional(), fade: z.number().min(0.01).max(8).optional() }).strict() },
  sfx: { audio: true, set: z.object({ level: db.optional(), fade: z.number().min(0.01).max(8).optional() }).strict() },
  captions: { set: z.object({ plate: z.enum(["none", "soft", "solid"]).optional(), position: z.enum(["bottom", "upper-third"]).optional() }).strict() },
  // palette / chapterAccent feed Highlights.resolveHighlightPalette (claude-chapters), which keeps role colours apart
  highlights: { set: z.object({ style: z.string().min(1).max(40).optional(), chapterAccent: hex.optional(),
    palette: z.object({ input: hex.optional(), result: hex.optional(), approval: hex.optional() }).strict().optional() }).strict() },
  spark: { set: z.object({ position: z.string().min(1).max(40).optional() }).strict() },
  cursor: { set: z.object({}).strict() },
  overlays: { set: z.object({}).strict() },
  video: { set: z.object({}).strict() },
});
export const REGION_KIND_IDS = Object.keys(REGION_KINDS);
export const REGION_FADE = 0.4;      // s: the default ramp at a region's edges (audio)
const OFF_DB = -60;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const Bound = z.union([
  z.object({ at: z.number().finite().nonnegative() }).strict(),
  z.object({ scene: id }).strict(),
  z.object({ clip: id, edge: z.enum(["start", "end"]).optional(), offset: z.number().finite().default(0) }).strict(),
]);
export const RegionSchema = z.object({
  id,
  kind: z.enum(REGION_KIND_IDS).optional(),
  track: id.optional(),
  from: Bound,
  to: Bound,
  off: z.boolean().optional(),
  set: z.record(z.unknown()).optional(),
  note: z.string().max(300).optional(),
}).strict().superRefine((r, ctx) => {
  if (!r.kind === !r.track) ctx.addIssue({ code: "custom", message: "a region names exactly one of kind or track" });
  if (!r.off && !(r.set && Object.keys(r.set).length)) ctx.addIssue({ code: "custom", message: "a region is off or sets something" });
  if (r.kind && r.set) {
    const p = REGION_KINDS[r.kind].set.safeParse(r.set);
    if (!p.success) ctx.addIssue({ code: "custom", message: `${r.kind} regions can set ${Object.keys(REGION_KINDS[r.kind].set.shape).join(", ") || "nothing (only off)"}: ${p.error.issues.map(i => i.message).join("; ")}` });
  }
});

/** The kind of a compiled layer (plan.layers) or audio entry (plan.audio). */
export function kindOf(item) {
  if (item.role !== undefined && item.type === undefined) {
    if (item.role === "narration" || item.role === "dialogue") return "narration";
    if (item.role === "music" || item.music) return "music";
    return "sfx";
  }
  if (item.trackId === "captions" || /^caption-/.test(item.template ?? "")) return "captions";
  if (item.type === "media") return "video";
  if (item.template === "spark") return "spark";
  if (item.template === "highlight-mark" || /~highlight/.test(item.clipId ?? "")) return "highlights";
  if (item.trackId === "cursor" || /cursor/.test(item.template ?? "") || /cursor/.test(item.composition ?? "")) return "cursor";
  return "overlays";
}

/** A bound in timeline seconds, from the compiled plan (scenes, and each clip's compiled place). */
function boundTime(b, side, plan, places, problems, regionId) {
  if (b.at !== undefined) return b.at;
  if (b.scene !== undefined) {
    const i = plan.scenes.findIndex(s => s.id === b.scene);
    if (i < 0) { problems.push(`region ${regionId}: unknown scene ${b.scene}`); return null; }
    return side === "from" ? plan.scenes[i].start : (plan.scenes[i + 1]?.start ?? plan.duration);
  }
  const p = places.get(b.clip);
  if (!p) { problems.push(`region ${regionId}: unknown clip ${b.clip}`); return null; }
  const edge = b.edge ?? (side === "from" ? "start" : "end");
  return (edge === "start" ? p.at : p.at + p.duration) + (b.offset ?? 0);
}

/** Regions with their bounds in seconds: [{...region, s, e}], dropping (with a problem) the ones that do not resolve. */
export function resolveRegions(regions, plan, problems = []) {
  const places = new Map([...plan.layers, ...plan.audio].map(x => [x.clipId, x]));
  const out = [];
  for (const r of regions ?? []) {
    const s = boundTime(r.from, "from", plan, places, problems, r.id), e = boundTime(r.to, "to", plan, places, problems, r.id);
    if (s === null || e === null) continue;
    if (!(e > s)) { problems.push(`region ${r.id}: ends (${r3(e)} s) at or before it starts (${r3(s)} s)`); continue; }
    out.push({ ...r, s: r3(Math.max(0, s)), e: r3(Math.min(plan.duration, e)) });
  }
  return out;
}

const covers = (r, item, trackKinds) => (r.track ? item.trackId === r.track : kindOf(item) === r.kind || trackKinds.get(item.trackId) === r.kind);

/**
 * The legacy per-scene bed setting (presentation.scenes[].music) as music regions: the same level and ease. The
 * compiler reads both forms; `migrateRegions` rewrites a document to this one.
 */
export function sceneMusicRegions(scenes = []) {
  const level = { mute: -60, duck: -12 };
  return scenes.filter(s => s.music).map(s => {
    const m = typeof s.music === "string" ? { level: level[s.music], fade: 0.6 } : { level: s.music.db, fade: s.music.fade ?? 0.6 };
    return { id: `scene-music-${s.id}`, kind: "music", from: { scene: s.id }, to: { scene: s.id }, set: m };
  });
}

/** A document's state with presentation.scenes[].music moved into presentation.regions (idempotent). */
export function migrateRegions(state) {
  const p = state.presentation;
  const moved = sceneMusicRegions(p.scenes ?? []);
  if (!moved.length) return { state, moved: 0 };
  const ids = new Set((p.regions ?? []).map(r => r.id));
  return {
    state: { ...state, presentation: { ...p, scenes: p.scenes.map(({ music, ...s }) => s), regions: [...moved.filter(r => !ids.has(r.id)), ...(p.regions ?? [])] } },
    moved: moved.length,
  };
}

/**
 * Apply the document's regions to a compiled plan (in place). `state` gives each track's role (a track named by its
 * kind), `registry` re-validates template params. Returns {regions (resolved, for the plan and the timeline), problems}.
 */
export function applyRegions(plan, state, registry, { assets = new Map(), problems = [] } = {}) {
  const pres = state.presentation;
  const all = [...sceneMusicRegions(plan.scenes.map(s => ({ ...s, music: s.music }))), ...(pres.regions ?? [])];
  const regions = resolveRegions(all, plan, problems);
  if (!regions.length) return { regions: [], problems };
  const trackKinds = new Map((pres.tracks ?? []).map(t => [t.id, t.role === "music" ? "music" : t.role === "narration" || t.role === "dialogue" ? "narration" : t.role === "sfx" || t.role === "ambient" ? "sfx" : null]));
  for (const r of regions) {
    const kind = r.kind ?? (pres.tracks.find(t => t.id === r.track) ? kindOf({ ...([...plan.layers, ...plan.audio].find(x => x.trackId === r.track) ?? {}) }) : null);
    const spec = REGION_KINDS[kind];
    if (!spec) { problems.push(`region ${r.id}: no track ${r.track}`); continue; }
    const set = r.set ?? {};
    if (spec.audio) {
      const fade = set.fade ?? REGION_FADE;
      for (const a of plan.audio) {
        if (!covers(r, a, trackKinds) || a.at >= r.e || a.at + a.duration <= r.s) continue;
        const level = r.off || set.asset ? OFF_DB : set.level;
        if (level !== undefined && level !== 0) (a.regionGain ??= []).push({ kind: "region", region: r.id, db: level, s: r3(r.s - a.at), e: r3(r.e - a.at), a: fade, r: fade });
        if (set.duck !== undefined && kind === "music") (a.regionDuck ??= []).push({ region: r.id, s: r3(r.s - a.at), e: r3(r.e - a.at), duckDb: set.duck });
      }
      if (set.asset && kind === "music" && !r.off) {
        const asset = assets.get(set.asset.slice(6));
        if (!asset?.media) { problems.push(`region ${r.id}: unknown asset ${set.asset}`); continue; }
        const bed = plan.audio.find(a => covers(r, a, trackKinds) && a.design);
        plan.audio.push({ clipId: `region-${r.id}`, trackId: bed?.trackId ?? "music", trackIndex: bed?.trackIndex ?? 0, at: r.s, duration: r3(r.e - r.s), role: "music", media: asset.media,
          in: 0, volume: bed?.volume ?? 1, loop: true, untilSet: true, filters: [], duck: bed?.duck ?? null, region: r.id,
          ...(bed?.design ? { design: bed.design.map(d => ({ ...d })) } : {}),
          ...(set.level !== undefined ? { regionGain: [{ kind: "region", region: r.id, db: set.level, s: -1e6, e: 1e6, a: 1, r: 1 }] } : {}) });
      }
      continue;
    }
    // captions off: the sidecar files (SRT, WebVTT) leave those cues out too, so every form agrees
    if (r.off && kind === "captions" && plan.cues) plan.cues = plan.cues.filter(c => { const m = (c.start + c.end) / 2; return m < r.s || m >= r.e; });
    for (const l of plan.layers) {
      if (!covers(r, l, trackKinds) || l.at >= r.e || l.at + l.duration <= r.s) continue;
      if (r.off) { (l.off ??= []).push([r.s, r.e]); continue; }
      // a highlight's colours go through the palette rule (Highlights.recolorHighlightLayer keeps roles and the
      // chapter accent apart); the rest of `set` merges into the template's params below
      if (kind === "highlights" && (set.palette || set.chapterAccent) && l.at >= r.s && l.at < r.e && l.highlight) {
        recolorHighlightLayer(l, { palette: set.palette, chapterAccent: set.chapterAccent });
        l.region = r.id;
      }
      if (l.type === "overlay" && l.template && l.at >= r.s && l.at < r.e && Object.keys(set).length) {
        // only the parameters this layer's template declares (a plate means nothing to a caption style without one)
        const declared = paramKeys(registry, l.template);
        const own = Object.fromEntries(Object.entries(set).filter(([k]) => (declared ? declared.has(k) : true) && !(kind === "highlights" && (k === "palette" || k === "chapterAccent"))));
        if (!Object.keys(own).length) continue;
        l.params = registry?.has?.(l.template) ? registry.parseParams(l.template, { ...l.params, ...own }) : { ...l.params, ...own };
        l.region = r.id;
      }
    }
  }
  for (const l of plan.layers) if (l.off) l.off = mergeSpans(l.off);
  plan.regions = regions.map(({ id: rid, kind, track, s, e, off, set }) => ({ id: rid, ...(kind ? { kind } : {}), ...(track ? { track } : {}), start: s, end: e, ...(off ? { off: true } : {}), ...(set ? { set } : {}) }));
  return { regions: plan.regions, problems };
}

function paramKeys(registry, template) {
  if (!registry?.has?.(template)) return null;
  let schema = registry.get(template).params;
  while (schema && !schema.shape && schema._def?.schema) schema = schema._def.schema;
  const shape = typeof schema?.shape === "function" ? schema.shape() : schema?.shape;
  return shape ? new Set(Object.keys(shape)) : null;
}

export function mergeSpans(spans) {
  const out = [];
  for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
  }
  return out;
}

/** Whether a layer is shown at t: inside its clip and outside its off gaps (a region turned it off there). */
export function onAt(layer, t) {
  return !(layer.off ?? []).some(([s, e]) => t >= s && t < e);
}
