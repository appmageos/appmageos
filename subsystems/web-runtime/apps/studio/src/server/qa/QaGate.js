// Studio's QA gate (engine spec §10.3, UI spec §2.5/§2.6 "Gates"): the machine checks every build runs, so a video
// mistake is caught here instead of by a human reviewer's eyes. Each check comes from a real miss (showcase review
// 2026-12-10) and has a test that fails on the bad case (tests/qa-*.test.js).
//
// runQa(input) -> report. Input:
//   plan, state          the compiled plan (with plan.captionAudit) and the document state it came from (required)
//   range                {from, to} timeline seconds (default all)
//   scene                one scene's findings only (the gate after its take): its own, and unplaced ones in range
//   speech               Map takeAssetId -> speech map (qa/speech.js), for replies and own music
//   events               Map takeAssetId -> take events with `v` seconds, for window framing
//   looks, catalogue     the expected look per take ({byTake, default}) and the look catalogue (floors, wallpapers)
//   engine               {actual, expected} engine fingerprints (qa/engineHash.js)
//   media                {render} or {proxies: Map media -> file, mix}: what the picture and sound checks measure
//   expected             {narration: [{id, text, scene}], capture: {width, height, fps}}: script lines, capture format
//   privacy              {names}: private names to look for (never stored in the report)
//   overlayPages         Map clipId -> overlay page HTML (a preview bundle's compositions), for the backdrop check
//   sparkSamples         [{clip, t, found}] Spark detections, instead of reading frames (tests)
//   trims                [{clip, kind: "repeat", reason}] declared trims of a repeated answer (the replies check)
//   takeFiles            Map takeAssetId -> the take's file, for the capture format check (ffprobe)
//   ocrRegion            async ({asset, media, t, region}) -> text, for highlight text checks
//   captionFrames        async ({layer, t}) -> {overlay RGBA, picture RGB} | null: a caption cue alone and the render there
//   run                  process runner (MediaProbe.runProcess); without it the media checks are skipped
//   rules                the rule set the findings are judged by (qa/RuleSets.js): film (default here) or everyday
//   mediaFile            media path -> file on this machine, for the files check
//   only / skip          check ids to run / leave out; options: per-check rule overrides
// A check that lacks its inputs is `skip` with the reason, never a silent pass. Status fail blocks a final render.
import { captions } from "./checks/captions.js";
import { narration } from "./checks/narration.js";
import { replies } from "./checks/replies.js";
import { replycaptions } from "./checks/replycaptions.js";
import { silentaction } from "./checks/silentaction.js";
import { highlights } from "./checks/highlights.js";
import { camera } from "./checks/camera.js";
import { look } from "./checks/look.js";
import { engine } from "./checks/engine.js";
import { frames } from "./checks/frames.js";
import { audio } from "./checks/audio.js";
import { privacy } from "./checks/privacy.js";
import { lastword } from "./checks/lastword.js";
import { duplicates } from "./checks/duplicates.js";
import { backdrop } from "./checks/backdrop.js";
import { bed } from "./checks/bed.js";
import { spark } from "./checks/spark.js";
import { capture } from "./checks/capture.js";
import { captioncontrast } from "./checks/captioncontrast.js";
import { explained } from "./checks/explained.js";
import { musicgap } from "./checks/musicgap.js";
import { files } from "./checks/files.js";
import { canStop, judge } from "./RuleSets.js";

export const CHECKS = Object.freeze([files, captions, lastword, narration, replies, replycaptions, duplicates, highlights, camera, look, capture, engine, backdrop, frames, silentaction, captioncontrast, spark, audio, bed, privacy, explained, musicgap]);
/** The checks that read only the plan and the document (fast: run inline before every render). */
export const PLAN_CHECKS = Object.freeze(["captions", "lastword", "narration", "replies", "replycaptions", "duplicates", "highlights", "camera", "look", "capture", "engine", "backdrop", "explained", "musicgap"]);
/** What an everyday video is checked for before a render: its files and its plan (nothing is rendered yet to measure). */
export const BEFORE_RENDER = Object.freeze(["files", ...PLAN_CHECKS]);
export const REPORT_VERSION = 1;

/** Whether a finding is in the run's scope: the scene when one is named (a finding naming another scene is not), and the range. */
export function inScope(f, { range, scene }) {
  if (scene && f.scene) return f.scene === scene;
  if (!range || f.at === null || f.at === undefined) return true;
  return f.at >= (range.from ?? -Infinity) - 1e-6 && f.at < (range.to ?? Infinity);
}

export async function runQa(input) {
  const started = Date.now();
  const { plan, state, rules = "film" } = input;
  const wanted = CHECKS.filter(c => (!input.only?.length || input.only.includes(c.id)) && !(input.skip ?? []).includes(c.id));
  const results = [];
  for (const check of wanted) {
    const t0 = Date.now();
    let r;
    try {
      r = await check.run({ ...input, options: input.options ?? {} });
    } catch (err) {
      r = { error: err.message };
    }
    if (r.error && !canStop(rules, check.id)) r = { skipped: `the check threw: ${r.error}` };
    const findings = judge(rules, check.id, (r.findings ?? []).filter(f => inScope(f, input)));
    const has = s => findings.some(f => f.severity === s);
    const status = r.error ? "error" : r.skipped ? "skip" : has("fail") ? "fail" : has("warn") ? "warn" : rules === "everyday" && has("info") ? "note" : "pass";
    results.push({ id: check.id, title: check.title, status, ...(r.skipped ? { reason: r.skipped } : {}), ...(r.error ? { reason: `the check threw: ${r.error}` } : {}),
      findings: findings.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)), meta: r.meta ?? {}, ms: Date.now() - t0 });
  }
  const count = s => results.filter(r => r.status === s).length;
  const failures = results.reduce((n, r) => n + r.findings.filter(f => f.severity === "fail").length, 0);
  return {
    schemaVersion: REPORT_VERSION, kind: "studio-qa",
    document: plan.documentId ?? state?.document?.id ?? null, revision: state?.revision ?? null, planKey: input.planKey ?? null,
    format: plan.format?.id ?? null, rules, partial: Boolean(input.only?.length || input.skip?.length), range: input.range ?? null, createdAt: new Date().toISOString(), ms: Date.now() - started,
    engine: input.engine ?? null,
    pass: count("fail") === 0 && count("error") === 0,
    summary: { pass: count("pass"), warn: count("warn"), fail: count("fail"), skip: count("skip"), note: count("note"), error: count("error"), failures },
    checks: results,
    ai: null,
  };
}

/** Why a report blocks a final render: the failing and errored checks, or [] when it does not. */
export function blockers(report) {
  return (report?.checks ?? []).filter(c => c.status === "fail" || c.status === "error").map(c => `${c.id}: ${c.status === "error" ? c.reason : `${c.findings.filter(f => f.severity === "fail").length} failing`}`);
}

/** A plain-text report: one line per check, then each failing or warning finding with its time and clip. */
export function reportText(report, { verbose = false } = {}) {
  const t = v => (v === null || v === undefined ? "     -" : String(v.toFixed(2)).padStart(6));
  const lines = [`Studio QA ${report.document ?? ""} ${report.format ?? ""} rev ${String(report.revision ?? "").slice(0, 8)}: ${report.pass ? "PASS" : "FAIL"} (${report.summary.fail} failing checks, ${report.summary.failures} findings)`];
  for (const c of report.checks) {
    lines.push(`  ${c.status.toUpperCase().padEnd(5)} ${c.id.padEnd(11)} ${c.title}${c.reason ? ` (${c.reason})` : ""}`);
    for (const f of c.findings.filter(x => verbose || x.severity !== "info")) lines.push(`        ${f.severity.padEnd(4)} ${t(f.at)}  ${String(f.clip ?? "").padEnd(36).slice(0, 36)} ${f.message}`);
  }
  if (report.ai) {
    const a = report.ai;
    lines.push(`  AI    review  ${a.model ?? "-"}: ${a.reviewed} beats reviewed, ${a.cacheHits} cached, ${a.skippedFailed} skipped (failed checks), ${a.frames} frames, ${a.tokens.input}+${a.tokens.output} tokens, $${a.usd} (chapter total $${a.chapterTotal} of $${a.caps.perChapterUsd})${a.stopped ? `; stopped: ${a.stopped}` : ""}`);
    for (const f of a.findings) lines.push(`        warn ${t(f.at)}  ${String(f.clip ?? "").padEnd(36).slice(0, 36)} ${f.message}`);
  }
  return lines.join("\n");
}
