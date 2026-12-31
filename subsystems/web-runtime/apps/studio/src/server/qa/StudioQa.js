// The QA gate inside a Studio session (StudioService delegates here; StudioRpc.qaRun / qaReport and
// `os-cfg studio qa` map onto it). Gathers the inputs from the document (takes' sound, cached by content; take
// events; the latest render of the format), runs the gate and, when asked, the AI review through the central AI
// service; writes the report under renders/qa/. The render path asks `renderGate` before a final render.
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureDir, readJsonSafe } from "@appmage/app-sdk/server";
import { compile } from "../engine/Compiler.js";
import { runProcess } from "../render/MediaProbe.js";
import { runQa, blockers, BEFORE_RENDER } from "./QaGate.js";
import { rulesOf } from "./RuleSets.js";
import { finding } from "./common.js";
import { speechMap, soundIntervals } from "./speech.js";
import { engineFingerprint } from "./engineHash.js";
import { aiReview, beatsOf, cheapestVision, estimate, AI_REVIEW_DEFAULTS } from "./aiReview.js";
import { frameAt } from "./media.js";
import { AUDIO_RULES } from "./checks/audio.js";

const qaDir = doc => path.join(doc.dir, "renders", "qa");
const reportFile = (doc, format) => path.join(qaDir(doc), `latest-${format}.json`);

async function writeAtomic(file, data) {
  await ensureDir(path.dirname(file));
  await writeFile(`${file}.tmp`, JSON.stringify(data, null, 2));
  await rename(`${file}.tmp`, file);
}

let fingerprint = null;
/** This machine's engine fingerprint (computed once per process). */
export const engineActual = () => (fingerprint ??= engineFingerprint().then(r => r.hash).catch(() => null));

/** Studio's QA settings (section "studio": { qa: { ai: {enabled, perRunUsd, perChapterUsd, model, provider} } }). */
export async function qaSettings(service) {
  try {
    const s = await (await service.appServer?.getService?.("OSConfigurationService"))?.getSettings?.("studio");
    return s?.qa && typeof s.qa === "object" ? s.qa : {};
  } catch { return {}; }
}

/** Speech maps of the takes on the timeline, measured once per take content (renders/qa/sound-<sha>.json). */
async function takeSpeech(doc, state, plan, { run, signal }) {
  const used = new Set((plan.layers ?? []).filter(l => l.type === "media").map(l => l.media));
  const out = new Map();
  for (const a of state.assets.assets.filter(x => x.facts?.take && used.has(x.media))) {
    const cache = path.join(qaDir(doc), `sound-${String(a.sha256 ?? a.id).slice(0, 16)}.json`);
    let sound = (await readJsonSafe(cache, null))?.sound ?? null;
    if (!sound && a.facts.hasAudio !== false) {
      sound = await soundIntervals(doc.resolveMedia(a.media), { run, duration: a.facts.duration, signal });
      if (sound) await writeAtomic(cache, { sound, sha256: a.sha256 ?? null });
    }
    if (sound) out.set(a.id, speechMap(sound, a.facts.take));
  }
  return out;
}

async function takeEvents(service, doc, state, plan) {
  const used = new Set((plan.layers ?? []).filter(l => l.type === "media").map(l => l.media));
  const out = new Map();
  for (const a of state.assets.assets.filter(x => x.facts?.take?.events && used.has(x.media))) {
    try { out.set(a.id, await service.readTakeEvents(doc, a.facts.take, { types: ["windows", "window", "director"] })); } catch { /* no event log kept */ }
  }
  return out;
}

/** The vision model the AI review uses: the setting's, else the cheapest priced one the central service can route. */
async function visionModel(service, settings) {
  const inference = await service.appServer?.getService?.("AIInferenceService");
  if (!inference?.chat) return { inference: null, model: null };
  if (settings.provider && settings.model) return { inference, model: cheapestVision([{ provider: settings.provider, model: settings.model }]) };
  const candidates = [];
  const backends = await inference.backendManager?.listBackends?.({}).catch(() => []) ?? [];
  for (const b of backends.filter(x => (x.capabilities ?? []).includes("vision") && x.health !== "unavailable")) {
    const r = await inference.backendManager.resolveBackend({ activity: "vision", preferredBackend: b.id, mode: "fixed" }).catch(() => null);
    if (r?.model) candidates.push({ provider: r.providerId, model: r.model });
  }
  return { inference, model: cheapestVision(candidates) };
}

/**
 * Runs the gate on a document format. Options: render (a render key; default the latest of the format), only /
 * skip (check ids), expect {engine, looks, catalogue, narration}, names (private names), ai (true runs the AI review
 * when the deterministic checks are done; default the setting, never in automation), aiCaps, estimate (AI cost only).
 */
export async function qaRun(service, StudioError, { project, format, render, only, skip, expect = {}, names = [], ai, aiCaps, signal } = {}) {
  const doc = await service.open(project);
  await service.libraryReady?.(doc);
  const state = await doc.state(service.registry);
  if (state.errors.length) throw new StudioError("STUDIO_INVALID_DOCUMENT", "the document has validation errors", { problems: state.errors });
  const formatId = format ?? state.document.formats[0].id;
  const plan = compile(state, service.registry, { formatId });
  const run = (cmd, args, opts) => runProcess(cmd, args, { ...opts, signal });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "studio-qa-"));
  try {
    return await qaRunIn({ service, project, doc, state, plan, formatId, run, scratch, render, only, skip, expect, names, ai, aiCaps, signal });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function qaRunIn({ service, project, doc, state, plan, formatId, run, scratch, render, only, skip, expect, names, ai, aiCaps, signal }) {
  const renders = await service.renderList({ project });
  const rec = render ? renders.find(r => r.key === render || r.file === render) : renders.find(r => r.format?.id === formatId && !r.draft && r.path) ?? renders.find(r => r.format?.id === formatId && r.path);
  const stale = rec && Math.abs((rec.duration ?? 0) - plan.duration) > 0.05;
  const media = rec?.path && !stale ? { render: rec.path } : null;
  const report = await runQa({
    rules: await rulesOf(doc, state), mediaFile: rel => doc.resolveMedia(rel),
    plan, state, run, signal, only, skip, options: expect.options,
    speech: await takeSpeech(doc, state, plan, { run, signal }), events: await takeEvents(service, doc, state, plan),
    engine: { actual: await engineActual(), expected: expect.engine ?? null }, looks: expect.looks, catalogue: expect.catalogue, expected: { narration: expect.narration, capture: expect.capture },
    media, privacy: { names }, trims: expect.trims, pictures: new Map(),
    takeFiles: new Map((state.assets?.assets ?? []).filter(x => x.facts?.take && x.media).map(x => [x.id, path.join(doc.dir, x.media)])),
    captionFrames: media?.render ? await captionFrameReader(service, doc, state, plan, { formatId, render: media.render, run, scratch }) : null,
  });
  report.inputs = { render: rec?.key ?? null, renderStale: Boolean(stale), project };
  const settings = await qaSettings(service);
  const aiOn = ai ?? settings.ai?.enabled === true;
  if (aiOn) report.ai = await runAiReview(service, doc, state, plan, report, { ...AI_REVIEW_DEFAULTS, ...(settings.ai ?? {}), ...(aiCaps ?? {}), media, signal });
  await writeAtomic(reportFile(doc, formatId), report);
  return report;
}

/**
 * The caption contrast check's frames (qa/checks/captioncontrast.js): a caption cue's overlay as the render cached it
 * (renders/cache/ov-<key>.mkv, with alpha) and the rendered picture at the same moment, both RGB(A) at the format's
 * size. Null when a cue's overlay is not cached (the check then skips it).
 */
async function captionFrameReader(service, doc, state, plan, { formatId, render, run, scratch }) {
  let keys;
  try {
    const sources = await service.renderer.loadCompositions(doc, state);
    keys = new Map(service.renderer.prepare(state, { formatId, sources }).overlays.map(o => [o.layer.clipId, o.key]));
  } catch { return null; }
  const { width: W, height: H } = plan.format;
  let n = 0;
  const raw = async (file, t, pixFmt, extra = []) => {
    const out = path.join(scratch, `cc-${n++}.raw`);
    const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", "-ss", String(Math.max(0, t)), "-i", file, "-frames:v", "1",
      "-vf", `scale=${W}:${H}`, ...extra, "-f", "rawvideo", "-pix_fmt", pixFmt, out]);
    if (r.code !== 0) return null;
    const data = await readFile(out).catch(() => null);
    await rm(out, { force: true });
    return data && data.length === W * H * (pixFmt === "rgba" ? 4 : 3) ? { width: W, height: H, data } : null;
  };
  return async ({ layer, t }) => {
    const key = keys.get(layer.clipId);
    if (!key) return null;
    const file = path.join(doc.dir, "renders", "cache", `ov-${key}.mkv`);
    const overlay = await raw(file, t - layer.at, "rgba");
    if (!overlay) return null;
    const picture = await raw(render, t, "rgb24");
    return picture ? { overlay, picture } : null;
  };
}

/**
 * The gate as a job (it decodes and reads frames, which can outlast an RPC deadline): poll renderStatus with its id
 * or listen for studio:render (type "qa"); the finished job's result is the report.
 */
export function qaStart(service, StudioError, params) {
  const job = { id: randomUUID(), type: "qa", project: params.project, format: params.format ?? null, status: "running", phase: "checking", fraction: 0,
    actor: params.actor ?? null, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), result: null, error: null };
  const controller = new AbortController();
  service.jobs.set(job.id, { job, controller });
  service.pruneJobs?.();
  service.publish(job);
  (async () => {
    try {
      job.result = await qaRun(service, StudioError, { ...params, signal: controller.signal });
      job.status = "done"; job.phase = "done"; job.fraction = 1;
    } catch (err) {
      job.status = controller.signal.aborted ? "cancelled" : "failed";
      job.error = { code: err.code || "STUDIO_QA_FAILED_TO_RUN", message: err.message, ...(err.details ? { details: err.details } : {}) };
    }
    job.finishedAt = new Date().toISOString();
    service.publish(job);
  })();
  return { ...job };
}

/** The AI review (estimate first; caps and cache from the settings), recorded in the report. */
async function runAiReview(service, doc, state, plan, report, caps) {
  const { inference, model } = await visionModel(service, caps);
  const beats = beatsOf(plan, state);
  if (!inference || !model) return { stopped: "no vision-capable model is configured in the central AI service", reviewed: 0, cacheHits: 0, skippedFailed: 0, frames: 0, tokens: { input: 0, output: 0, cached: 0 }, usd: 0, chapterTotal: 0, caps, findings: [], beats: {} };
  if (!caps.media?.render) return { stopped: "the AI review looks at the finished render; render this format first", model: `${model.provider}/${model.model}`, expected: estimate(beats, model.price, caps), reviewed: 0, cacheHits: 0, skippedFailed: 0, frames: 0, tokens: { input: 0, output: 0, cached: 0 }, usd: 0, chapterTotal: 0, caps, findings: [], beats: {} };
  const failed = report.checks.flatMap(c => c.findings.filter(f => f.severity === "fail" && f.at !== null));
  const ledgerFile = path.join(qaDir(doc), "ai-ledger.json");
  const ledgerData = await readJsonSafe(ledgerFile, {});
  const ledger = { get: async k => ledgerData[k] ?? null, set: async (k, v) => { ledgerData[k] = v; await writeAtomic(ledgerFile, ledgerData); } };
  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-qa-ai-"));
  try {
    const frames = async b => {
      const out = [];
      for (const [i, t] of b.times.slice(0, caps.framesPerBeat).entries()) {
        const f = await frameAt(caps.media.render, t, path.join(tmp, `${i}.jpg`), { run: runProcess, width: caps.frameWidth });
        if (f) out.push({ data: (await readFile(f)).toString("base64"), mime: "image/jpeg" });
      }
      return out;
    };
    const chapter = `${state.document.id}:${plan.format.id}:${(plan.scenes ?? []).map(s => s.id).join(",")}`.slice(0, 400);
    const r = await aiReview({ beats, failedAt: b => failed.some(f => f.at >= b.at - 0.5 && f.at < b.end + 0.5), frames, ai: inference, model, ledger, chapter, caps, signal: caps.signal });
    return { ...r, expected: estimate(beats, model.price, caps) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** The latest report of a format, with whether it still describes the document (same revision). */
export async function qaReport(service, { project, format } = {}) {
  const doc = await service.open(project);
  const state = await doc.state(service.registry);
  const formatId = format ?? state.document.formats[0].id;
  const report = await readJsonSafe(reportFile(doc, formatId), null);
  return { report, current: Boolean(report && report.revision === state.revision), revision: state.revision };
}

/** What a render was told by its checks, for the person and the agent alike: [{check, code, severity, message, at, until, clip, data}]. */
function told(report, severity) {
  return (report?.checks ?? []).flatMap(c => c.findings.filter(f => f.severity === severity).map(({ code, message, at, until, clip, data }) => ({ check: c.id, code: code ?? null, message, at, until, clip, ...(data?.file || data?.text ? { data: { file: data.file, text: data.text } } : {}) }))).slice(0, 20);
}

async function logOverride(service, doc, state, { format, override, actor, why }) {
  const entry = { at: new Date().toISOString(), actor: actor ?? null, reason: String(override.reason).slice(0, 500), format, revision: state.revision, blockers: why };
  await ensureDir(qaDir(doc));
  await appendFile(path.join(qaDir(doc), "overrides.jsonl"), `${JSON.stringify(entry)}\n`);
  service.log?.warn?.("studio: final render past a failing QA gate (override)", entry);
  return entry;
}

/**
 * The render gate, before a final (non-draft, non-scene) render, by the project's rule set (qa/RuleSets.js). It uses
 * the latest report of this format when it is of this revision, these rules and these checks, and otherwise runs them
 * now (so every final render is checked, with or without a prior `studio qa`); the engine check always runs now. A
 * failure refuses the render with STUDIO_QA_FAILED unless an override with a reason is given; every override is logged
 * (renders/qa/overrides.jsonl and the session log). A missing or damaged file can't be overridden: there is nothing to
 * render. What stops nothing comes back as warnings and notes, for the job.
 */
export async function renderGate(service, StudioError, doc, state, { project, format, override, actor, expectEngine } = {}) {
  const formatId = format ?? state.document.formats[0].id;
  const rules = await rulesOf(doc, state);
  const only = rules === "everyday" ? BEFORE_RENDER : null;
  let report = await readJsonSafe(reportFile(doc, formatId), null);
  const reused = Boolean(report && report.revision === state.revision && report.rules === rules
    && (only ? only.every(id => report.checks.some(c => c.id === id)) : !report.partial));
  if (!reused) report = await qaRun(service, StudioError, { project, format: formatId, ai: false, ...(only ? { only } : {}) });
  const now = await runQa({ plan: { documentId: state.document?.id ?? null, format: { id: formatId } }, state, rules, only: ["engine"], engine: { actual: await engineActual(), expected: expectEngine ?? null } });
  // files come and go without the document changing: looked at again even when the report is reused
  const files = reused && service.registry ? await fileCheck(doc, state, service.registry, formatId, rules) : null;
  const judged = { checks: [...report.checks.filter(c => c.id !== "engine" && !(files && c.id === "files") && (!only || only.includes(c.id))), ...(files?.checks ?? []), ...now.checks] };
  const why = blockers(judged);
  const summary = { report: `renders/qa/latest-${formatId}.json`, reused, revision: state.revision, rules };
  if (!why.length) return { passed: true, override: null, ...summary, warnings: told(judged, "warn"), notes: told(judged, "info") };
  const stops = told(judged, "fail");
  if (override?.reason && !stops.some(f => f.check === "files")) return { passed: false, override: await logOverride(service, doc, state, { format: formatId, override, actor, why }), ...summary, warnings: [...stops, ...told(judged, "warn")], notes: told(judged, "info") };
  throw new StudioError("STUDIO_QA_FAILED", `the QA gate blocks this final render: ${why.join("; ")}`, { blockers: why, findings: stops, ...summary, format: formatId });
}

async function fileCheck(doc, state, registry, formatId, rules) {
  let plan;
  try { plan = compile(state, registry, { formatId }); } catch { return null; } // the render says why it can't compile
  return runQa({ plan, state, rules, only: ["files"], run: runProcess, mediaFile: rel => doc.resolveMedia(rel) });
}

/** How far text may reach over the edge, as a share of the picture: a glyph's empty box is not a cut word. */
const TEXT_SLACK = 0.02;

/**
 * What only the render itself can see, for an everyday video: text outside the picture (known once the titles are
 * drawn, before the picture is encoded) and a mix that clips badly (before it is joined). Returns the two hooks the
 * renderer calls; each refuses like the gate, or logs the override and lets it through.
 */
export async function renderChecks(service, StudioError, doc, state, { format, override, actor } = {}) {
  if (await rulesOf(doc, state) !== "everyday") return {};
  const formatId = format ?? state.document?.formats?.[0]?.id ?? null;
  const refuse = async (check, findings) => {
    if (!findings.length) return;
    const why = [`${check}: ${findings.length} failing`];
    if (override?.reason) { await logOverride(service, doc, state, { format: formatId, override, actor, why }); return; }
    throw new StudioError("STUDIO_QA_FAILED", `the QA gate blocks this final render: ${why.join("; ")}`, { blockers: why, findings: told({ checks: [{ id: check, findings }] }, "fail"), revision: state.revision, rules: "everyday", format: formatId });
  };
  return {
    onText: list => refuse("layout", list.flatMap(({ clip, at, overflow }) => overflow
      .filter(({ box: [l, t, r, b], frame: [w, h] }) => Math.max(-l, r - w) > w * TEXT_SLACK || Math.max(-t, b - h) > h * TEXT_SLACK)
      .map(o => finding("fail", `text outside the picture: "${o.text}"`, { at, clip, code: "text-outside", data: { text: o.text } })))),
    onSound: ({ truePeak }) => refuse("audio", truePeak > AUDIO_RULES.badPeak ? [finding("fail", `the sound clips badly (true peak ${truePeak} dBTP)`, { code: "clipping-badly" })] : []),
  };
}
