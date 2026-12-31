// Capture format (take consensus, coordinator 2026-12-10): every shown take was recorded at the cut's capture
// format, 1920x1080 at 30 fps unless the caller says otherwise -- read from the take file itself (ffprobe), not
// from what the shot list asked for. A derived take (a speed ramp) is checked as the recording it was made from.
// Runs only when the caller names the expected format (`expected.capture`).
import { assetIndex, finding, r2, takeLayers } from "../common.js";

export const CAPTURE_RULES = Object.freeze({ fpsTolerance: 0.5 });

const rate = v => { const [n, d] = String(v ?? "").split("/").map(Number); return d ? n / d : Number(n) || null; };

/** {width, height, fps} of a file's first video stream, or {error}. */
export async function probeVideo(file, { run, signal }) {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,avg_frame_rate,r_frame_rate", "-of", "json", file], { signal });
  if (r.code !== 0) return { error: String(r.stderr).trim().slice(-160) || `ffprobe exit ${r.code}` };
  const s = JSON.parse(r.stdout || "{}").streams?.[0];
  if (!s) return { error: "no video stream" };
  return { width: s.width, height: s.height, fps: rate(s.avg_frame_rate) ?? rate(s.r_frame_rate) };
}

export const capture = {
  id: "capture",
  title: "Takes were recorded at the capture format",
  async run({ plan, state, expected, takeFiles, run, signal, options }) {
    const want = expected?.capture;
    if (!want) return { skipped: "no capture format expected (expected.capture)" };
    if (!run || !takeFiles) return { skipped: "no take files to probe" };
    const rules = { ...CAPTURE_RULES, ...(options?.capture ?? {}) };
    const { byId } = assetIndex(state);
    const findings = [], probed = {};
    const seen = new Set();
    for (const tl of takeLayers(plan, state)) {
      if (!tl.take || !tl.asset) continue;
      const root = tl.asset.derivation?.dependsOn?.[0] && byId.get(tl.asset.derivation.dependsOn[0])?.facts?.take ? tl.asset.derivation.dependsOn[0] : tl.asset.id;
      if (seen.has(root)) continue;
      seen.add(root);
      const file = takeFiles.get?.(root) ?? takeFiles[root];
      const where = { at: tl.at, clip: tl.layer.clipId, scene: tl.layer.clipId?.split(".")[0] ?? null };
      if (!file) { findings.push(finding("warn", `take "${root}": no file to probe`, where)); continue; }
      const p = await probeVideo(file, { run, signal });
      probed[root] = p;
      if (p.error) { findings.push(finding("fail", `take "${root}" could not be probed: ${p.error}`, { ...where, code: "take-unreadable" })); continue; }
      const wrong = [];
      if (want.width && want.height && (p.width !== want.width || p.height !== want.height)) wrong.push(`${p.width}x${p.height} (want ${want.width}x${want.height})`);
      if (want.fps && !(Math.abs((p.fps ?? 0) - want.fps) <= rules.fpsTolerance)) wrong.push(`${r2(p.fps ?? 0)} fps (want ${want.fps})`);
      if (wrong.length) findings.push(finding("fail", `take "${root}" was recorded at ${wrong.join(", ")}`, where));
    }
    return { findings, meta: { want, probed } };
  },
};
