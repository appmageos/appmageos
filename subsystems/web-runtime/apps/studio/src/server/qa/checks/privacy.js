// Check 10, privacy: the OCR gate. Frames every `every` s of what the timeline shows (the render, or the takes'
// proxies over their shown ranges) are read with tesseract on a 2x upscale; any phone number, sip: address, e-mail
// other than the demo account, IPv4 address or private name fails (qa/ocr.js rules: dates, clock times, hex hashes
// and letter-prefixed IDs such as CRC-202611-0345 are not phone numbers). A bare digit run seen in one sample only is
// an OCR misread far more often than a number on screen: it is a note, not a failure. Names are passed in by the
// caller (the presenter's and the recording machine's user), never kept in the repo or in the report.
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finding, sceneAt } from "../common.js";
import { pictureSegments } from "../media.js";
import { nameParts, ocrLines, privateIn } from "../ocr.js";

export const PRIVACY_RULES = Object.freeze({ every: 0.5, jobs: Math.max(2, Math.min(8, os.cpus().length - 2)), repeatWindow: 1.5 });

async function pool(items, n, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i], i); }
  }));
  return out;
}

export const privacy = {
  id: "privacy",
  title: "Nothing private on screen",
  async run({ plan, state, media, run, signal, privacy: opts = {}, options }) {
    const rules = { ...PRIVACY_RULES, ...(options?.privacy ?? {}) };
    const segs = pictureSegments(plan, state, media);
    if (!segs.length || !run) return { skipped: "no render or preview proxies to read" };
    const names = nameParts(opts.names ?? []);
    const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-qa-ocr-"));
    try {
      const samples = [];
      for (const [i, seg] of segs.entries()) {
        const dir = path.join(tmp, String(i));
        await mkdir(dir);
        const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...(seg.whole ? [] : ["-ss", String(seg.from), "-t", String(Math.max(0.1, seg.to - seg.from))]),
          "-i", seg.file, "-an", "-vf", `fps=1/${rules.every},scale=iw*2:ih*2:flags=lanczos`, path.join(dir, "f%05d.png")], { signal });
        if (r.code !== 0) continue;
        for (const f of (await readdir(dir)).sort()) {
          const n = Number(/f(\d+)\.png/.exec(f)?.[1] ?? 1) - 1;
          samples.push({ png: path.join(dir, f), at: seg.at + n * rules.every, clip: seg.clip });
        }
      }
      const read = await pool(samples, rules.jobs, s => ocrLines(s.png, { run, signal }));
      const found = [];
      samples.forEach((s, i) => { for (const line of read[i] ?? []) for (const h of privateIn(line.text, names)) found.push({ ...h, at: s.at, clip: s.clip, line: line.text }); });
      const digits = w => w.replace(/\D/g, "");
      const lone = h => h.kind === "phone" && !h.what.startsWith("+") && !found.some(o => o !== h && o.kind === "phone" && digits(o.what) === digits(h.what) && Math.abs(o.at - h.at) > 0 && Math.abs(o.at - h.at) <= rules.repeatWindow);
      const findings = found.map(h => {
        const redacted = h.kind === "name" ? "(a private name)" : `"${h.what}"`;
        return finding(lone(h) ? "info" : "fail", `${h.kind} ${redacted} on screen${lone(h) ? " (one sample only, likely an OCR misread)" : ""}`,
          { at: h.at, clip: h.clip, scene: sceneAt(plan, h.at), data: { kind: h.kind, line: h.kind === "name" ? undefined : h.line } });
      });
      return { findings, meta: { samples: samples.length, every: rules.every, names: names.length, source: media?.render ? "render" : "proxies" } };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
};

