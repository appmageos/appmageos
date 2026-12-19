// Spark in view (preview 2026-12-10): wherever Spark, the mascot, is in the picture, all of it is. Spark is
// found in the frames themselves (qa/sparkDetect.js), one a second: in a render, a Spark touching the frame's edge
// is cut; over a preview's take proxies, Spark's box in the recording is carried through the clip's fit and camera
// (Highlights.regionInFrame) and must lie wholly inside the frame or wholly outside it. Spark half off the desktop
// in the recording itself fails too.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finding, r2, sceneAt, takeLayers } from "../common.js";
import { regionInFrame, sourceAspect } from "../../engine/Highlights.js";
import { pictureSegments, sampleFrames } from "../media.js";
import { findSpark } from "../sparkDetect.js";

export const SPARK_RULES = Object.freeze({ fps: 1, width: 480, margin: 0.004, join: 1.6 });

/** Where a found Spark is in the output frame at a timeline time, and whether that is wholly in, out, or cut. */
export function sparkPlacement(sample, tl, format, rules = SPARK_RULES) {
  if (!tl) return { state: sample.found.edge ? "cut" : "in", rect: sample.found.box };
  const r = regionInFrame(sample.found.box, tl.layer, { format, aspect: sourceAspect(tl.asset), t: sample.t - tl.from });
  const m = rules.margin;
  const inside = r.x >= -m && r.y >= -m && r.x + r.w <= 1 + m && r.y + r.h <= 1 + m;
  const touches = r.x < 1 && r.x + r.w > 0 && r.y < 1 && r.y + r.h > 0;
  const state = !touches ? "out" : sample.found.edge ? "cut-in-take" : inside ? "in" : "cut";
  return { state, rect: r };
}

/** Findings from samples: [{clip|null, t (file time), found: {box, edge}}]. */
export function judgeSpark(plan, state, samples, rules = SPARK_RULES) {
  const layers = new Map(takeLayers(plan, state).map(tl => [tl.layer.clipId, tl]));
  const bad = [];
  for (const s of samples) {
    if (!s.found) continue;
    const tl = s.clip ? layers.get(s.clip) : null;
    const p = sparkPlacement(s, tl, plan.format, rules);
    if (p.state !== "cut" && p.state !== "cut-in-take") continue;
    const at = tl ? tl.at + (s.t - tl.from) : s.t;
    const out = Math.max(0, -p.rect.x) + Math.max(0, p.rect.x + p.rect.w - 1), outY = Math.max(0, -p.rect.y) + Math.max(0, p.rect.y + p.rect.h - 1);
    const share = 1 - Math.max(0, p.rect.w - out) * Math.max(0, p.rect.h - outY) / Math.max(1e-9, p.rect.w * p.rect.h);
    bad.push({ at, clip: s.clip, why: p.state, share });
  }
  // one finding per clip and stretch
  const findings = [];
  bad.sort((a, b) => a.at - b.at);
  let run = null;
  const flush = () => {
    if (!run) return;
    const what = run.why === "cut-in-take" ? "Spark is partly off the desktop in the recording" : `the frame cuts off ${Math.round(run.share * 100)}% of Spark`;
    findings.push(finding("fail", `${what} for ${r2(run.to - run.from + 1 / rules.fps)} s${run.clip ? ` in ${run.clip}` : ""}: keep Spark wholly in view or out of the picture`, { at: run.from, until: run.to, clip: run.clip, scene: sceneAt(plan, run.from) }));
    run = null;
  };
  for (const b of bad) {
    if (run && run.clip === b.clip && run.why === b.why && b.at - run.to <= rules.join) { run.to = b.at; run.share = Math.max(run.share, b.share); continue; }
    flush();
    run = { from: b.at, to: b.at, clip: b.clip, why: b.why, share: b.share };
  }
  flush();
  return findings;
}

export const spark = {
  id: "spark",
  title: "Spark is wholly in view or not at all",
  async run({ plan, state, media, run, signal, sparkSamples, options }) {
    const rules = { ...SPARK_RULES, ...(options?.spark ?? {}) };
    let samples = sparkSamples;
    let found = 0;
    if (!samples) {
      const segs = pictureSegments(plan, state, media);
      if (!segs.length || !run) return { skipped: "no render or preview proxies to look at" };
      samples = [];
      const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-qa-spark-"));
      try {
        for (const [k, seg] of segs.entries()) {
          const dir = await mkdtemp(path.join(tmp, `s${k}-`));
          const { frames } = await sampleFrames(seg.file, seg.from, seg.to - seg.from, { run, signal, fps: rules.fps, width: rules.width, dir });
          for (const f of frames) samples.push({ clip: seg.whole ? null : seg.clip, t: f.t, found: findSpark(f) });
          await rm(dir, { recursive: true, force: true });
        }
      } finally { await rm(tmp, { recursive: true, force: true }); }
    }
    found = samples.filter(s => s.found).length;
    return { findings: judgeSpark(plan, state, samples, rules), meta: { frames: samples.length, withSpark: found } };
  },
};
