// The parity check (render speed and parity, 2026-12-11): does the render show and sound like the preview?
//
// Picture: frames of the finished render against the preview player (the same page a viewer opens, from a preview
// bundle of the same revision) seeked to the same times in WebKit on a private headless display. Each pair is
// compared at the preview's own picture size (the bundle plays 540p proxies; the render is scaled to it), SSIM and
// PSNR, and a pair under the threshold is kept as a side-by-side PNG to look at.
// Sound: the render's audio against the master mix the preview plays: the offset between them (cross-correlated
// loudness envelopes, 1 ms steps) and their integrated loudness.
// The report has a loud pass/fail: what differs is named (time, scene, score), never averaged away.
import path from "node:path";
import http from "node:http";
import { createReadStream } from "node:fs";
import { stat, writeFile, readFile, rm, mkdtemp } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@appmage/app-sdk/server";
import { runProcess } from "./MediaProbe.js";
import { motionSpans } from "./MotionBlur.js";
import { refuseOtherHosts } from "../../../../user-session-server/src/shared/own-host.js";

const log = Logger.fromComponent("studio:parity");
const CAPTURE_SCRIPT = fileURLToPath(new URL("./parity-capture.py", import.meta.url));

export const PARITY = Object.freeze({
  ssim: 0.95,          // a frame pair under this differs visibly (at the preview's picture size)
  approxSsim: 0.9,     // the floor under an effect the preview only approximates (class A): close, not free
  offsetMs: 34,        // sound more than a frame apart (30 fps)
  loudnessDb: 0.5,     // integrated loudness apart by more than this
  samples: 24,
});

/**
 * The times to compare: the middle of every scene, then evenly over the film, frame-aligned, never on the first or
 * last frame of a scene (a cut is where the preview's element swap is allowed a frame).
 */
export function paritySamples(plan, { count = PARITY.samples } = {}) {
  const fps = plan.fps;
  const frames = Math.round(plan.duration * fps);
  const edges = new Set();
  for (const s of plan.scenes ?? []) { const f = Math.round(s.start * fps); edges.add(f); edges.add(f - 1); }
  for (const l of plan.layers ?? []) { const a = Math.round(l.at * fps), b = Math.round((l.at + l.duration) * fps); for (const f of [a - 1, a, b - 1, b]) edges.add(f); }
  const picked = new Set();
  const take = f => {
    f = Math.max(1, Math.min(frames - 2, Math.round(f)));
    for (let d = 0; d < fps; d++) for (const g of [f + d, f - d]) if (g > 0 && g < frames - 1 && !edges.has(g) && !picked.has(g)) { picked.add(g); return; }
  };
  const scenes = plan.scenes ?? [];
  scenes.forEach((s, i) => take(((s.start + (scenes[i + 1]?.start ?? plan.duration)) / 2) * fps));
  const rest = Math.max(0, count - picked.size);
  for (let k = 0; k < rest; k++) take(((k + 0.5) / rest) * frames);
  return [...picked].sort((a, b) => a - b).map(f => ({ frame: f, t: Math.round((f / fps) * 1e6) / 1e6, scene: sceneAt(plan, f / fps) }));
}

const sceneAt = (plan, t) => [...(plan.scenes ?? [])].reverse().find(s => s.start <= t + 1e-6)?.id ?? null;

/** A static server for one folder (HTTP ranges, so the player's media elements seek), on 127.0.0.1. */
export async function serveFolder(dir) {
  const root = path.resolve(dir);
  const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".mp4": "video/mp4", ".m4a": "audio/mp4",
    ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webm": "video/webm", ".wav": "audio/wav", ".mp3": "audio/mpeg" };
  const server = http.createServer(async (req, res) => {
    if (refuseOtherHosts(req, res)) return;
    try {
      const rel = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "");
      const file = path.resolve(root, rel || "index.html");
      if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
      const st = await stat(file);
      const type = types[path.extname(file)] ?? "application/octet-stream";
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
        res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${st.size}`, "accept-ranges": "bytes" });
        createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { "content-type": type, "content-length": st.size, "accept-ranges": "bytes" });
        createReadStream(file).pipe(res);
      }
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise(r => server.close(() => r())) };
}

/** The preview player seeked to each time and snapshotted: [{i, t, at, settled, file}] and the view it found. */
export async function capturePreview({ url, times, width, height, out, quality = "540p", display, python = "python3", command = null, run = runProcess, signal }) {
  const job = path.join(out, "capture.json");
  await writeFile(job, JSON.stringify({ url, times, width, height, out, quality }));
  const frames = [];
  let ready = null, error = null;
  // `command(display, script, jobFile)`: how a WebKit helper is started here (OfflineRenderer.webkitCommand: its own
  // systemd unit under a session service); plain python otherwise
  const { program, args, unit } = command ? command(display, CAPTURE_SCRIPT, job) : { program: python, args: [CAPTURE_SCRIPT, job], unit: null };
  const stopUnit = () => { if (unit) run("systemctl", ["--user", "stop", `${unit}.service`]).catch(() => {}); };
  signal?.addEventListener("abort", stopUnit, { once: true });
  let res;
  try {
    res = await run(program, args, {
      env: display.env(), signal,
      onStdoutLine: line => {
        let m;
        try { m = JSON.parse(line); } catch { return; }
        if (m.event === "ready") ready = m;
        if (m.event === "frame") frames.push(m);
        if (m.event === "error") error = m.message;
      },
    });
  } finally {
    signal?.removeEventListener("abort", stopUnit);
  }
  if (res.code !== 0 || error) throw new Error(`preview capture failed: ${error ?? res.stderr.trim().slice(-500)}`);
  return { ready, frames };
}

/** SSIM and PSNR of one render frame (at t, scaled to w x h) against a preview PNG; a side-by-side PNG when asked. */
export async function compareFrame({ ffmpeg = "ffmpeg", render, t, png, width, height, sideBySide = null, masks = [], run = runProcess }) {
  // masked rects (fractions of the picture) are painted black in both before comparing
  const mask = masks.map(([x, y, w, h]) => `,drawbox=x=${Math.floor(x * width)}:y=${Math.floor(y * height)}:w=${Math.ceil(w * width)}:h=${Math.ceil(h * height)}:color=black:t=fill`).join("");
  const simple = ["-hide_banner", "-nostats", "-ss", String(t), "-i", render, "-i", png, "-filter_complex",
    `[0:v]trim=end_frame=1,setpts=0,scale=${width}:${height}:flags=bicubic,format=yuv420p${mask},split[r1][r2];[1:v]setpts=0,scale=${width}:${height},format=yuv420p${mask},split[p1][p2];[r1][p1]ssim;[r2][p2]psnr`,
    "-f", "null", "-"];
  const r = await run(ffmpeg, simple);
  if (r.code !== 0) throw new Error(`frame compare at ${t}s failed: ${r.stderr.trim().slice(-300)}`);
  const ssim = Number(/SSIM .*All:([0-9.]+)/.exec(r.stderr)?.[1]);
  const psnrRaw = /PSNR .*average:([0-9.]+|inf)/.exec(r.stderr)?.[1];
  const psnr = psnrRaw === "inf" ? Infinity : Number(psnrRaw);
  if (sideBySide) {
    await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", render, "-i", png, "-filter_complex",
      `[0:v]trim=end_frame=1,setpts=0,scale=${width}:${height}[r];[1:v]setpts=0,scale=${width}:${height}[p];[r][p]hstack=inputs=2`, "-frames:v", "1", sideBySide]);
  }
  return { ssim, psnr };
}

/** Mean luma (0-255) of a rect (fractions) of a picture: the render's frame at t, or a PNG. */
export async function meanLuma({ ffmpeg = "ffmpeg", input, t = null, rect, width, height, run = runProcess }) {
  const [x, y, w, h] = rect;
  const r = await run(ffmpeg, ["-hide_banner", "-nostats", ...(t === null ? [] : ["-ss", String(t)]), "-i", input, "-frames:v", "1", "-vf",
    `scale=${width}:${height},crop=${Math.max(2, Math.floor(w * width))}:${Math.max(2, Math.floor(h * height))}:${Math.floor(x * width)}:${Math.floor(y * height)},format=yuv420p,signalstats,metadata=print:key=lavfi.signalstats.YAVG`, "-f", "null", "-"]);
  return Number(/YAVG=([0-9.]+)/.exec(r.stderr)?.[1]);
}

/** Mono 1 kHz loudness envelope (mean square per ms) of the first `seconds` of a file's audio. */
async function envelope(ffmpeg, file, seconds, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-parity-pcm-"));
  const pcm = path.join(dir, "a.f32");
  let buf;
  try {
    const r = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-t", String(seconds), "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", pcm]);
    if (r.code !== 0) throw new Error(`cannot decode the audio of ${file}: ${r.stderr.trim().slice(-300)}`);
    buf = await readFile(pcm);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const n = Math.floor(buf.length / 4);
  const s = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * 4));
  const env = new Float32Array(Math.floor(n / 16));
  for (let i = 0; i < env.length; i++) { let a = 0; for (let k = 0; k < 16; k++) { const v = s[i * 16 + k]; a += v * v; } env[i] = a / 16; }
  return env;
}

/** The lag (ms, positive: b is later than a) maximizing the correlation of two envelopes within ±maxMs. */
export function bestLag(a, b, maxMs = 500) {
  const n = Math.min(a.length, b.length);
  const mean = x => { let m = 0; for (let i = 0; i < n; i++) m += x[i]; return m / n; };
  const ma = mean(a), mb = mean(b);
  let best = 0, bestScore = -Infinity;
  for (let lag = -maxMs; lag <= maxMs; lag++) {
    let sum = 0, na = 0, nb = 0;
    for (let i = Math.max(0, -lag); i < n - Math.max(0, lag); i++) {
      const x = a[i] - ma, y = b[i + lag] - mb;
      sum += x * y; na += x * x; nb += y * y;
    }
    const score = sum / Math.sqrt(na * nb || 1);
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  return { lagMs: best, correlation: Math.round(bestScore * 1000) / 1000 };
}

async function loudness(ffmpeg, file, run) {
  const r = await run(ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"]);
  const tail = r.stderr.slice(r.stderr.lastIndexOf("Summary:"));
  return { lufs: Number(/I:\s+(-?[0-9.]+) LUFS/.exec(tail)?.[1]), truePeakDb: Number(/Peak:\s+(-?[0-9.]+) dBFS/.exec(tail)?.[1]) };
}

/** The render's sound against the preview's mix: offset and loudness. */
export async function compareAudio({ ffmpeg = "ffmpeg", render, mix, seconds = 60, run = runProcess }) {
  const [ea, eb] = await Promise.all([envelope(ffmpeg, mix, seconds, run), envelope(ffmpeg, render, seconds, run)]);
  const { lagMs, correlation } = bestLag(ea, eb);
  const [la, lb] = await Promise.all([loudness(ffmpeg, mix, run), loudness(ffmpeg, render, run)]);
  return { offsetMs: lagMs, correlation, preview: la, render: lb, loudnessDeltaDb: Math.round((lb.lufs - la.lufs) * 100) / 100 };
}

/**
 * What the render draws that the preview does not (the render keeps its best implementation): every
 * media clip's effect the preview approximates or leaves out (the bundle's fidelity: class A, G or X), with when it
 * shows. Motion blur only where its shutter sees the camera move (a still frame of a blurred clip must match);
 * a transition only over its own length. [{effect, class, clipId, from, to}], timeline seconds.
 */
export function renderOnlyEffects(plan, fidelity = []) {
  const out = [];
  const r3 = v => Math.round(v * 1000) / 1000;
  for (const f of fidelity) {
    if (f.class === "E") continue;
    const l = (plan.layers ?? []).find(x => x.clipId === f.clipId);
    if (!l) continue;
    const at = l.at, end = l.at + l.duration;
    if (f.effect === "motion-blur") {
      const camera = l.motion?.camera ?? [];
      const spans = motionSpans(camera, { fps: plan.fps, frames: Math.max(1, Math.round(l.duration * plan.fps)), samples: l.motionBlur?.samples, shutter: l.motionBlur?.shutter });
      for (const sp of spans.filter(x => x.moving)) out.push({ effect: f.effect, class: f.class, clipId: f.clipId, from: r3(at + sp.from / plan.fps), to: r3(at + sp.to / plan.fps) });
      continue;
    }
    if (f.effect === "transition") {
      const d = Number(l.transitionIn?.params?.duration ?? l.transition?.params?.duration ?? l.transition?.duration ?? 1);
      if (l.transitionIn) out.push({ effect: f.effect, class: f.class, clipId: f.clipId, from: r3(at), to: r3(Math.min(end, at + d)) });
      if (l.transition) out.push({ effect: f.effect, class: f.class, clipId: f.clipId, from: r3(Math.max(at, end - d)), to: r3(end) });
      continue;
    }
    out.push({ effect: f.effect, class: f.class, clipId: f.clipId, from: r3(at), to: r3(end) });
  }
  return out;
}

/** The render-only effects on screen at t: ["motion-blur (c1)", ...]. */
export function expectedAt(effects, t) {
  return [...new Set(effectsAt(effects, t).map(e => `${e.effect} (${e.clipId})`))];
}
const effectsAt = (effects, t) => effects.filter(e => t >= e.from - 1e-6 && t < e.to + 1e-6);

/** True when every effect on screen at t is one the preview approximates (class A), none it leaves out. */
export function onlyApproximateAt(effects, t) {
  const on = effectsAt(effects, t);
  return on.length > 0 && on.every(e => e.class === "A");
}

/**
 * pass/fail and what failed, from the frame and sound comparisons. A frame that differs where a render-only effect
 * is on screen (frame.expected) is an expected difference, listed, not a failure. Where the preview only
 * approximates what is on screen (frame.approximate: stage, ken-burns, a grade), the frame must still reach
 * `approxSsim`: an approximation is close, so a frame far below it differs for another reason.
 */
export function parityVerdict({ frames, audio, limits = PARITY }) {
  const failures = [];
  const expected = [];
  const compared = frames.filter(f => f.compared !== false);
  for (const f of compared) {
    if (!f.settled) failures.push(`${f.t}s (${f.scene ?? "-"}): the preview frame did not settle`);
    if (!(f.ssim >= limits.ssim)) {
      if (f.expected?.length && f.approximate && !(f.ssim >= limits.approxSsim)) failures.push(`${f.t}s (${f.scene ?? "-"}): picture differs, SSIM ${f.ssim} < ${limits.approxSsim} even for what the preview approximates (${f.expected.join(", ")})`);
      else if (f.expected?.length) expected.push(`${f.t}s (${f.scene ?? "-"}): SSIM ${f.ssim}, the render draws ${f.expected.join(", ")}`);
      else failures.push(`${f.t}s (${f.scene ?? "-"}): picture differs, SSIM ${f.ssim} < ${limits.ssim}`);
    }
  }
  if (audio) {
    if (Math.abs(audio.offsetMs) > limits.offsetMs) failures.push(`sound ${audio.offsetMs} ms apart (render ${audio.offsetMs > 0 ? "later" : "earlier"} than the preview)`);
    if (Math.abs(audio.loudnessDeltaDb) > limits.loudnessDb) failures.push(`loudness ${audio.loudnessDeltaDb} dB apart`);
  }
  const ssims = compared.map(f => f.ssim).filter(Number.isFinite);
  // no frame could be compared: not a pass (and not a failure of the render): inconclusive
  const status = failures.length ? "fail" : frames.length && !compared.length ? "inconclusive" : "pass";
  return { pass: status === "pass" ? true : status === "fail" ? false : null, status, framesCompared: compared.length, failures, expected, worstSsim: ssims.length ? Math.min(...ssims) : null, meanSsim: ssims.length ? Math.round(ssims.reduce((a, b) => a + b, 0) / ssims.length * 10000) / 10000 : null };
}

/**
 * The whole check: `bundleDir` (a preview bundle of the render's revision), `render` (its file), the plan. Writes the
 * side-by-sides of failing frames into `out` and answers the report.
 */
export async function checkParity({ plan, fidelity = [], bundleDir, mix, render, out, displayFactory, ffmpeg = "ffmpeg", python = "python3", command = null, samples = PARITY.samples, signal, onProgress = () => {} }) {
  const times = paritySamples(plan, { count: samples });
  const renderOnly = renderOnlyEffects(plan, fidelity);
  const work = await mkdtemp(path.join(os.tmpdir(), "studio-parity-"));
  const server = await serveFolder(bundleDir);
  const display = displayFactory({ width: plan.format.width, height: plan.format.height });
  const started = Date.now();
  try {
    await display.start();
    onProgress({ phase: "capture", fraction: 0.1 });
    const shot = await capturePreview({ url: `${server.url}index.html`, times: times.map(s => s.t), width: plan.format.width, height: plan.format.height, out: work, display, python, command, signal });
    const pw = 960, ph = Math.round(960 * plan.format.height / plan.format.width / 2) * 2; // the bundle's 540p picture
    const frames = [];
    for (const [i, s] of times.entries()) {
      onProgress({ phase: "compare", fraction: 0.5 + 0.4 * i / times.length });
      const f = shot.frames.find(x => x.i === i);
      // A take the preview's WebKit did not paint (a VM's WebKit paints no video): its rect black in the
      // preview while the render has a picture there. That rect is left out of the comparison, and said so.
      const unpainted = [];
      for (const v of f.videos ?? []) {
        if (!v.rect || v.ready < 2) continue;
        const [pl, rl] = await Promise.all([meanLuma({ ffmpeg, input: f.file, rect: v.rect, width: pw, height: ph }), meanLuma({ ffmpeg, input: render, t: s.t, rect: v.rect, width: pw, height: ph })]);
        if (rl > 8 && pl < rl * 0.35) unpainted.push(v.rect); // mostly black where the render has a picture
      }
      // a take filling most of the picture unpainted: nothing left to compare in this frame
      const hidden = unpainted.reduce((a, [, , w, h]) => a + w * h, 0);
      const expected = expectedAt(renderOnly, s.t);
      const approximate = expected.length > 0 && onlyApproximateAt(renderOnly, s.t);
      if (hidden > 0.5) { frames.push({ t: s.t, frame: s.frame, scene: s.scene, settled: f.settled, source: f.source ?? null, compared: false, videoNotCompared: unpainted.length, ssim: null, psnr: null, ...(expected.length ? { expected } : {}) }); continue; }
      const cmp = await compareFrame({ ffmpeg, render, t: s.t, png: f.file, width: pw, height: ph, masks: unpainted });
      const row = { ...(unpainted.length ? { videoNotCompared: unpainted.length } : {}), t: s.t, frame: s.frame, scene: s.scene, settled: f.settled, source: f.source ?? null, videos: f.videos ?? [], ssim: Math.round(cmp.ssim * 10000) / 10000, psnr: Number.isFinite(cmp.psnr) ? Math.round(cmp.psnr * 100) / 100 : null, ...(expected.length ? { expected } : {}), ...(approximate ? { approximate } : {}) };
      if (!(row.ssim >= PARITY.ssim)) {
        row.sideBySide = path.join(out, `parity-${String(s.frame).padStart(6, "0")}.png`);
        await compareFrame({ ffmpeg, render, t: s.t, png: f.file, width: pw, height: ph, sideBySide: row.sideBySide, masks: unpainted });
      }
      frames.push(row);
    }
    onProgress({ phase: "audio", fraction: 0.92 });
    const audio = mix ? await compareAudio({ ffmpeg, render, mix }) : null;
    const verdict = parityVerdict({ frames, audio });
    const unpaintedFrames = frames.filter(f => f.videoNotCompared).length;
    if (unpaintedFrames) verdict.notes = [`${unpaintedFrames} of ${frames.length} frames: the preview's WebKit painted no video on this machine (a VM); the takes' areas were left out of those comparisons. Run the check on real hardware to compare them`];
    // every render-only effect of the film, listed whether or not a sampled frame fell on it
    const report = { ...verdict, expectedDifferences: renderOnly, comparedAt: { width: pw, height: ph, quality: shot.ready?.quality ?? "540p" }, frames, audio, seconds: (Date.now() - started) / 1000, limits: PARITY };
    if (report.status === "inconclusive") log.warn("parity inconclusive: no frame could be compared on this machine", { notes: report.notes ?? [] });
    else if (!report.pass) log.warn("PARITY FAILED: the render differs from the preview", { failures: report.failures.slice(0, 10) });
    else log.info("parity passed", { frames: frames.length, worstSsim: report.worstSsim, offsetMs: audio?.offsetMs ?? null });
    return report;
  } finally {
    await display.stop().catch(() => {});
    await server.close();
    await rm(work, { recursive: true, force: true });
  }
}
