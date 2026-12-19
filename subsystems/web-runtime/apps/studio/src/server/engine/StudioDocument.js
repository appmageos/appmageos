// Studio Document store (spec §7.2): a directory with document.json,
// assets.json, structure.json, timeline.json, media/, compositions/,
// renders/ and history/. All I/O is async; mutations are serialized with a
// file lock, validated before they are written, recorded with their actor,
// and undoable.
import path from "node:path";
import { createHash } from "node:crypto";
import { readFile, copyFile, readdir, rename, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { writeJsonAtomic, readJsonSafe, withFileLock, ensureDir, writeAtomic } from "@appmage/app-sdk/server";
import {
  DOCUMENT_SCHEMA_VERSION, DocumentHeaderSchema, AssetsSchema, StructureSchema, PresentationSchema, AssetSchema, formatZodError,
} from "./schemas.js";
import { applyPatch } from "./jsonPatch.js";
import { DerivationGraph } from "./DerivationGraph.js";

const LAYERS = Object.freeze({
  document: { file: "document.json", schema: DocumentHeaderSchema },
  assets: { file: "assets.json", schema: AssetsSchema },
  structure: { file: "structure.json", schema: StructureSchema },
  presentation: { file: "timeline.json", schema: PresentationSchema },
});

/**
 * The presentation layer's own checks (validateState): ids, plugins and their params, templates, clip kinds. Without
 * assetIds/beatIds (null) references to assets and beats are not checked, so a timeline can be validated before it
 * meets a document (showcase build-cut on the host, 2026-12-11: two refusals each cost an test laptop round trip).
 * @returns {string[]} problems, worded as a patch refusal words them
 */
/**
 * The shorthands a patch's author writes for a clip, put in the document's own form before validation (showcase
 * s09d 2026-12-11: the Assistant wrote "asset": "photo-1" and "after": "c-title"; the first was accepted and broke
 * the next compile, the second refused the patch, each a failed step on screen):
 *   asset "photo-1" that names an asset of the document -> "asset:photo-1";
 *   after / with / until "c-title"                        -> { clip: "c-title" }.
 * Returns what it changed, as warnings for the result.
 */
export function normalizeClipShorthands(state) {
  const ids = new Set((state?.assets?.assets ?? []).map(a => a.id));
  const changed = [];
  for (const t of state?.presentation?.tracks ?? []) {
    for (const c of t?.clips ?? []) {
      if (!c || typeof c !== "object") continue;
      if (typeof c.asset === "string" && !c.asset.includes(":") && ids.has(c.asset)) { changed.push(`clip ${c.id}: asset ${c.asset} read as asset:${c.asset}`); c.asset = `asset:${c.asset}`; }
      for (const k of ["after", "with", "until"]) {
        if (typeof c[k] === "string" && c[k]) { changed.push(`clip ${c.id}: ${k} "${c[k]}" read as {clip: "${c[k]}"}`); c[k] = { clip: c[k] }; }
      }
    }
  }
  return changed;
}

export function presentationErrors(presentation, { registry = null, assetIds = null, assetKinds = new Map(), beatIds = null } = {}) {
  const errors = [];
  const trackIds = new Set();
  const clipIds = new Set();
  for (const t of presentation.tracks) {
    if (trackIds.has(t.id)) errors.push(`presentation: duplicate track id ${t.id}`);
    trackIds.add(t.id);
    for (const c of t.clips) {
      if (clipIds.has(c.id)) errors.push(`presentation: duplicate clip id ${c.id}`);
      clipIds.add(c.id);
      if (assetIds && c.asset?.startsWith("asset:") && !assetIds.has(c.asset.slice(6))) errors.push(`presentation: clip ${c.id} references unknown ${c.asset}`);
      if (typeof c.asset === "string" && !c.asset.includes(":")) errors.push(`presentation: clip ${c.id} asset "${c.asset}" is not a reference: write asset:<id> (an id from assets) or library:<id>`);
      if (beatIds && c.beat && !beatIds.has(c.beat)) errors.push(`presentation: clip ${c.id} references unknown beat ${c.beat}`);
      if (typeof c.in === "number" && typeof c.out === "number" && c.out <= c.in) errors.push(`presentation: clip ${c.id} has out <= in`);
      if (t.kind === "composition" && !c.template && !c.asset) errors.push(`presentation: composition clip ${c.id} needs a template or a composition asset`);
      if (t.kind === "composition" && c.asset?.startsWith("asset:") && assetKinds.has(c.asset.slice(6)) && assetKinds.get(c.asset.slice(6)) !== "composition") {
        errors.push(`presentation: composition clip ${c.id} uses ${c.asset}, which is not an HTML composition`);
      }
      if (t.kind !== "composition" && !c.asset) errors.push(`presentation: ${t.kind} clip ${c.id} needs an asset`);
      if (registry) {
        if (c.template && !registry.has(c.template)) errors.push(`presentation: clip ${c.id} uses unknown template ${c.template}`);
        // the compiler parses these same params; checking them here refuses the patch instead of a compile failing later
        else if (c.template && registry.get(c.template).manifest.kind === "template") {
          try { registry.parseParams(c.template, c.params); } catch (err) { errors.push(`presentation: clip ${c.id} template ${c.template} params: ${err.issues ? formatZodError(err).join("; ") : err.message}`); }
        }
        for (const e of [...c.effects, ...(c.transitionIn ? [c.transitionIn] : [])]) {
          if (!registry.has(e.plugin)) errors.push(`presentation: clip ${c.id} uses unknown plugin ${e.plugin}`);
          else { try { registry.parseParams(e.plugin, e.params); } catch (err) { errors.push(`presentation: clip ${c.id} ${e.plugin} params: ${err.issues ? formatZodError(err).join("; ") : err.message}`); } }
        }
      }
    }
  }
  return errors;
}

const isTemplateParamsError = e => / template \S+ params: /.test(e);

export class StudioDocumentError extends Error {
  constructor(message, { code = "INVALID", problems = [], later } = {}) {
    super(message);
    this.name = "StudioDocumentError";
    this.code = code;
    this.problems = problems;
    if (later) this.later = later;
  }
}

export function revisionOf(state) {
  const h = createHash("sha256");
  for (const layer of Object.keys(LAYERS)) h.update(JSON.stringify(state[layer] ?? null));
  return h.digest("hex");
}

async function sha256File(file) {
  const h = createHash("sha256");
  await new Promise((resolve, reject) => {
    createReadStream(file).on("data", d => h.update(d)).on("end", resolve).on("error", reject);
  });
  return h.digest("hex");
}

export class StudioDocument {
  /** Counts every write of any document, so a search of titles rebuilds only after one. */
  static changes = 0;
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.lockPath = path.join(this.dir, ".studio.lock");
  }

  static async create(dir, { id, title, kind = "video", fps = 30, formats, locale = "en", links = {} }, { actor = "unknown", registry } = {}) {
    const doc = new StudioDocument(dir);
    const now = new Date().toISOString();
    const state = {
      document: {
        schemaVersion: DOCUMENT_SCHEMA_VERSION, id: id ?? path.basename(doc.dir).replace(/\.amstudio$/, ""), title, kind, fps,
        formats: formats?.length ? formats : [{ id: "wide", width: 1920, height: 1080 }],
        style: { locale }, outputs: [], links, createdAt: now, updatedAt: now,
      },
      assets: { assets: [] },
      structure: { scenes: [] },
      presentation: { tracks: [], captions: { from: "none" }, overrides: {} },
    };
    await ensureDir(doc.dir);
    for (const sub of ["media", "compositions", "renders", "history", "events"]) await ensureDir(path.join(doc.dir, sub));
    return withFileLock(doc.lockPath, async () => {
      const existing = await readJsonSafe(path.join(doc.dir, LAYERS.document.file), null);
      if (existing) throw new StudioDocumentError(`a Studio Document already exists at ${doc.dir}`, { code: "EXISTS" });
      const checked = doc.validateState(state, registry);
      if (checked.errors.length) throw new StudioDocumentError("new document is invalid", { problems: checked.errors });
      await doc._writeState(checked.state);
      await doc._appendHistory({ actor, action: "create", revision: revisionOf(checked.state) }, checked.state);
      return doc;
    });
  }

  async exists() {
    return Boolean(await readJsonSafe(path.join(this.dir, LAYERS.document.file), null));
  }

  async read() {
    const state = {};
    for (const [layer, { file }] of Object.entries(LAYERS)) {
      const value = await readJsonSafe(path.join(this.dir, file), null);
      if (value === null) throw new StudioDocumentError(`missing ${file} in ${this.dir}`, { code: "NOT_FOUND" });
      state[layer] = value;
    }
    return state;
  }

  /** Full state + revision + validation problems (errors block writes; warnings don't). */
  async state(registry) {
    const raw = await this.read();
    const checked = this.validateState(raw, registry);
    return { revision: revisionOf(raw), dir: this.dir, ...raw, errors: checked.errors, warnings: checked.warnings };
  }

  validateState(raw, registry) {
    const errors = [];
    const warnings = [];
    const state = {};
    for (const [layer, { schema }] of Object.entries(LAYERS)) {
      const r = schema.safeParse(raw[layer]);
      if (!r.success) errors.push(...formatZodError(r.error).map(e => `${layer}.${e}`));
      else state[layer] = r.data;
    }
    if (errors.length) return { state: raw, errors, warnings };

    const assetIds = new Set();
    const assetKinds = new Map();
    for (const a of state.assets.assets) {
      if (assetIds.has(a.id)) errors.push(`assets: duplicate id ${a.id}`);
      assetIds.add(a.id);
      assetKinds.set(a.id, a.kind);
    }
    errors.push(...new DerivationGraph(state.assets.assets).validate().map(p => `assets: ${p}`));

    const beatIds = new Set();
    const sceneIds = new Set();
    for (const s of state.structure.scenes) {
      if (sceneIds.has(s.id)) errors.push(`structure: duplicate scene id ${s.id}`);
      sceneIds.add(s.id);
      for (const b of s.beats) {
        if (beatIds.has(b.id)) errors.push(`structure: duplicate beat id ${b.id}`);
        beatIds.add(b.id);
        if (b.visual?.asset?.startsWith("asset:") && !assetIds.has(b.visual.asset.slice(6))) errors.push(`structure: beat ${b.id} references unknown ${b.visual.asset}`);
        for (const c of b.claims) if (!c.sources.length) warnings.push(`structure: beat ${b.id} has an unsourced claim: "${c.text.slice(0, 60)}"`);
      }
    }

    const formatIds = new Set(state.document.formats.map(f => f.id));
    errors.push(...presentationErrors(state.presentation, { registry, assetIds, assetKinds, beatIds }));
    for (const o of state.document.outputs) {
      for (const f of o.formats) if (!formatIds.has(f)) errors.push(`document: output ${o.id} references unknown format ${f}`);
      if (registry && !registry.has(o.exporter)) errors.push(`document: output ${o.id} uses unknown exporter ${o.exporter}`);
    }
    return { state, errors, warnings };
  }

  /**
   * Apply an RFC 6902 patch to the combined state {document, assets, structure, presentation}.
   * All-or-nothing: the result must validate before anything is written.
   */
  async patch(ops, { actor = "unknown", ifRevision, registry, note, action = "patch", meta = {} } = {}) {
    return withFileLock(this.lockPath, async () => {
      const before = await this.read();
      const rev = revisionOf(before);
      if (ifRevision && ifRevision !== rev) throw new StudioDocumentError("document changed since it was read", { code: "CONFLICT", problems: [`current revision ${rev}`] });
      let after;
      try { after = applyPatch(before, ops); } catch (err) { throw new StudioDocumentError(err.message, { code: "PATCH" }); }
      after.document.updatedAt = new Date().toISOString();
      this._markStale(before, after);
      const read = normalizeClipShorthands(after);
      const checked = this.validateState(after, registry);
      // A template's params that were already invalid before this patch (the template changed under the document) do not
      // block it, so the patch that fixes them, or an unrelated one, still lands; a patch that adds a bad param is refused.
      let blocking = checked.errors;
      if (blocking.some(isTemplateParamsError)) {
        const earlier = new Set(this.validateState(before, registry).errors.filter(isTemplateParamsError));
        blocking = blocking.filter(e => !isTemplateParamsError(e) || !earlier.has(e));
      }
      if (blocking.length) throw new StudioDocumentError("patch would make the document invalid", { problems: blocking });
      await this._writeState(checked.state);
      const revision = revisionOf(checked.state);
      await this._appendHistory({ actor, action, note, ops, from: rev, revision, ...meta }, checked.state);
      return { revision, warnings: [...read, ...(checked.warnings ?? [])] };
    });
  }

  /** Assets whose derivation inputs changed make their dependants stale. */
  _markStale(before, after) {
    const prev = new Map(before.assets.assets.map(a => [a.id, JSON.stringify({ m: a.media, s: a.sha256, d: a.derivation?.inputs })]));
    const changed = after.assets.assets.filter(a => prev.has(a.id) && prev.get(a.id) !== JSON.stringify({ m: a.media, s: a.sha256, d: a.derivation?.inputs })).map(a => a.id);
    if (!changed.length) return;
    const stale = new Set(new DerivationGraph(after.assets.assets).staleAfter(changed));
    for (const a of after.assets.assets) if (stale.has(a.id)) a.stale = true;
  }

  /**
   * Copy a file into media/ under its content hash and register it as an asset.
   * @returns the asset entry
   */
  async importMedia(sourcePath, { id, kind, license, facts = {}, derivation, actor = "unknown", registry } = {}) {
    const sha = await sha256File(sourcePath);
    const ext = path.extname(sourcePath).toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
    const rel = path.join("media", `sha256-${sha}${ext}`);
    const dest = path.join(this.dir, rel);
    const size = (await stat(sourcePath)).size;
    try { await stat(dest); } catch { const tmp = `${dest}.tmp-${process.pid}`; await copyFile(sourcePath, tmp); await rename(tmp, dest); }
    const asset = AssetSchema.parse({
      id: id ?? `a-${sha.slice(0, 12)}`, kind, media: rel, sha256: sha, facts: { bytes: size, ...facts },
      license: license ?? { id: "unknown" }, ...(derivation ? { derivation } : {}),
    });
    const state = await this.read();
    const idx = state.assets.assets.findIndex(a => a.id === asset.id);
    const op = idx >= 0 ? { op: "replace", path: `/assets/assets/${idx}`, value: asset } : { op: "add", path: "/assets/assets/-", value: asset };
    await this.patch([op], { actor, registry, note: `import ${path.basename(sourcePath)}` });
    return asset;
  }

  async writeCompositionFile(name, html) {
    const safe = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_");
    const rel = path.join("compositions", safe);
    await writeAtomic(path.join(this.dir, rel), html);
    return rel;
  }

  async history({ limit = 50 } = {}) {
    const files = (await readdir(path.join(this.dir, "history"))).filter(f => /^\d{6}\.json$/.test(f)).sort();
    const out = [];
    for (const f of files.slice(-limit)) {
      const entry = await readJsonSafe(path.join(this.dir, "history", f), null);
      if (entry) out.push({ seq: Number(f.slice(0, 6)), actor: entry.actor, action: entry.action, note: entry.note, at: entry.at, revision: entry.revision, ...(entry.reverts ? { reverts: entry.reverts } : {}) });
    }
    return out;
  }

  /**
   * Selective undo (UI spec §5 projectRevert): put back what one history entry changed, if nothing changed those
   * places since. Otherwise STUDIO_REVERT_CONFLICT names the later entries that did; nothing is written. The revert
   * is itself an entry (action "revert", reverts: seq), so reverting it redoes the change.
   */
  async revert(seq, { actor = "unknown", registry } = {}) {
    const dir = path.join(this.dir, "history");
    const files = (await readdir(dir)).filter(f => /^\d{6}\.json$/.test(f)).sort();
    const at = files.findIndex(f => Number(f.slice(0, 6)) === seq);
    if (at < 1) throw new StudioDocumentError(at === 0 ? "the first entry made the document and cannot be reverted" : `no history entry ${seq}`, { code: at === 0 ? "REVERT_FIRST" : "NOT_FOUND" });
    const [before, entry] = await Promise.all([files[at - 1], files[at]].map(f => readJsonSafe(path.join(dir, f), null)));
    const changed = diffPaths(before.state, entry.state);
    if (!changed.length) throw new StudioDocumentError(`entry ${seq} changed nothing`, { code: "NOTHING_TO_REVERT" });
    const current = await this.read();
    const moved = changed.filter(p => JSON.stringify(pointerGet(current, p)) !== JSON.stringify(pointerGet(entry.state, p)));
    if (moved.length) {
      const later = [];
      for (let i = at + 1; i < files.length; i++) {
        const [a, b] = await Promise.all([files[i - 1], files[i]].map(f => readJsonSafe(path.join(dir, f), null)));
        const touched = diffPaths(a.state, b.state);
        if (touched.some(t => moved.some(m => t === m || t.startsWith(`${m}/`) || m.startsWith(`${t}/`)))) later.push({ seq: Number(files[i].slice(0, 6)), actor: b.actor, action: b.action, note: b.note });
      }
      throw new StudioDocumentError(`entry ${seq} cannot be reverted: ${later.length ? `later changes (${later.map(l => `#${l.seq} by ${l.actor}`).join(", ")})` : "later changes"} touched the same places`,
        { code: "REVERT_CONFLICT", problems: moved.slice(0, 20), later });
    }
    const ops = changed.map(p => {
      const value = pointerGet(before.state, p);
      if (value === undefined) return { op: "remove", path: p };
      return { op: pointerGet(current, p) === undefined ? "add" : "replace", path: p, value };
    });
    return this.patch(ops, { actor, registry, ifRevision: revisionOf(current), note: `revert #${seq}${entry.note ? ` (${entry.note})` : ""}`, action: "revert", meta: { reverts: seq } });
  }

  /** Restore the state before the latest mutation, recorded as a new history entry. */
  async undo({ actor = "unknown" } = {}) {
    return withFileLock(this.lockPath, async () => {
      const files = (await readdir(path.join(this.dir, "history"))).filter(f => /^\d{6}\.json$/.test(f)).sort();
      if (files.length < 2) throw new StudioDocumentError("nothing to undo", { code: "NOTHING_TO_UNDO" });
      const current = await readJsonSafe(path.join(this.dir, "history", files[files.length - 1]), null);
      const target = current?.action === "undo" && current.restores !== undefined
        ? files.findIndex(f => Number(f.slice(0, 6)) === current.restores) - 1
        : files.length - 2;
      if (target < 0) throw new StudioDocumentError("nothing to undo", { code: "NOTHING_TO_UNDO" });
      const snap = await readJsonSafe(path.join(this.dir, "history", files[target]), null);
      await this._writeState(snap.state);
      const revision = revisionOf(snap.state);
      await this._appendHistory({ actor, action: "undo", restores: Number(files[target].slice(0, 6)), revision }, snap.state);
      return { revision };
    });
  }

  async _writeState(state) {
    for (const [layer, { file }] of Object.entries(LAYERS)) await writeJsonAtomic(path.join(this.dir, file), state[layer]);
    StudioDocument.changes += 1;
  }

  async _appendHistory(entry, state) {
    const dir = path.join(this.dir, "history");
    await ensureDir(dir);
    const files = (await readdir(dir)).filter(f => /^\d{6}\.json$/.test(f)).sort();
    const seq = files.length ? Number(files[files.length - 1].slice(0, 6)) + 1 : 1;
    await writeJsonAtomic(path.join(dir, `${String(seq).padStart(6, "0")}.json`), { ...entry, at: new Date().toISOString(), state });
  }

  resolveMedia(rel) {
    const abs = path.resolve(this.dir, rel);
    if (!abs.startsWith(this.dir + path.sep)) throw new StudioDocumentError(`media path escapes the document: ${rel}`, { code: "PATH" });
    return abs;
  }

  async readText(rel) { return readFile(this.resolveMedia(rel), "utf8"); }
}

// ── selective revert helpers ──

const escapePointer = k => String(k).replace(/~/g, "~0").replace(/\//g, "~1");
const IGNORED = new Set(["/document/updatedAt"]);

/** JSON pointers where a and b differ: down to leaves, except an array whose length changed counts as one place. */
export function diffPaths(a, b, base = "") {
  if (IGNORED.has(base)) return [];
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const object = v => v && typeof v === "object" && !Array.isArray(v);
  if (object(a) && object(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => diffPaths(a[k], b[k], `${base}/${escapePointer(k)}`));
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.flatMap((v, i) => diffPaths(v, b[i], `${base}/${i}`));
  return [base];
}

export function pointerGet(obj, pointer) {
  let cur = obj;
  for (const raw of pointer.split("/").slice(1)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[raw.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return cur;
}
