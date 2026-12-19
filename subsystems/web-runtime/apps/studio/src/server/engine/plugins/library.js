// Template library (spec §5 `template`): ready-made HTML compositions that ship
// with Studio. Each file is an ordinary composition page with its metadata in
//   <script type="application/json" id="studio-template">{…}</script>
// and registers as a `template` plugin, so agents use it exactly like a
// built-in template (`template: "<id>"` with validated params) and can copy
// the file into a document to change it freely.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@appmage/app-sdk/server";
import { wrapComposition } from "../compositions/runtime.js";
import { brandHead, resolveBrand } from "../BrandKit.js";

export const LIBRARY_DIR = fileURLToPath(new URL("../../library/templates/", import.meta.url));
const META = /<script type="application\/json" id="studio-template">([\s\S]*?)<\/script>/;
// Optional: <script id="studio-cues">function studioCues(p, D) { return [{ kind, t, end? }]; }</script>, a pure function of
// the params and duration that the page also calls, so its sounds land on its own clicks. Library templates only
// (first-party files in this folder).
const CUES = /<script id="studio-cues">([\s\S]*?)<\/script>/;
const CUE_KINDS = new Set(["click", "whoosh", "swell", "hit", "hush"]);
function cueFunction(source, file) {
  const m = CUES.exec(source);
  if (!m) return null;
  // eslint-disable-next-line no-new-func
  const fn = new Function("p", "D", `${m[1]}\nreturn studioCues(p, D);`);
  return ({ params, duration }) => {
    let list;
    try { list = fn(params, duration); } catch (err) { throw new Error(`${file}: studioCues failed (${err.message})`); }
    return (Array.isArray(list) ? list : [])
      .filter(c => CUE_KINDS.has(c?.kind) && Number.isFinite(c.t) && c.t >= 0 && c.t <= duration)
      .map(c => ({ kind: c.kind, t: Math.round(c.t * 1000) / 1000, ...(Number.isFinite(c.end) ? { end: Math.round(Math.min(duration, c.end) * 1000) / 1000 } : {}) }))
      .sort((a, b) => a.t - b.t);
  };
}

const MetaSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,80}$/),
  title: z.string().min(1),
  description: z.string().min(1),
  version: z.string().default("1.0.0"),
  defaultDuration: z.number().positive().default(4),
  params: z.record(z.any()).default({}),
  // Brand templates draw with the document's brand kit (plan.brand): CSS variables, fonts and the logo.
  brand: z.boolean().default(false),
  // "one-line": the template draws over the whole frame (a diagram), so captions shown with it keep to one line
  // rather than wrapping up into the drawing (review 2026-12-10).
  captions: z.enum(["one-line"]).optional(),
}).strict();

/**
 * Parameter spec → zod. Spec entries: {type, description?, default?, …}
 * types: string, number, integer, boolean, color, enum (values), point ({x,y}
 * fractions), box ({x,y,w,h} fractions), strings (string[]), list (items: {field: spec}).
 */
export function specToZod(spec, where = "param") {
  const d = spec.description;
  let s;
  switch (spec.type) {
    case "string": s = z.string().max(spec.maxLength ?? 400); break;
    case "number": s = z.number(); if (spec.min !== undefined) s = s.min(spec.min); if (spec.max !== undefined) s = s.max(spec.max); break;
    case "integer": s = z.number().int(); if (spec.min !== undefined) s = s.min(spec.min); if (spec.max !== undefined) s = s.max(spec.max); break;
    case "boolean": s = z.boolean(); break;
    case "color": s = z.string().regex(/^#[0-9a-fA-F]{3,8}$|^rgba?\([\d\s.,%]+\)$/, "a CSS color like #19c3ff"); break;
    case "enum": s = z.enum(spec.values); break;
    case "point": s = z.object({ x: z.number().min(-1).max(2), y: z.number().min(-1).max(2) }).strict(); break;
    case "box": s = z.object({ x: z.number().min(-1).max(2), y: z.number().min(-1).max(2), w: z.number().min(0).max(3), h: z.number().min(0).max(3) }).strict(); break;
    case "strings": s = z.array(z.string().max(spec.maxLength ?? 200)).max(spec.maxItems ?? 20); break;
    case "list": s = z.array(z.object(Object.fromEntries(Object.entries(spec.items ?? {}).map(([k, v]) => [k, specToZod(v, `${where}.${k}`)]))).strict()).max(spec.maxItems ?? 20); break;
    default: throw new Error(`${where}: unknown parameter type '${spec.type}'`);
  }
  if (spec.default !== undefined) s = s.default(spec.default);
  else if (!spec.required) s = s.optional();
  return d ? s.describe(d) : s;
}

/** sha256 of a template file's source: what Studio reports as loaded and what a host compares before pushing a copy. */
export function templateSha(source) { return createHash("sha256").update(source).digest("hex"); }

/** Parse one template file and register it (replacing an earlier registration of the same id when `replace`). */
function registerTemplate(registry, file, source, { replace = false } = {}) {
  const match = META.exec(source);
  if (!match) throw new Error("no <script type=\"application/json\" id=\"studio-template\"> metadata");
  const meta = MetaSchema.parse(JSON.parse(match[1]));
  const params = z.object(Object.fromEntries(Object.entries(meta.params).map(([k, v]) => [k, specToZod(v, k)]))).strict();
  const cues = cueFunction(source, file);
  registry.register({ id: meta.id, kind: "template", title: meta.title, description: meta.description, version: meta.version }, params, {
    defaultDuration: meta.defaultDuration,
    library: { file, sha256: templateSha(source) },
    brand: meta.brand,
    ...(meta.captions ? { captions: meta.captions } : {}),
    ...(cues ? { cues } : {}),
    html: ({ params: p, width, height, duration, locale, fps = 30, assets = {}, brand, safe }) => {
      const html = wrapComposition(source, { width, height, fps, duration, locale, params: p, assets, safe });
      return meta.brand ? html.replace(/<head[^>]*>/i, m => `${m}\n${brandHead(brand ?? resolveBrand({}))}`) : html;
    },
  }, { replace });
  return meta.id;
}

/**
 * Load every library template into the registry; one bad file never blocks the rest. The result remembers each
 * file's size, mtime and hash, so refreshTemplateLibrary can reload only what changed on disk.
 */
export async function loadTemplateLibrary(registry, { dir = LIBRARY_DIR, log } = {}) {
  const library = { dir, loaded: [], errors: [], files: {} };
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith(".html")).sort(); } catch (err) {
    if (err.code !== "ENOENT") library.errors.push(`library: ${err.message}`);
    return library;
  }
  for (const file of files) {
    const s = await stat(path.join(dir, file)).catch(() => null);
    try {
      const source = await readFile(path.join(dir, file), "utf8");
      const id = registerTemplate(registry, file, source);
      library.files[file] = { size: s?.size, mtimeMs: s?.mtimeMs, sha256: templateSha(source), id };
      library.loaded.push(id);
    } catch (err) {
      library.files[file] = { size: s?.size, mtimeMs: s?.mtimeMs, error: err.message };
      library.errors.push(`library ${file}: ${err.message}`);
      log?.warn?.("template not loaded", { file, error: err.message });
    }
  }
  return library;
}

/**
 * Reload the library templates whose file changed since `library` was loaded (size or mtime, then the hash), and
 * load new files. A changed template replaces its registration, so its new parameters apply at once without a
 * restart. A file that no longer parses keeps the last good registration and is reported in library.errors.
 * Returns the ids that changed.
 */
export async function refreshTemplateLibrary(registry, library, { log } = {}) {
  const changed = [];
  let files = [];
  try { files = (await readdir(library.dir)).filter(f => f.endsWith(".html")).sort(); } catch { return changed; }
  for (const file of files) {
    const s = await stat(path.join(library.dir, file)).catch(() => null);
    const known = library.files[file];
    if (!s || (known && known.size === s.size && known.mtimeMs === s.mtimeMs)) continue;
    let source;
    try { source = await readFile(path.join(library.dir, file), "utf8"); } catch { continue; }
    const sha256 = templateSha(source);
    if (known?.sha256 === sha256) { library.files[file] = { ...known, size: s.size, mtimeMs: s.mtimeMs }; continue; }
    try {
      const id = registerTemplate(registry, file, source, { replace: true });
      library.files[file] = { size: s.size, mtimeMs: s.mtimeMs, sha256, id };
      library.errors = library.errors.filter(e => !e.startsWith(`library ${file}:`));
      if (!library.loaded.includes(id)) library.loaded.push(id);
      changed.push(id);
      log?.info?.("template reloaded", { file, id });
    } catch (err) {
      library.files[file] = { ...(known ?? {}), size: s.size, mtimeMs: s.mtimeMs, error: err.message };
      library.errors = [...library.errors.filter(e => !e.startsWith(`library ${file}:`)), `library ${file}: ${err.message}`];
      log?.warn?.("template not reloaded", { file, error: err.message });
    }
  }
  return changed;
}
