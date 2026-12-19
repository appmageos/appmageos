// Check 8, black and frozen frames, measured (ffmpeg blackdetect / freezedetect) over the render, or over the preview
// bundle's take proxies for the parts the timeline shows. Black inside a shown take fails. A still picture is
// normal in a screen recording while the Assistant works, so a freeze fails only when it is long and nothing else
// happens (no narration, no caption, no overlay); a shorter quiet freeze is a warning.
import { finding, r2, sceneAt } from "../common.js";
import { measurePicture, pictureSegments } from "../media.js";

export const FRAME_RULES = Object.freeze({ black: 0.3, freezeWarn: 3, freezeFail: 6 });

const overlapping = (list, s, e) => list.some(x => x.s < e && x.e > s);

/** measurePicture once per segment per QA run (`pictures`: the run's cache, shared with silentaction). */
export async function measuredPicture(seg, { run, signal, pictures }) {
  const key = JSON.stringify([seg.file, seg.from, seg.to, seg.at]);
  if (pictures?.has(key)) return pictures.get(key);
  const m = await measurePicture(seg, { run, signal });
  pictures?.set(key, m);
  return m;
}

export const frames = {
  id: "frames",
  title: "No black or frozen frames",
  async run({ plan, state, media, run, signal, pictures }) {
    const segs = pictureSegments(plan, state, media);
    if (!segs.length || !run) return { skipped: "no render or preview proxies to measure" };
    const busy = [
      ...(plan.audio ?? []).filter(a => a.role === "narration").map(a => ({ s: a.at, e: a.at + a.duration })),
      ...(plan.cues ?? []).map(c => ({ s: c.start, e: c.end })),
      ...(plan.layers ?? []).filter(l => l.type === "overlay" && !["captions", "cursor"].includes(l.trackId)).map(l => ({ s: l.at, e: l.at + l.duration })),
    ];
    const findings = [];
    let measured = 0;
    for (const seg of segs) {
      const m = await measuredPicture(seg, { run, signal, pictures });
      if (m.error) { findings.push(finding("warn", `could not measure ${seg.clip ?? "the render"}: ${m.error}`, { clip: seg.clip })); continue; }
      measured++;
      for (const b of m.black) {
        if (b.e - b.s < FRAME_RULES.black) continue;
        const covered = seg.whole && overlapping((plan.layers ?? []).filter(l => l.type === "overlay" && l.trackId === "gfx").map(l => ({ s: l.at, e: l.at + l.duration })), b.s, b.e);
        if (!covered) findings.push(finding("fail", `black picture for ${r2(b.e - b.s)} s${b.clip ? ` in ${b.clip}` : ""}`, { at: b.s, until: b.e, clip: b.clip, scene: sceneAt(plan, b.s) }));
      }
      for (const f of m.freeze) {
        const len = f.e - f.s;
        if (len < FRAME_RULES.freezeWarn) continue;
        const quiet = !overlapping(busy, f.s + 0.5, f.e - 0.5);
        if (quiet && len >= FRAME_RULES.freezeFail) findings.push(finding("fail", `the picture stands still for ${r2(len)} s with nothing said or shown${f.clip ? ` in ${f.clip}` : ""}`, { at: f.s, until: f.e, clip: f.clip, scene: sceneAt(plan, f.s) }));
        else if (quiet) findings.push(finding("warn", `the picture stands still for ${r2(len)} s${f.clip ? ` in ${f.clip}` : ""}`, { at: f.s, until: f.e, clip: f.clip, scene: sceneAt(plan, f.s) }));
      }
    }
    return { findings, meta: { source: media?.render ? "render" : "proxies", segments: segs.length, measured } };
  },
};
