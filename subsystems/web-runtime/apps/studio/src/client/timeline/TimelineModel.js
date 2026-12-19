// The read-only timeline v0's model (Studio UI spec §8 Phase 3, §10.1): plain data and arithmetic, no DOM, so the
// lanes, placement, zoom, selection and keyboard moves are tested on their own. Every clip sits at its COMPILED time
// (plan.layers / plan.audio of the live preview's plan.json), so the timeline shows exactly what a render encodes.
// Lanes are derived from the tracks and never stored; tracks of one lane kind stack inside it (greedy packing).

export const LANES = [
  { id: "video", label: "Video" },
  { id: "overlays", label: "Overlays" },
  { id: "spark", label: "Spark" },
  { id: "captions", label: "Captions" },
  { id: "narration", label: "Narration" },
  { id: "music", label: "Music" },
  { id: "sfx", label: "SFX" },
];

/** The lane a region of each kind is drawn on (highlights, cursor and overlays share the overlays lane). */
export const REGION_LANE = Object.freeze({ video: "video", overlays: "overlays", highlights: "overlays", cursor: "overlays", spark: "spark",
  captions: "captions", narration: "narration", music: "music", sfx: "sfx" });

const MIN_VISIBLE_SECONDS = 0.5;
const FRAMES_AT_MAX_ZOOM = 24;  // px per frame at the deepest zoom: single frames are clickable
const round3 = v => Math.round(v * 1000) / 1000;

/** Which lane a compiled layer or audio entry belongs to. */
export function laneOf(item, track) {
  if (item.trackId === "captions" || /^caption-/.test(item.template ?? "")) return "captions";
  if (item.type === "overlay") return item.template === "spark" ? "spark" : "overlays";
  if (item.type === "media") return "video";
  const role = item.role ?? track?.role ?? "sfx";
  if (role === "narration" || role === "dialogue") return "narration";
  if (role === "music" || item.music) return "music";
  return "sfx";
}

/** Greedy rows: each clip goes in the first row whose last clip has ended (display only). */
export function packRows(clips) {
  const rows = [];
  for (const c of [...clips].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    const row = rows.find(r => r.end <= c.at + 1e-6);
    if (row) { row.clips.push(c); row.end = c.end; } else rows.push({ clips: [c], end: c.end });
  }
  return rows.map(r => r.clips);
}

/** The timeline of a live preview manifest: lanes (with rows), clips by id, scenes, markers. */
export function buildTimeline(manifest) {
  const plan = manifest.plan;
  const info = manifest.timeline ?? { tracks: [], clips: {}, markers: [], sprites: {}, peaks: {} };
  const tracks = new Map((info.tracks ?? []).map(t => [t.id, t]));
  const clips = new Map();
  const add = (item, kind) => {
    const meta = info.clips?.[item.clipId] ?? {};
    const lane = laneOf(item, tracks.get(item.trackId));
    const label = meta.label ?? (item.trackId === "captions" ? item.params?.text : null) ?? item.template ?? item.clipId;
    clips.set(item.clipId, {
      id: item.clipId, lane, kind, trackId: item.trackId, at: item.at, duration: item.duration, end: round3(item.at + item.duration),
      label: String(label), media: item.media ?? null, in: item.in ?? 0,
      ...(meta.anchor ? { anchor: meta.anchor } : {}), ...(meta.marks?.length ? { marks: meta.marks } : {}), ...(meta.stale ? { stale: true } : {}),
      ...(item.media && info.sprites?.[item.media] && kind === "media" ? { sprite: info.sprites[item.media] } : {}),
      ...(item.media && info.peaks?.[item.media] && (kind === "audio" || item.hasAudio) ? { peaks: info.peaks[item.media] } : {}),
    });
  };
  for (const l of plan.layers ?? []) add(l, l.type === "media" ? "media" : "overlay");
  for (const a of plan.audio ?? []) add(a, "audio");
  const lanes = LANES.map(l => {
    const own = [...clips.values()].filter(c => c.lane === l.id);
    return { ...l, clips: own.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)), rows: packRows(own) };
  }).filter(l => l.clips.length);
  const scenes = (plan.scenes ?? []).map((s, i, all) => ({ id: s.id, title: s.title ?? s.id, start: s.start, end: all[i + 1]?.start ?? plan.duration }));
  // Track regions (engine/Regions.js, compiled to seconds in plan.regions): a band on the lane of their kind/track
  const regions = (plan.regions ?? []).map(r => {
    const lane = r.kind ? REGION_LANE[r.kind] : [...clips.values()].find(c => c.trackId === r.track)?.lane;
    return lane ? { id: r.id, lane, start: r.start, end: r.end, off: Boolean(r.off), set: r.set ?? {}, label: r.off ? "off" : Object.entries(r.set ?? {}).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ") } : null;
  }).filter(Boolean);
  for (const l of lanes) l.regions = regions.filter(r => r.lane === l.id);
  return { duration: plan.duration, fps: plan.fps, lanes, clips, scenes, markers: info.markers ?? [], regions };
}

/** Ruler step (seconds) whose labels are at least `minPx` apart at `pps`. */
export function rulerStep(pps, fps = 30, minPx = 70) {
  const steps = [1 / fps, 2 / fps, 5 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  return steps.find(s => s * pps >= minPx) ?? 600;
}

export function formatTime(t, step = 1) {
  const m = Math.floor(t / 60), s = t - m * 60;
  const sec = step < 1 ? s.toFixed(step < 0.1 ? 2 : 1).padStart(step < 0.1 ? 5 : 4, "0") : String(Math.floor(s + 1e-6)).padStart(2, "0");
  return `${m}:${sec}`;
}

/**
 * The view state: zoom (px per second), the visible start, the selection, and following the playhead.
 * Positions are `x = (t - start) * pps` inside a strip `width` px wide.
 */
export class TimelineModel {
  constructor({ timeline, width = 800 } = {}) {
    this.timeline = timeline;
    this.width = Math.max(50, width);
    this.selection = new Set();
    this.follow = true;
    this.fitAll();
  }

  get duration() { return Math.max(MIN_VISIBLE_SECONDS, this.timeline.duration || 0); }
  get fps() { return this.timeline.fps || 30; }
  get minPps() { return this.width / this.duration; }
  get maxPps() { return this.fps * FRAMES_AT_MAX_ZOOM; }
  get visibleSeconds() { return this.width / this.pps; }
  visibleRange() { return { from: round3(this.start), to: round3(Math.min(this.duration, this.start + this.visibleSeconds)) }; }

  setTimeline(timeline) {
    this.timeline = timeline;
    for (const id of [...this.selection]) if (!timeline.clips.has(id)) this.selection.delete(id);
    this.pps = this.clampPps(this.pps);
    this.start = this.clampStart(this.start);
  }

  setWidth(width) {
    const keepAll = Math.abs(this.pps - this.minPps) < 1e-9;
    this.width = Math.max(50, width);
    this.pps = keepAll ? this.minPps : this.clampPps(this.pps);
    this.start = this.clampStart(this.start);
  }

  clampPps(pps) { return Math.min(this.maxPps, Math.max(this.minPps, pps)); }
  clampStart(s) { return Math.max(0, Math.min(s, this.duration - this.visibleSeconds)); }

  x(t) { return (t - this.start) * this.pps; }
  /** The time under a strip x, on the frame grid. */
  timeAt(x) { return this.snap(this.start + x / this.pps); }
  snap(t) { return Math.max(0, Math.min(this.duration, Math.round(t * this.fps) / this.fps)); }

  /** Zoom to `pps`, keeping `anchor` (a time; default the middle of the view) where it is on screen. */
  zoomTo(pps, anchor = this.start + this.visibleSeconds / 2) {
    const ax = this.x(anchor);
    this.pps = this.clampPps(pps);
    this.start = this.clampStart(anchor - ax / this.pps);
    return this.pps;
  }

  zoomBy(factor, anchor) { return this.zoomTo(this.pps * factor, anchor); }

  /** Show from..to filling the width (a small margin either side unless it is the whole video). */
  fitRange(from, to) {
    const whole = from <= 0 && to >= this.duration;
    const pad = whole ? 0 : (to - from) * 0.04;
    const a = Math.max(0, from - pad), b = Math.min(this.duration, to + pad);
    this.pps = this.clampPps(this.width / Math.max(1 / this.fps, b - a));
    this.start = this.clampStart(a);
    return this.pps;
  }

  fitAll() { return this.fitRange(0, this.duration); }

  /** fit: all | selection | scene (the scene under `t`). */
  fit(kind, t = 0) {
    if (kind === "selection" && this.selection.size) {
      const sel = [...this.selection].map(id => this.timeline.clips.get(id)).filter(Boolean);
      return this.fitRange(Math.min(...sel.map(c => c.at)), Math.max(...sel.map(c => c.end)));
    }
    if (kind === "scene") {
      const s = this.timeline.scenes.find(x => t >= x.start && t < x.end) ?? this.timeline.scenes.at(-1);
      if (s) return this.fitRange(s.start, s.end);
    }
    return this.fitAll();
  }

  scrollTo(start) { this.start = this.clampStart(start); }

  /** Keep the playhead in view while following: when it leaves the middle 90 %, page so it sits at 10 %. */
  followPlayhead(t) {
    if (!this.follow) return false;
    const v = this.visibleSeconds;
    if (t >= this.start + v * 0.05 && t <= this.start + v * 0.95) return false;
    const next = this.clampStart(t - v * 0.1);
    if (Math.abs(next - this.start) < 1e-9) return false;
    this.start = next;
    return true;
  }

  /** Select clips, every clip of a track, the clips overlapping a scene, or nothing. Unknown ids are an error. */
  select({ clips, track, scene, none } = {}) {
    const all = this.timeline.clips;
    let ids = [];
    if (clips?.length) {
      const unknown = clips.filter(id => !all.has(id));
      if (unknown.length) throw Object.assign(new Error(`No clip ${unknown.join(", ")} on the timeline`), { code: "NOT_FOUND" });
      ids = clips;
    } else if (track) {
      ids = [...all.values()].filter(c => c.trackId === track || c.lane === track).map(c => c.id);
      if (!ids.length) throw Object.assign(new Error(`No track or lane ${track} on the timeline`), { code: "NOT_FOUND" });
    } else if (scene) {
      const s = this.timeline.scenes.find(x => x.id === scene);
      if (!s) throw Object.assign(new Error(`No scene ${scene} on the timeline`), { code: "NOT_FOUND" });
      ids = [...all.values()].filter(c => c.at < s.end && c.end > s.start).map(c => c.id);
    } else if (!none) throw Object.assign(new Error("Give clips, a track, a scene, or none"), { code: "INVALID_INPUT" });
    this.selection = new Set(ids);
    return [...this.selection];
  }

  /**
   * The clip a keyboard move lands on from `id`: left/right = the previous/next clip in its lane; up/down = the clip
   * of the lane above/below nearest in time. With nothing selected: the first clip at or after `t` in the top lane.
   */
  neighbor(id, dir, t = 0) {
    const lanes = this.timeline.lanes;
    const from = id ? this.timeline.clips.get(id) : null;
    if (!from) {
      const first = lanes[0]?.clips ?? [];
      return (first.find(c => c.end > t) ?? first.at(-1))?.id ?? null;
    }
    const li = lanes.findIndex(l => l.id === from.lane);
    if (dir === "left" || dir === "right") {
      const list = lanes[li].clips;
      const i = list.findIndex(c => c.id === from.id);
      return list[i + (dir === "right" ? 1 : -1)]?.id ?? from.id;
    }
    const target = lanes[li + (dir === "down" ? 1 : -1)];
    if (!target) return from.id;
    const mid = from.at + from.duration / 2;
    return target.clips.reduce((best, c) => (Math.abs(c.at + c.duration / 2 - mid) < Math.abs(best.at + best.duration / 2 - mid) ? c : best)).id;
  }

  /** Keep a clip in view (after a keyboard move). */
  reveal(id) {
    const c = this.timeline.clips.get(id);
    if (!c) return;
    const v = this.visibleSeconds;
    if (c.at < this.start || c.at > this.start + v * 0.9) this.start = this.clampStart(c.at - v * 0.1);
  }
}
