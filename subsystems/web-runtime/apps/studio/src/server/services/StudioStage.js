// The stage operation of StudioService (STUDIO-backdrop): put a video or image clip on a backdrop, in a device
// frame, tilted. Proposes by default (the validated stage and its geometry in every format) and writes with
// `apply`; `remove` takes the stage off. The result is ordinary document state (the clip's `stage`), so it is
// patched, undone and reviewed like any other change.
import { StageSchema, resolveStage, PALETTES, STAGE_MOTIONS, STAGE_DEVICES, stageMoves } from "../engine/StageSchema.js";
import { clipDuration, resolveTimeline } from "../engine/Timeline.js";

/** Merge a partial stage over the clip's current one (backdrop and tilt merge field by field). */
export function mergeStage(current = {}, input = {}) {
  return {
    ...current, ...input,
    ...(current.backdrop || input.backdrop ? { backdrop: { ...(current.backdrop ?? {}), ...(input.backdrop ?? {}) } } : {}),
    ...(current.tilt || input.tilt ? { tilt: { ...(current.tilt ?? {}), ...(input.tilt ?? {}) } } : {}),
  };
}

export const STAGE_CHOICES = Object.freeze({ devices: STAGE_DEVICES, motions: STAGE_MOTIONS, palettes: Object.keys(PALETTES), backdrops: ["mesh", "gradient", "blur", "image", "solid"] });

export async function stage(service, StudioError, { project, clip: clipId, stage: input = {}, apply = false, remove = false, actor = "unknown" }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const { state: resolved } = resolveTimeline(state, service.registry);
  let found = null;
  state.presentation.tracks.forEach((track, ti) => track.clips.forEach((c, ci) => { if (c.id === clipId) found = { track, ti, ci, clip: c }; }));
  if (!found) throw new StudioError("STUDIO_NOT_FOUND", `no clip '${clipId}'`);
  if (found.track.kind !== "video") throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' is not on a video track; a stage frames a recording or an image`);
  const path = `/presentation/tracks/${found.ti}/clips/${found.ci}/stage`;

  if (remove) {
    if (!found.clip.stage) return { clip: clipId, removed: false, choices: STAGE_CHOICES };
    const r = await doc.patch([{ op: "remove", path }], { actor, registry: service.registry, note: `stage removed from ${clipId}` });
    return { clip: clipId, removed: true, revision: r.revision };
  }

  const parsed = StageSchema.safeParse(mergeStage(found.clip.stage, input));
  if (!parsed.success) {
    throw new StudioError("STUDIO_INVALID_INPUT", "invalid stage", { problems: parsed.error.issues.map(i => `stage.${i.path.join(".")}: ${i.message}`) });
  }
  const problems = [];
  if (found.clip.transform || found.clip.keyframes?.length) problems.push(`clip ${clipId}: has transform/keyframes; a staged clip is placed by its stage, so remove them before rendering`);
  const asset = state.assets.assets.find(a => `asset:${a.id}` === found.clip.asset);
  const rclip = resolved.presentation.tracks[found.ti]?.clips.find(c => c.id === clipId) ?? found.clip;
  const duration = clipDuration(rclip, asset, service.registry, problems);
  const formats = state.document.formats.map(format => {
    const g = resolveStage(parsed.data, { format, duration, source: { width: asset?.facts?.width, height: asset?.facts?.height }, problems, clipId });
    return { format: format.id, screen: g.screen, unit: g.unit, moves: stageMoves(g), keys: g.keys.length };
  });
  if (parsed.data.backdrop.kind === "image") {
    const img = state.assets.assets.find(a => `asset:${a.id}` === parsed.data.backdrop.image);
    if (!img || img.kind !== "image") problems.push(`stage backdrop ${parsed.data.backdrop.image ?? "(none)"} is not an image asset`);
  }
  const result = { clip: clipId, stage: parsed.data, formats, problems, choices: STAGE_CHOICES };
  if (!apply) return { ...result, applied: false };
  const r = await doc.patch([{ op: found.clip.stage ? "replace" : "add", path, value: parsed.data }], { actor, registry: service.registry, note: `stage on ${clipId}` });
  return { ...result, applied: true, revision: r.revision };
}
