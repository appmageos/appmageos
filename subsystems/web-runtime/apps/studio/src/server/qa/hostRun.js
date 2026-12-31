// Running the QA gate on a workstation, without a Studio session: the document state (os-cfg studio state --json),
// compiled here with this checkout's engine, plus what the workstation has of the media -- a preview bundle (take
// proxies and the master mix, `just studio-preview`), a finished render, and the backed-up takes (take.mp4,
// take-events.jsonl, speech.json by asset). `just showcase check --qa` and `os-cfg studio qa` share runQa; this is
// the input-gathering half for the host. Everything is read-only.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { compile } from "../engine/Compiler.js";
import { createDefaultRegistry } from "../engine/plugins/builtins.js";
import { loadTemplateLibrary } from "../engine/plugins/library.js";
import { runProcess } from "../render/MediaProbe.js";
import { runQa } from "./QaGate.js";
import { speechMap, soundIntervals } from "./speech.js";
import { engineFiles, engineFingerprint } from "./engineHash.js";

const quiet = { warn() {}, info() {}, debug() {}, error() {} };
const readJson = async f => JSON.parse(await readFile(f, "utf8"));

/** Compiles a state with this checkout's engine. */
export async function compileState(state, { format } = {}) {
  const registry = createDefaultRegistry();
  await loadTemplateLibrary(registry, { log: quiet });
  return compile(state, registry, { formatId: format ?? state.document.formats[0].id });
}

/** A preview bundle folder (or its parent with a `current` pointer): {dir, meta, proxies: Map, mix}. */
export async function loadBundle(dir) {
  let d = dir;
  const pointer = await readFile(path.join(dir, "current"), "utf8").catch(() => null);
  if (pointer) d = path.join(dir, pointer.trim());
  const meta = await readJson(path.join(d, "plan.json"));
  const proxies = new Map(Object.entries(meta.media ?? {}).map(([media, rel]) => [media, path.join(d, rel)]));
  // overlay pages (compositions/*.html) by clip id, for the backdrop check
  const overlayPages = new Map();
  for (const [clip, o] of Object.entries(meta.overlays ?? {})) if (!clip.includes("~") && o?.url) { const html = await readFile(path.join(d, o.url), "utf8").catch(() => null); if (html) overlayPages.set(clip, html); }
  return { dir: d, meta, proxies, mix: meta.audio?.mix ? path.join(d, meta.audio.mix) : null, overlayPages };
}

/** Backed-up takes by asset content hash: Map sha256 -> {dir, file} (manifest sha256 or the studio sha). */
export async function indexBackups(root) {
  const out = new Map();
  const visit = async (dir, depth) => {
    const m = await readJson(path.join(dir, "manifest.json")).catch(() => null);
    for (const f of m?.files ?? []) if (f.kind === "raw-take") for (const h of [f.sha256, f.studioSha256]) if (h && !out.has(h)) out.set(h, { dir, file: path.join(dir, f.file) });
    if (depth > 2) return;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && !e.name.startsWith(".")) await visit(path.join(dir, e.name), depth + 1);
  };
  if (root) await visit(root, 0);
  return out;
}

/** Take events (take-events.jsonl) with `v` seconds on the video clock, from the take's clock facts. */
export function eventsOnVideoClock(lines, clock) {
  const base = Number(clock?.baseTimeMonotonicNs);
  return lines.map(e => ({ ...e, ...(Number.isFinite(base) && Number.isFinite(e.t) ? { v: (e.t * 1e6 - base) / 1e9 } : {}) })).filter(e => Number.isFinite(e.v));
}

/**
 * Speech maps and events for every take asset in the state that has a backed-up copy (same content), else (speech)
 * the take's own media when `mediaDir` holds it. Returns {speech: Map, events: Map, sources: {asset: where}}.
 */
export async function takeFacts(state, { backups, mediaDir, run = runProcess } = {}) {
  const speech = new Map(), events = new Map(), sources = {}, files = new Map();
  for (const a of state.assets?.assets ?? []) {
    const take = a.facts?.take;
    if (!take) continue;
    const b = backups?.get(a.sha256);
    let sound = null;
    if (b) {
      const cached = await readJson(path.join(b.dir, "speech.json")).catch(() => null);
      sound = cached?.sound ?? await soundIntervals(b.file, { run });
      const lines = (await readFile(path.join(b.dir, "take-events.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (lines.length) events.set(a.id, eventsOnVideoClock(lines, take.clock));
      sources[a.id] = `backup ${path.basename(b.dir)}`;
      files.set(a.id, b.file);
    } else if (mediaDir && a.media) {
      files.set(a.id, path.join(mediaDir, a.media));
      sound = await soundIntervals(path.join(mediaDir, a.media), { run });
      if (sound) sources[a.id] = "document media";
    }
    if (sound) speech.set(a.id, speechMap(sound, take));
    else sources[a.id] = "no audio found";
  }
  return { speech, events, sources, files };
}

/** Engine fingerprints of the working tree and of a git revision of the same files. */
export async function hostEngine({ repo, studioRel = "subsystems/web-runtime/apps/studio", rev = "HEAD", run = runProcess } = {}) {
  const files = await engineFiles();
  const actual = await engineFingerprint({ files });
  const committed = await engineFingerprint({ files, read: async rel => { const r = await run("git", ["-C", repo, "show", `${rev}:${path.posix.join(studioRel, rel)}`]); return r.code === 0 ? r.stdout : null; } });
  return { actual: actual.hash, expected: committed.hash, expectedFrom: `git ${rev}` };
}

/** Gathers the inputs and runs the gate. `expected` and `range` may be functions of the compiled plan. */
export async function runHostQa({ state, format, bundle, render, backupRoot, mediaDir, looks, catalogue, expected, names = [], engine, only, skip, options, range: rangeOf, scene, trims, rules, run = runProcess }) {
  const plan = await compileState(state, { format });
  const b = bundle ? await loadBundle(bundle) : null;
  const facts = await takeFacts(state, { backups: await indexBackups(backupRoot), mediaDir, run });
  const media = render ? { render } : b ? { proxies: b.proxies, mix: b.mix } : null;
  const range = rangeOf ? (typeof rangeOf === "function" ? rangeOf(plan) : rangeOf) : b?.meta?.range ? { from: b.meta.range.from, to: b.meta.range.to } : undefined;
  const report = await runQa({ rules: rules ?? state.presentation?.qa?.rules ?? "film", plan, state, range, speech: facts.speech, events: facts.events, looks, catalogue, engine, media, expected: typeof expected === "function" ? expected(plan) : expected, privacy: { names }, run, only, skip, options, scene, trims,
    planKey: b?.meta?.planKey ?? null, overlayPages: b?.overlayPages, takeFiles: facts.files });
  report.inputs = { bundle: b?.dir ?? null, render: render ?? null, takes: facts.sources, compiledHere: true, bundleRevision: b?.meta?.revision ?? null };
  if (b && b.meta.revision && b.meta.revision !== state.revision) report.inputs.note = `the bundle is of revision ${b.meta.revision.slice(0, 8)}, the state is ${String(state.revision).slice(0, 8)}`;
  return { report, plan };
}
