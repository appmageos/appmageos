// clipEdit (UI spec §4.10, §5): the one editing primitive behind every timeline gesture and `os-cfg studio
// clip-edit`. Pure: given the document state and one edit, it returns the JSON Patch ops that make it. It keeps
// what the document says about placement: moving or trimming an anchored clip changes its gap/offset, never
// turns it into a bare time, and clips placed relative to an edited clip follow it (Timeline.js).
//
//   move          {clip, to | by, track?, snap?}  start at `to` (or `by` seconds later); another track with `track`
//   trim          {clip, edge: in|out, by, snap?} move one edge by `by` seconds (+ is later); the in edge also
//                                                 moves the source in-point, so the picture stays where it was
//   split         {clip, at}                      two clips at timeline time `at`; the second follows the first
//   delete        {clip}                          remove; clips placed from it stay where they are
//   ripple-delete {clip}                          remove and close the gap: what followed it moves up
//   duplicate     {clip}                          a copy right after it
//   insert        {asset, track?, role?, at? | after?, in?, out?, duration?}  a new clip of a document asset. Without a
//                                                 track: the first that suits it (a video track for a video or a picture,
//                                                 an audio track of `role`, default music, for a sound), made when there
//                                                 is none. Without at or after: at the end of that track. A sound added
//                                                 as music (role music, or no track and no role) is a bed: levelled, low
//                                                 under speech, faded, playing to the end of the video
//   insert        {template, params?, track?, at? | after?, duration?}  a title: a clip of a template (title-card,
//                                                 lower-third, captions, end-card, …) over the pictures; without a
//                                                 track, the first one above every picture, made when there is none
//   set           {clip, params?, volume?, fadeIn?, fadeOut?}  params change a title: merged into it, an empty one is
//                                                 taken out. volume (0 silent, 1 as it is, up to 4) is the clip's own
//                                                 sound; fades are seconds (0 none): of the picture for a picture, of
//                                                 picture and sound for a video, of the sound for a sound (a music bed's own fades)
//   anchor        {clip, after | with | at}       re-anchor, keeping where the clip is now
import { resolveTimeline, clipDuration, resolveAssetRef } from "./Timeline.js";
import { bedGain } from "../render/AudioDesign.js";

export const CLIP_EDIT_OPS = Object.freeze(["move", "trim", "split", "delete", "ripple-delete", "duplicate", "insert", "set", "anchor"]);

const round = v => Math.round(v * 1000) / 1000;
const clone = v => JSON.parse(JSON.stringify(v));

export class ClipEditError extends Error {
  constructor(message, code = "STUDIO_CLIP_EDIT", details) { super(message); this.code = code; if (details) this.details = details; }
}

/** Whether a clip's length is "to the end of the video". */
const fillsTimeline = c => Boolean(c.loop) && !c.until && c.duration === undefined;

/** Where every clip is: {track, index, clip} by id, and its resolved start and duration. */
function locate(state, registry) {
  const { state: resolved } = resolveTimeline(state, registry);
  const assets = new Map((state.assets?.assets ?? []).map(a => [a.id, a]));
  const times = new Map();
  for (const track of resolved.presentation.tracks) {
    for (const c of track.clips) times.set(c.id, { at: c.at, duration: clipDuration(c, resolveAssetRef(c.asset, assets), registry, []) });
  }
  // a looping sound without an end of its own fills to the end of the video (Compiler.js), so that is its length here
  const fills = resolved.presentation.tracks.flatMap(t => t.clips).filter(fillsTimeline);
  const others = [...times].filter(([id]) => !fills.some(c => c.id === id)).map(([, t]) => t.at + t.duration);
  const end = state.presentation.duration ?? (others.length ? Math.max(...others) : null);
  for (const c of fills) if (end !== null && end > c.at) times.set(c.id, { at: c.at, duration: round(end - c.at) });
  const where = new Map();
  state.presentation.tracks.forEach((track, t) => track.clips.forEach((clip, index) => where.set(clip.id, { t, index, clip })));
  return { where, times, assets };
}

/** The clip a `previous` reference of `clip` (at `index` in `track`) means. */
const previousOf = (track, index) => track.clips[index - 1]?.id ?? null;

/** Snap a time to whole frames, and to a nearby clip edge (within 4 frames) when there is one. */
function snapTime(t, { fps, edges = [] }) {
  const frame = 1 / (fps || 30);
  const near = edges.filter(e => Math.abs(e - t) <= 4 * frame).sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0];
  return round(near ?? Math.round(t / frame) * frame);
}

function uniqueId(base, taken) {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Point clip i's `previous` references at the clip they mean now, before a change to the track would move them. */
function pinOne(track, i) {
  const c = track.clips[i];
  if (!c) return;
  for (const field of ["after", "with", "until"]) if (c[field]?.clip === "previous") c[field] = { ...c[field], clip: previousOf(track, i) ?? c[field].clip };
}

const AUDIO_ROLES = ["narration", "dialogue", "music", "sfx", "ambient"];

/** The track a new clip of this kind goes on: the first that suits it, else a new one in its place in the stack. */
function trackFor(tracks, kind, role) {
  const sound = kind === "audio";
  if (role !== undefined && (!sound || !AUDIO_ROLES.includes(role))) throw new ClipEditError(`role is for a sound: one of ${AUDIO_ROLES.join(", ")}`, "INVALID_ARGS");
  if (!sound && !["video", "image"].includes(kind)) throw new ClipEditError(`a ${kind} asset does not go on the timeline by itself`, "INVALID_ARGS");
  const wanted = sound ? role ?? "music" : null;
  const found = tracks.find(t => !t.muted && (sound ? t.kind === "audio" && (t.role ?? "sfx") === wanted : t.kind === "video"));
  if (found) return { track: found, made: false };
  const track = sound ? { id: uniqueId(wanted, new Set(tracks.map(t => t.id))), kind: "audio", role: wanted, muted: false, clips: [], effects: [] }
    : { id: uniqueId("video", new Set(tracks.map(t => t.id))), kind: "video", muted: false, clips: [], effects: [] };
  // tracks stack bottom to top: the pictures go under every title that is already there
  if (sound) tracks.push(track); else tracks.unshift(track);
  return { track, made: true };
}

/** The track a title goes on: the first above every picture, else a new one there. */
function titleTrack(tracks) {
  const above = tracks.findLastIndex(t => t.kind === "video");
  const found = tracks.find((t, i) => i > above && t.kind === "composition" && !t.muted);
  if (found) return { track: found, made: false };
  const track = { id: uniqueId("titles", new Set(tracks.map(t => t.id))), kind: "composition", muted: false, clips: [], effects: [] };
  tracks.splice(tracks.findLastIndex(t => t.kind !== "audio") + 1, 0, track);
  return { track, made: true };
}

/** A template's params with `changes` merged in (empty or null takes one out), as the template accepts them. */
function mergeParams(registry, template, params, changes) {
  const next = { ...params };
  for (const [key, value] of Object.entries(changes ?? {})) if (value === null || value === "") delete next[key]; else next[key] = value;
  try { registry.parseParams(template, next); } catch (err) {
    throw new ClipEditError(`${template}: ${err.issues?.map(i => `${i.path.join(".")} ${i.message}`).join("; ") ?? err.message}`, "INVALID_ARGS");
  }
  return next;
}

/** A clip's fades: its music bed's own, else its fade effect; none left takes the effect out. */
function setFades(clip, { fadeIn, fadeOut }, length) {
  const bed = clip.effects?.find(e => e.plugin === "bed");
  const fade = bed ?? clip.effects?.find(e => e.plugin === "fade");
  const keys = bed ? ["fadeIn", "fadeOut"] : ["in", "out"];
  const params = { ...(bed ? {} : { in: 0, out: 0 }), ...fade?.params };
  if (fadeIn !== undefined) params[keys[0]] = round(Math.min(fadeIn, length));
  if (fadeOut !== undefined) params[keys[1]] = round(Math.min(fadeOut, length));
  if (bed) { clip.effects = clip.effects.map(e => (e === bed ? { ...e, params } : e)); return; }
  const others = (clip.effects ?? []).filter(e => e !== fade);
  clip.effects = params.in > 0 || params.out > 0 ? [...others, { plugin: "fade", params }] : others;
}

/** The end of a track as a placement: after its last clip, so the new one follows it when it is trimmed or moved. */
function endOf(track, times) {
  let last = null;
  for (const c of track.clips) { const t = times.get(c.id); if (t && (!last || t.at + t.duration > last.end)) last = { id: c.id, end: t.at + t.duration }; }
  return last ? { after: last.id } : { at: 0 };
}

/**
 * Room for one more piece of music: music that plays to the end of the video stops after it has played once, and the
 * new one follows. When it does not even get to its own end, there is no room, and that is said.
 */
function makeRoomForMusic(track, times, assets) {
  const filling = track.clips.find(fillsTimeline);
  if (!filling) return;
  const once = Number(resolveAssetRef(filling.asset, assets)?.facts?.duration) - Number(filling.in ?? 0);
  if (!(once > 0) || times.get(filling.id).duration - once < 1) {
    throw new ClipEditError(`the music ${filling.id} already plays to the end of the video; shorten or delete it to add more`, "MUSIC_FULL");
  }
  filling.duration = round(once);
}

/** Set a clip's start to `start`, through its anchor when it has one. */
function placeAt(clip, start, current) {
  const delta = round(start - current);
  if (clip.after) clip.after = { ...clip.after, gap: round((clip.after.gap ?? 0) + delta) };
  else if (clip.with) clip.with = { ...clip.with, offset: round((clip.with.offset ?? 0) + delta) };
  else clip.at = round(Math.max(0, start));
}

/** Freeze a clip that leaned on a removed one: its anchor becomes the time it is at now. */
function freeze(clip, times, removed) {
  const now = times.get(clip.id);
  if (clip.after?.clip === removed || clip.with?.clip === removed) { delete clip.after; delete clip.with; clip.at = now.at; }
  if (clip.until?.clip === removed) { delete clip.until; delete clip.out; clip.duration = now.duration; }
}

/**
 * The ops for one edit. `fps` snaps when `snap` is true.
 * @returns {{ ops: object[], clip: string|null, summary: string }}
 */
export function clipEditOps(state, registry, edit) {
  const op = edit?.op;
  if (!CLIP_EDIT_OPS.includes(op)) throw new ClipEditError(`op is one of ${CLIP_EDIT_OPS.join(", ")}`, "INVALID_ARGS");
  const before = clone(state.presentation);
  const next = clone(state.presentation);
  const { where, times, assets } = locate(state, registry);
  const fps = state.document?.fps ?? 30;
  const allIds = new Set(where.keys());
  const need = id => {
    const hit = where.get(id);
    if (!hit) throw new ClipEditError(`no clip ${id} in this document`, "TARGET_NOT_FOUND");
    return { ...hit, clip: next.tracks[hit.t].clips[hit.index], track: next.tracks[hit.t], time: times.get(id) };
  };
  const edges = id => [...times].filter(([other]) => other !== id).flatMap(([, v]) => [v.at, round(v.at + v.duration)]);
  const snapped = (t, id) => (edit.snap ? snapTime(t, { fps, edges: edges(id) }) : round(t));
  let focus = edit.clip ?? null;
  let summary;

  if (op === "move") {
    const { clip, track, time, index } = need(edit.clip);
    if (edit.to === undefined && edit.by === undefined && !edit.track) throw new ClipEditError("move takes to, by or track", "INVALID_ARGS");
    const start = snapped(edit.to ?? time.at + (edit.by ?? 0), clip.id);
    if (edit.track && edit.track !== track.id) {
      const target = next.tracks.find(t => t.id === edit.track);
      if (!target) throw new ClipEditError(`no track ${edit.track}`, "TARGET_NOT_FOUND");
      // it keeps leaning on what it leaned on, and what leaned on it keeps following it
      pinOne(track, index);
      pinOne(track, index + 1);
      track.clips.splice(index, 1);
      const at = target.clips.findIndex(c => (times.get(c.id)?.at ?? 0) > start);
      if (at >= 0) pinOne(target, at);
      target.clips.splice(at < 0 ? target.clips.length : at, 0, clip);
    }
    placeAt(clip, start, time.at);
    summary = `moved ${clip.id} to ${start} s`;
  } else if (op === "trim") {
    const { clip, time } = need(edit.clip);
    if (!["in", "out"].includes(edit.edge) || typeof edit.by !== "number") throw new ClipEditError("trim takes edge (in or out) and by (seconds)", "INVALID_ARGS");
    const asset = resolveAssetRef(clip.asset, assets);
    const frame = 1 / fps;
    const end = round(time.at + time.duration);
    if (edit.edge === "out") {
      const newEnd = snapped(end + edit.by, clip.id);
      const length = round(Math.max(frame, newEnd - time.at));
      if (clip.until) clip.until = { ...clip.until, offset: round((clip.until.offset ?? 0) + (length - time.duration)) };
      else if (clip.out && typeof clip.out === "object") clip.out = { ...clip.out, offset: round((clip.out.offset ?? 0) + (length - time.duration)) };
      else if (clip.duration === undefined && typeof clip.out === "number") clip.out = round(clip.out + (length - time.duration));
      else { delete clip.out; clip.duration = length; }
      const source = asset?.facts?.duration;
      if (asset?.kind !== "image" && !clip.template && !clip.loop && typeof source === "number" && typeof clip.in !== "object" && (Number(clip.in ?? 0) + length) > source + 1e-6) {
        throw new ClipEditError(`clip ${clip.id} would run past the end of its source (${source} s)`, "INVALID_ARGS");
      }
      summary = `trimmed the end of ${clip.id} to ${length} s`;
    } else {
      const newStart = snapped(time.at + edit.by, clip.id);
      const delta = round(newStart - time.at);
      if (delta >= time.duration - frame + 1e-9) throw new ClipEditError(`clip ${clip.id} is shorter than that`, "INVALID_ARGS");
      const media = Boolean(clip.asset) && asset?.kind !== "image";
      if (media) {
        if (clip.in && typeof clip.in === "object") clip.in = { ...clip.in, offset: round((clip.in.offset ?? 0) + delta) };
        else {
          const from = round(Number(clip.in ?? 0) + delta);
          if (from < -1e-9) throw new ClipEditError(`clip ${clip.id} starts at the beginning of its source`, "INVALID_ARGS");
          clip.in = from;
        }
      }
      if (clip.duration !== undefined) clip.duration = round(clip.duration - delta);
      else if (!media && !clip.until && typeof clip.out !== "number") clip.duration = round(time.duration - delta);
      placeAt(clip, newStart, time.at);
      summary = `trimmed the start of ${clip.id} by ${delta} s`;
    }
  } else if (op === "split") {
    const { clip, track, time, index } = need(edit.clip);
    const at = snapped(edit.at, clip.id);
    if (!(at > time.at + 1e-6 && at < time.at + time.duration - 1e-6)) throw new ClipEditError(`${at} s is not inside clip ${clip.id} (${time.at}–${round(time.at + time.duration)} s)`, "INVALID_ARGS");
    const first = round(at - time.at);
    const second = clone(clip);
    second.id = uniqueId(`${clip.id}-b`, allIds);
    delete second.with; delete second.at; delete second.transitionIn;
    second.after = { clip: clip.id, gap: 0 };
    const asset = resolveAssetRef(clip.asset, assets);
    if (clip.asset && asset?.kind !== "image") {
      if (clip.in && typeof clip.in === "object") second.in = { ...clip.in, offset: round((clip.in.offset ?? 0) + first) };
      else {
        const from = round(Number(clip.in ?? 0) + first), source = Number(asset?.facts?.duration);
        second.in = clip.loop && source > 0 ? round(from % source) : from; // a looping sound is somewhere in one of its rounds
      }
    }
    // the first part ends at the cut; the second keeps the original end (its until or out, else the rest of the length)
    if (clip.duration !== undefined || (!second.until && second.out === undefined)) { second.duration = round(time.duration - first); delete second.out; }
    delete clip.until;
    delete clip.out;
    clip.duration = first;
    for (const key of ["keyframes", "camera"]) {
      if (!Array.isArray(clip[key])) continue;
      second[key] = clip[key].filter(k => k.t >= first).map(k => ({ ...k, t: round(k.t - first) }));
      clip[key] = clip[key].filter(k => k.t <= first);
      if (!second[key].length) delete second[key];
      if (!clip[key].length) delete clip[key];
    }
    // what followed the clip's end now follows the second part
    for (const t of next.tracks) for (const c of t.clips) {
      if (c === clip) continue;
      if (c.after?.clip === clip.id) c.after = { ...c.after, clip: second.id };
      if (c.until?.clip === clip.id && c.until.mark === undefined) c.until = { ...c.until, clip: second.id };
    }
    track.clips.splice(index + 1, 0, second);
    focus = second.id;
    summary = `split ${clip.id} at ${at} s into ${clip.id} and ${second.id}`;
  } else if (op === "delete" || op === "ripple-delete") {
    const { clip, track, time, index } = need(edit.clip);
    pinOne(track, index + 1); // the next clip's "previous" is this one until it goes
    const end = round(time.at + time.duration);
    for (const t of next.tracks) for (const c of t.clips) {
      if (c === clip) continue;
      if (op === "ripple-delete" && c.after?.clip === clip.id) {
        // it starts where the removed clip started
        if (clip.after) c.after = { clip: clip.after.clip, gap: round((clip.after.gap ?? 0) + (c.after.gap ?? 0)) };
        else if (clip.with) { c.with = { ...clip.with, offset: round((clip.with.offset ?? 0) + (c.after.gap ?? 0)) }; delete c.after; }
        else { c.at = round(time.at + (c.after.gap ?? 0)); delete c.after; }
      } else freeze(c, times, clip.id);
    }
    if (op === "ripple-delete") {
      for (const c of track.clips) if (c !== clip && !c.after && !c.with && (times.get(c.id)?.at ?? 0) >= end - 1e-6) c.at = round(Math.max(0, c.at - time.duration));
    }
    track.clips.splice(index, 1);
    focus = null;
    summary = `${op === "delete" ? "deleted" : "ripple-deleted"} ${clip.id}`;
  } else if (op === "duplicate") {
    const { clip, track, index } = need(edit.clip);
    const copy = clone(clip);
    copy.id = uniqueId(`${clip.id}-copy`, allIds);
    delete copy.with; delete copy.at; delete copy.until; delete copy.transitionIn;
    copy.after = { clip: clip.id, gap: 0 };
    if (clip.until) copy.duration = times.get(clip.id).duration;
    // what followed the clip now follows its copy
    for (const t of next.tracks) for (const c of t.clips) if (c !== clip && c.after?.clip === clip.id) c.after = { ...c.after, clip: copy.id };
    track.clips.splice(index + 1, 0, copy);
    focus = copy.id;
    summary = `duplicated ${clip.id} as ${copy.id}`;
  } else if (op === "insert") {
    const title = edit.template !== undefined;
    if (title === (edit.asset !== undefined)) throw new ClipEditError("insert takes an asset or a template", "INVALID_ARGS");
    if (title && !(registry.has(edit.template) && registry.get(edit.template).manifest.kind === "template")) throw new ClipEditError(`no template ${edit.template}`, "TARGET_NOT_FOUND");
    if (title && [edit.role, edit.in, edit.out].some(v => v !== undefined)) throw new ClipEditError("a template takes params, track, at, after and duration", "INVALID_ARGS");
    const asset = title ? null : assets.get(String(edit.asset).replace(/^asset:/, ""));
    if (!title && !asset) throw new ClipEditError(`no asset ${edit.asset} in this document`, "TARGET_NOT_FOUND");
    const { track, made } = edit.track ? { track: next.tracks.find(t => t.id === edit.track) } : title ? titleTrack(next.tracks) : trackFor(next.tracks, asset.kind, edit.role);
    if (!track) throw new ClipEditError(`no track ${edit.track}`, "TARGET_NOT_FOUND");
    if (title && track.kind !== "composition") throw new ClipEditError(`track ${track.id} does not take titles`, "INVALID_ARGS");
    const music = asset?.kind === "audio" && (edit.role ?? (edit.track ? null : "music")) === "music";
    if (music && edit.after === undefined && edit.at === undefined) makeRoomForMusic(track, times, assets);
    if (edit.after === undefined && edit.at === undefined) edit = { ...edit, ...endOf(track, times) };
    const clip = title ? { id: uniqueId(edit.id ?? "title", allIds), template: edit.template, params: mergeParams(registry, edit.template, {}, edit.params), effects: [] }
      : { id: uniqueId(edit.id ?? `c-${asset.id}`, allIds), asset: `asset:${asset.id}`, params: {}, effects: [] };
    if (edit.in !== undefined) clip.in = edit.in;
    if (edit.out !== undefined) clip.out = edit.out;
    if (edit.duration !== undefined) clip.duration = edit.duration;
    if (music) {
      if (edit.out === undefined) clip.loop = true;
      clip.effects = [{ plugin: "bed", params: { gainDb: bedGain(asset.facts?.loudness?.integrated) } }];
    }
    let position = track.clips.length;
    if (edit.after !== undefined) {
      const target = need(edit.after);
      clip.after = { clip: edit.after, gap: 0 };
      if (target.track === track) {
        position = target.index + 1;
        for (const c of track.clips) if (c.after?.clip === edit.after) c.after = { ...c.after, clip: clip.id };
      }
    } else {
      clip.at = snapped(edit.at, null);
      const later = track.clips.findIndex(c => (times.get(c.id)?.at ?? 0) > clip.at);
      if (later >= 0) { pinOne(track, later); position = later; }
    }
    track.clips.splice(position, 0, clip);
    focus = clip.id;
    summary = `inserted ${clip.id} on ${track.id}`;
    if (made) return { ops: [{ op: "add", path: `/presentation/tracks/${next.tracks.indexOf(track)}`, value: track }], clip: focus, summary: `${summary} (a new track)` };
  } else if (op === "set") {
    const { clip, track, time } = need(edit.clip);
    if ([edit.params, edit.volume, edit.fadeIn, edit.fadeOut].every(v => v === undefined)) throw new ClipEditError("set takes params, volume, fadeIn or fadeOut", "INVALID_ARGS");
    if (edit.params !== undefined) {
      if (!clip.template) throw new ClipEditError(`clip ${clip.id} is not a title`, "INVALID_ARGS");
      clip.params = mergeParams(registry, clip.template, clip.params, edit.params);
    }
    if (track.kind === "composition" && [edit.volume, edit.fadeIn, edit.fadeOut].some(v => v !== undefined)) throw new ClipEditError(`clip ${clip.id} is a title: it has no sound, and fades by itself`, "INVALID_ARGS");
    if (edit.volume !== undefined) {
      const asset = resolveAssetRef(clip.asset, assets);
      if (asset?.kind === "image" || (asset?.kind === "video" && asset.facts?.hasAudio === false)) throw new ClipEditError(`clip ${clip.id} has no sound`, "NO_SOUND");
      if (edit.volume === 1) delete clip.volume; else clip.volume = round(edit.volume);
    }
    if (edit.fadeIn !== undefined || edit.fadeOut !== undefined) setFades(clip, edit, time.duration);
    summary = `changed ${clip.id}`;
  } else if (op === "anchor") {
    const { clip, time } = need(edit.clip);
    const set = [edit.after, edit.with, edit.at].filter(v => v !== undefined);
    if (set.length !== 1) throw new ClipEditError("anchor takes one of after, with or at", "INVALID_ARGS");
    delete clip.after; delete clip.with;
    if (edit.at !== undefined) clip.at = round(edit.at);
    else {
      const other = edit.after ?? edit.with;
      const t = times.get(other);
      if (!t) throw new ClipEditError(`no clip ${other} in this document`, "TARGET_NOT_FOUND");
      if (edit.after !== undefined) clip.after = { clip: other, gap: round(time.at - (t.at + t.duration)) };
      else clip.with = { clip: other, offset: round(time.at - t.at) };
      delete clip.at;
    }
    summary = `anchored ${clip.id}`;
  }
  return { ops: diffTracks(before, next), clip: focus, summary };
}

/** Ops from the presentation before to after: per clip where a track keeps its clip ids, else the track's clips. */
export function diffTracks(before, after) {
  const ops = [];
  after.tracks.forEach((track, t) => {
    const was = before.tracks[t];
    const base = `/presentation/tracks/${t}/clips`;
    const same = was && was.clips.length === track.clips.length && was.clips.every((c, i) => c.id === track.clips[i].id);
    if (!same) { ops.push({ op: "replace", path: base, value: track.clips }); return; }
    track.clips.forEach((clip, i) => { if (JSON.stringify(clip) !== JSON.stringify(was.clips[i])) ops.push({ op: "replace", path: `${base}/${i}`, value: clip }); });
  });
  return ops;
}
