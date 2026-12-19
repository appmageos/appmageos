// Timeline resolution: relative placement and take-mark anchors -> plain seconds.
//
// Authors (people and agents) say *what follows what* instead of computing times:
//   at:    a number, or the latest of the clip's constraints when it has any:
//   after: {clip, gap}     starts when that clip ends (+gap; negative overlaps). "previous" is the clip before
//                          it in the same track.
//   with:  {clip, offset}  starts when that clip starts (+offset). {clip, mark, offset}: starts when that clip's take
//                          reaches the mark (+offset), so a sound or graphic lands on a recorded moment and
//                          follows it through a speed ramp (the ramped take's marks move).
//   until: {clip, offset}  ends when that clip ends (+offset): sets the duration (a bed that lasts to the end card).
//          {clip, mark, offset}: ends when that clip's take reaches the mark (+offset), so a sound lasts exactly as
//          long as a recorded moment (a phone ringing from "calling" to "connected") and follows a ramp.
//   in/out: a number, or {mark, offset}: a director mark of the clip's take (label, or kind:label), so a cut
//          follows the recording instead of a measured second.
// Resolution is pure and runs before compiling; the result has only numbers, so everything downstream
// (compiler, renderer, lint, the timeline view) is unchanged. Problems are reported, never guessed around.

const round = v => Math.round(v * 1000) / 1000;

export function clipDuration(clip, asset, registry, problems) {
  if (clip.duration !== undefined) return clip.duration;
  if (clip.in !== undefined && clip.out !== undefined) return clip.out - clip.in;
  if (clip.template) return registry.get(clip.template).impl.defaultDuration ?? 3;
  if (asset?.kind === "image") return 4;
  const d = asset?.facts?.duration;
  if (typeof d === "number" && d > 0) return Math.max(0, (clip.out ?? d) - (clip.in ?? 0));
  problems.push(`clip ${clip.id}: unknown duration (set duration, in/out, or probe the asset)`);
  return 0;
}

/** A take's director marks (asset.facts.take.markList: [{kind, label, v}]) matched by `label` or `kind:label`. */
function markTime(anchor, asset, clipId, field, problems) {
  const marks = asset?.facts?.take?.markList;
  if (!Array.isArray(marks)) {
    problems.push(`clip ${clipId}: ${field} names mark "${anchor.mark}" but ${asset ? `asset ${asset.id} has no take marks (run: os-cfg studio capture index)` : "it has no asset"}`);
    return null;
  }
  const hits = marks.filter(m => m.label === anchor.mark || `${m.kind}:${m.label}` === anchor.mark);
  if (hits.length !== 1) {
    problems.push(`clip ${clipId}: ${field} mark "${anchor.mark}" ${hits.length ? "is ambiguous" : "is not in"} take ${asset.id} (marks: ${marks.map(m => m.label).join(", ") || "none"})`);
    return null;
  }
  return round(Math.max(0, hits[0].v + (anchor.offset ?? 0)));
}

/**
 * @returns {{ state: object, problems: string[] }} the state with every `at`, `in` and `out` a number (constraint
 * fields are kept, so the document still says why a clip is where it is).
 */
/**
 * The document asset a clip's `asset` reference names: `asset:<id>`, or `library:<sound>` for a sound from Studio's
 * sound library (render/SoundLibrary.js). A library sound is imported into the document as `sfx-<sound>` or
 * `music-<sound>` (StudioSound.importLibraryRefs, run before Studio compiles: preview, render, checks, and after
 * a patch); until then it resolves to null and the compiler says so.
 */
export const LIBRARY_REF = "library:";
export function resolveAssetRef(ref, assets) {
  if (!ref) return null;
  if (ref.startsWith("asset:")) return assets.get(ref.slice(6)) ?? null;
  if (ref.startsWith(LIBRARY_REF)) {
    const id = ref.slice(LIBRARY_REF.length);
    return assets.get(`sfx-${id}`) ?? assets.get(`music-${id}`) ?? null;
  }
  return null;
}

export function resolveTimeline(state, registry) {
  const problems = [];
  const assets = new Map((state.assets?.assets ?? []).map(a => [a.id, a]));
  const assetOf = clip => resolveAssetRef(clip.asset, assets);
  const tracks = (state.presentation?.tracks ?? []).map(t => ({ ...t, clips: t.clips.map(c => ({ ...c })) }));

  const entries = new Map(); // id -> {clip, track, index}
  for (const track of tracks) {
    track.clips.forEach((clip, index) => {
      if (entries.has(clip.id)) problems.push(`clip ${clip.id}: id is used twice; relative placement needs unique clip ids`);
      entries.set(clip.id, { clip, track, index });
      for (const field of ["in", "out"]) {
        const v = clip[field];
        if (v && typeof v === "object") {
          const t = markTime(v, assetOf(clip), clip.id, field, problems);
          clip[`${field}Anchor`] = v;
          if (t === null) delete clip[field]; else clip[field] = t;
        }
      }
      if (clip.in !== undefined && clip.out !== undefined && clip.out <= clip.in) problems.push(`clip ${clip.id}: out (${clip.out}) is not after in (${clip.in})`);
    });
  }

  const target = (entry, name, field) => {
    const ref = name === "previous" ? entry.track.clips[entry.index - 1]?.id : name;
    if (!ref) { problems.push(`clip ${entry.clip.id}: ${field} "previous" but it is the first clip of track ${entry.track.id}`); return null; }
    const other = entries.get(ref);
    if (!other) { problems.push(`clip ${entry.clip.id}: ${field} names unknown clip ${ref}`); return null; }
    return other;
  };
  const resolved = new Map();
  const resolving = new Set();
  const startOf = entry => {
    const { clip } = entry;
    if (resolved.has(clip.id)) return resolved.get(clip.id);
    if (resolving.has(clip.id)) { problems.push(`clip ${clip.id}: placement is circular`); return clip.at ?? 0; }
    resolving.add(clip.id);
    const bounds = [];
    if (clip.after) {
      const other = target(entry, clip.after.clip, "after");
      if (other?.clip.until) problems.push(`clip ${clip.id}: after ${other.clip.id}, whose end is set by until; place it after the clip that one ends with`);
      else if (other) bounds.push(startOf(other) + clipDuration(other.clip, assetOf(other.clip), registry, problems) + (clip.after.gap ?? 0));
    }
    if (clip.with) {
      const other = target(entry, clip.with.clip, "with");
      if (other && clip.with.mark !== undefined) {
        const t = markTime({ mark: clip.with.mark }, assetOf(other.clip), clip.id, "with", problems);
        if (t !== null) {
          const from = typeof other.clip.in === "number" ? other.clip.in : 0;
          if (t < from || (typeof other.clip.out === "number" && t > other.clip.out)) problems.push(`clip ${clip.id}: with mark "${clip.with.mark}" is outside clip ${other.clip.id}`);
          bounds.push(startOf(other) + (t - from) + (clip.with.offset ?? 0));
        }
      } else if (other) bounds.push(startOf(other) + (clip.with.offset ?? 0));
    }
    const at = round(Math.max(0, bounds.length ? Math.max(...bounds) : clip.at ?? 0));
    resolving.delete(clip.id);
    resolved.set(clip.id, at);
    clip.at = at;
    return at;
  };
  for (const entry of entries.values()) startOf(entry);

  // Ends: `until` sets the duration from another clip's end (which may itself be set by `until`).
  const ending = new Set();
  const endOf = entry => {
    const { clip } = entry;
    if (clip.until && !ending.has(clip.id)) {
      ending.add(clip.id);
      const other = target(entry, clip.until.clip, "until");
      let end = null;
      if (other && clip.until.mark !== undefined) {
        const t = markTime({ mark: clip.until.mark }, assetOf(other.clip), clip.id, "until", problems);
        if (t !== null) {
          const from = typeof other.clip.in === "number" ? other.clip.in : 0;
          if (t < from || (typeof other.clip.out === "number" && t > other.clip.out)) problems.push(`clip ${clip.id}: until mark "${clip.until.mark}" is outside clip ${other.clip.id}`);
          end = startOf(other) + (t - from);
        }
      } else if (other) end = endOf(other);
      if (end !== null) {
        const d = round(end + (clip.until.offset ?? 0) - clip.at);
        if (d <= 0) problems.push(`clip ${clip.id}: until ${clip.until.clip}${clip.until.mark ? ` mark "${clip.until.mark}"` : ""} ends before the clip starts`);
        else { clip.duration = d; delete clip.out; }
      }
    }
    return clip.at + clipDuration(clip, assetOf(clip), registry, problems);
  };
  for (const entry of entries.values()) if (entry.clip.until) endOf(entry);

  const presentation = { ...state.presentation, tracks };
  return { state: { ...state, presentation }, problems };
}
