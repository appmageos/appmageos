// Track regions, one set of commands for every track kind (engine/Regions.js; engine spec "Track regions"):
// list, add, change, remove, migrate; plus the captions document switch (from / burn-in), the first user of the
// model together with the caption plate. Each change is one patch of presentation.regions, then the regions are
// resolved on the compiled timeline of every format and returned with their seconds.
import { compile, CompileError } from "../engine/Compiler.js";
import { RegionSchema, REGION_KINDS, REGION_KIND_IDS, migrateRegions } from "../engine/Regions.js";

function describeKinds() {
  return REGION_KIND_IDS.map(kind => ({ kind, audio: Boolean(REGION_KINDS[kind].audio), set: Object.keys(REGION_KINDS[kind].set.shape) }));
}

/** The regions of a document, resolved per format: [{id, kind|track, start, end, off?, set?}], plus what each kind can set. */
async function resolved(service, state) {
  const formats = {};
  for (const f of state.document.formats) {
    try {
      const plan = compile(state, service.registry, { formatId: f.id });
      formats[f.id] = { ok: true, regions: plan.regions ?? [] };
    } catch (err) {
      if (!(err instanceof CompileError)) throw err;
      formats[f.id] = { ok: false, problems: err.problems };
    }
  }
  return formats;
}

function invalid(StudioError, err) {
  return new StudioError("STUDIO_INVALID_INPUT", `region: ${err.issues?.map(i => `${i.path.join(".") || "region"}: ${i.message}`).join("; ") ?? err.message}`);
}

export async function regionList(service, StudioError, { project }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const legacy = (state.presentation.scenes ?? []).filter(s => s.music).map(s => s.id);
  return { regions: state.presentation.regions ?? [], kinds: describeKinds(), formats: await resolved(service, state),
    ...(legacy.length ? { legacySceneMusic: legacy } : {}) };
}

async function write(service, StudioError, doc, state, regions, { actor, ifRevision, note }) {
  const ops = [{ op: state.presentation.regions ? "replace" : "add", path: "/presentation/regions", value: regions }];
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note });
  const after = await doc.state(service.registry);
  return { revision: r.revision, regions: after.presentation.regions ?? [], formats: await resolved(service, after) };
}

export async function regionAdd(service, StudioError, { project, region, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  let parsed;
  try { parsed = RegionSchema.parse(region); } catch (err) { throw invalid(StudioError, err); }
  const regions = state.presentation.regions ?? [];
  if (regions.some(r => r.id === parsed.id)) throw new StudioError("STUDIO_INVALID_INPUT", `region ${parsed.id} exists; change it or pick another id`);
  return write(service, StudioError, doc, state, [...regions, parsed], { actor, ifRevision, note: `region ${parsed.id} (${parsed.kind ?? parsed.track}${parsed.off ? " off" : ""})` });
}

/** Change a region: the fields given replace the region's own (`set` replaces as a whole; `off: false` clears off). */
export async function regionChange(service, StudioError, { project, id, change, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const regions = state.presentation.regions ?? [];
  const i = regions.findIndex(r => r.id === id);
  if (i < 0) throw new StudioError("STUDIO_NOT_FOUND", `no region ${id}`);
  const next = { ...regions[i], ...change, id };
  if (change.off === false) delete next.off;
  if (change.kind) delete next.track;
  if (change.track) delete next.kind;
  let parsed;
  try { parsed = RegionSchema.parse(next); } catch (err) { throw invalid(StudioError, err); }
  return write(service, StudioError, doc, state, regions.map((r, j) => (j === i ? parsed : r)), { actor, ifRevision, note: `region ${id} changed` });
}

export async function regionRemove(service, StudioError, { project, id, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const regions = state.presentation.regions ?? [];
  if (!regions.some(r => r.id === id)) throw new StudioError("STUDIO_NOT_FOUND", `no region ${id}`);
  return write(service, StudioError, doc, state, regions.filter(r => r.id !== id), { actor, ifRevision, note: `region ${id} removed` });
}

/** Rewrite the older per-scene music settings (presentation.scenes[].music) as music regions; the sound is unchanged. */
export async function regionMigrate(service, StudioError, { project, actor, ifRevision }) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const { state: next, moved } = migrateRegions(state);
  if (!moved) return { moved: 0, revision: state.revision, regions: state.presentation.regions ?? [] };
  const ops = [{ op: state.presentation.regions ? "replace" : "add", path: "/presentation/regions", value: next.presentation.regions },
    { op: "replace", path: "/presentation/scenes", value: next.presentation.scenes }];
  const r = await doc.patch(ops, { actor: actor ?? "unknown", ifRevision, registry: service.registry, note: `scene music as ${moved} regions` });
  const after = await doc.state(service.registry);
  return { moved, revision: r.revision, regions: after.presentation.regions ?? [], formats: await resolved(service, after) };
}

/**
 * The captions document switch: where cues come from (narration, takes, all, or none) and whether they are burned
 * into the picture. Every render writes the cues as SRT and WebVTT beside the video either way.
 */
export async function captionsSet(service, StudioError, { project, from, burnIn, actor, ifRevision }) {
  if (from === undefined && burnIn === undefined) throw new StudioError("STUDIO_INVALID_INPUT", "give from or burnIn");
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const value = { ...(state.presentation.captions ?? {}), ...(from !== undefined ? { from } : {}), ...(burnIn !== undefined ? { burnIn } : {}) };
  const r = await doc.patch([{ op: "replace", path: "/presentation/captions", value }], { actor: actor ?? "unknown", ifRevision, registry: service.registry,
    note: `captions ${value.from}${value.burnIn ? "" : " (not burned in)"}` });
  return { revision: r.revision, captions: value };
}
