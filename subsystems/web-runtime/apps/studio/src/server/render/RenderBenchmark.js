// The render benchmark: one fixed, representative slice of a Studio film, rendered from scratch, timed per phase.
//
// The slice is generated (no take, no network, no paid service), so every machine renders exactly the same thing and
// two runs compare: a 1080p screen-recording-like take (flat UI, a moving window, text) under camera moves with
// motion blur, narration with burned-in captions, a music bed ducked under it, brand lower thirds, a light sweep,
// director highlights and three timeline scenes. Its mix of overlay frames to film seconds follows the showcase.
// The report is the render's own record (timings.phases, timings.parts, timings.overlays) plus the machine.
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { ensureDir, Logger } from "@appmage/app-sdk/server";
import { StudioDocument } from "../engine/StudioDocument.js";
import { loadTemplateLibrary } from "../engine/plugins/library.js";
import { runProcess, probeMedia } from "./MediaProbe.js";

const log = Logger.fromComponent("studio:render-benchmark");

export const BENCHMARK = Object.freeze({
  seconds: 30,
  width: 1920,
  height: 1080,
  fps: 30,
});

const ffmpegGen = async (ffmpeg, args, out) => {
  const r = await runProcess(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...args, out]);
  if (r.code !== 0) throw new Error(`benchmark media: ffmpeg failed (${r.code}): ${r.stderr.trim().slice(-400)}`);
  return out;
};

/**
 * The generated sources of the slice in `dir`: a take (screen-recording-like, with its own quiet sound), narration
 * lines (speech-like: a voiced tone gated into syllables) and a music bed.
 */
export async function benchmarkMedia(dir, { seconds = BENCHMARK.seconds, width = BENCHMARK.width, height = BENCHMARK.height, fps = BENCHMARK.fps, ffmpeg = "ffmpeg" } = {}) {
  await ensureDir(dir);
  const d = seconds + 2;
  // flat UI: a dark desktop with a grid of panels, a window that moves, a progress bar and a counter (sharp edges, little noise)
  const ui = [
    `color=c=0x1d2230:s=${width}x${height}:r=${fps}:d=${d}`,
    `drawgrid=w=${Math.round(width / 8)}:h=${Math.round(height / 6)}:t=2:c=0x2c3346`,
    `drawbox=x=0:y=0:w=${width}:h=${Math.round(height * 0.05)}:c=0x111522:t=fill`,
    `drawbox=x='${Math.round(width * 0.1)}+${Math.round(width * 0.25)}*(1+sin(t/3))':y=${Math.round(height * 0.2)}:w=${Math.round(width * 0.35)}:h=${Math.round(height * 0.45)}:c=0xe8ecf4:t=fill`,
    `drawbox=x='${Math.round(width * 0.1)}+${Math.round(width * 0.25)}*(1+sin(t/3))':y=${Math.round(height * 0.2)}:w=${Math.round(width * 0.35)}:h=${Math.round(height * 0.04)}:c=0x3b82f6:t=fill`,
    `drawbox=x=${Math.round(width * 0.6)}:y=${Math.round(height * 0.75)}:w='${Math.round(width * 0.3)}*mod(t,6)/6':h=${Math.round(height * 0.02)}:c=0x22d3ee:t=fill`,
    "format=yuv420p",
  ].join(",");
  const take = await ffmpegGen(ffmpeg, ["-f", "lavfi", "-i", ui, "-f", "lavfi", "-i", `anoisesrc=a=0.01:c=pink:d=${d}`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", String(fps * 2), "-c:a", "aac", "-shortest"], path.join(dir, "take.mp4"));
  // speech-like: a voiced tone with vibrato, gated into syllables (about 4 per second) and phrases
  const voice = (f0, len) => `sine=f=${f0}:d=${len},vibrato=f=5:d=0.3,volume='0.6*gt(sin(2*PI*t*4.2)+0.2,0)*gt(sin(2*PI*t*0.35)+0.6,0)':eval=frame`;
  const lines = [];
  for (let i = 0; i < Math.max(1, Math.floor(seconds / 7)); i++) {
    lines.push(await ffmpegGen(ffmpeg, ["-f", "lavfi", "-i", voice(140 + 20 * (i % 3), 5), "-ac", "1", "-ar", "48000"], path.join(dir, `line-${i + 1}.wav`)));
  }
  const music = await ffmpegGen(ffmpeg, ["-f", "lavfi", "-i", `sine=f=220:d=${d}`, "-f", "lavfi", "-i", `sine=f=277:d=${d}`, "-f", "lavfi", "-i", `sine=f=330:d=${d}`,
    "-filter_complex", "[0][1][2]amix=inputs=3,volume='0.5+0.3*sin(2*PI*t*2)':eval=frame,aformat=channel_layouts=stereo", "-ar", "48000"], path.join(dir, "music.wav"));
  return { take, lines, music };
}

/** The slice's document: three scenes over one take, camera moves with motion blur, narration with captions, highlights. */
export async function benchmarkDocument(dir, { registry, overlays = true, seconds = BENCHMARK.seconds, width = BENCHMARK.width, height = BENCHMARK.height, fps = BENCHMARK.fps, ffmpeg = "ffmpeg" } = {}) {
  // the brand templates the slice uses live in the template library
  if (!registry.has("brand-lower-third")) await loadTemplateLibrary(registry, { log });
  const mediaDir = path.join(dir, "sources");
  const media = await benchmarkMedia(mediaDir, { seconds, width, height, fps, ffmpeg });
  const doc = await StudioDocument.create(path.join(dir, "benchmark.amstudio"), { title: "Render benchmark", fps, formats: [{ id: "wide", width, height }] }, { registry, actor: "benchmark" });
  const license = { id: "own" };
  const imp = async (file, id) => {
    const p = await probeMedia(file);
    return doc.importMedia(file, { id, kind: p.kind, facts: p.facts, license, registry, actor: "benchmark" });
  };
  await imp(media.take, "take");
  await imp(media.music, "music");
  for (const [i, f] of media.lines.entries()) await imp(f, `line-${i + 1}`);

  const third = seconds / 3;
  const r3 = v => Math.round(v * 1000) / 1000;
  // one take clip per scene; the second zooms in and out (motion blur), the third pans
  const takeClips = [
    { id: "s1", asset: "asset:take", at: 0, in: 0, out: r3(third), effects: [{ plugin: "fade", params: { in: 0.5, out: 0 } }] },
    { id: "s2", asset: "asset:take", at: r3(third), in: r3(third), out: r3(2 * third), effects: [{ plugin: "motion-blur", params: {} },
      ...(overlays ? [{ plugin: "highlight", params: { marks: [{ from: 1, region: [0.2, 0.2, 0.3, 0.2], style: "pulse", tag: "Result" }, { from: 5, region: [0.3, 0.5, 0.25, 0.1], style: "underline", tag: "You asked" }] } }] : [])],
      camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 1.6, x: 0.35, y: 0.4, ease: "in-out" }, { t: r3(third - 3), zoom: 1.6, x: 0.35, y: 0.4 }, { t: r3(third - 1), zoom: 1, x: 0.5, y: 0.5, ease: "in-out" }] },
    { id: "s3", asset: "asset:take", at: r3(2 * third), in: r3(2 * third), out: r3(seconds), effects: [{ plugin: "motion-blur", params: {} }],
      camera: [{ t: 0, zoom: 1.4, x: 0.3, y: 0.4 }, { t: r3(third - 1), zoom: 1.4, x: 0.7, y: 0.6, ease: "in-out" }] },
  ];
  const texts = ["Every app on the desktop is a web page the system draws.", "The Assistant sees what you see and does what you ask.",
    "Takes are recorded once and reused in every cut.", "Captions come from the narration itself.", "Scenes that did not change are not encoded again."];
  const narration = media.lines.map((_, i) => ({ id: `n${i + 1}`, asset: `asset:line-${i + 1}`, at: r3(1 + i * 7), params: { text: texts[i % texts.length] } }));
  const graphics = [
    { id: "lt1", template: "brand-lower-third", params: { text: "Studio", detail: "Benchmark slice" }, at: 1, duration: 4, effects: [] },
    { id: "lt2", template: "brand-lower-third", params: { text: "Scene three", detail: "A pan with motion blur" }, at: r3(2 * third + 1), duration: r3(Math.min(4, third - 1.5)), effects: [] },
    { id: "sweep", template: "light-sweep", params: {}, at: r3(third - 0.6), duration: 1.2, effects: [] },
  ];
  await doc.patch([
    { op: "replace", path: "/presentation/tracks", value: [
      { id: "v", kind: "video", clips: takeClips },
      ...(overlays ? [{ id: "gfx", kind: "composition", clips: graphics }] : []),
      { id: "n", kind: "audio", role: "narration", clips: narration },
      { id: "m", kind: "audio", role: "music", clips: [{ id: "bed", asset: "asset:music", at: 0, loop: true, volume: 0.35, duration: r3(seconds), effects: [{ plugin: "duck", params: {} }] }] },
    ] },
    { op: "replace", path: "/presentation/captions", value: overlays ? { from: "narration", template: "captions", style: "clean", burnIn: true } : { from: "none" } },
    { op: "add", path: "/presentation/duration", value: r3(seconds) },
    { op: "replace", path: "/presentation/scenes", value: [{ id: "one", at: 0 }, { id: "two", at: r3(third) }, { id: "three", at: r3(2 * third) }] },
  ], { registry, actor: "benchmark" });
  return doc;
}

/** What the machine is, for comparing reports. */
export function machineFacts() {
  const cpus = os.cpus();
  return { host: os.hostname(), cpu: cpus[0]?.model ?? "unknown", threads: os.availableParallelism?.() ?? cpus.length, memoryGiB: Math.round(os.totalmem() / 2 ** 30 * 10) / 10, freeGiB: Math.round(os.freemem() / 2 ** 30 * 10) / 10 };
}

/**
 * Render the benchmark slice from scratch with `renderer` (an OfflineRenderer) and answer its timings. The work
 * directory is removed afterwards unless `keep` (then `dir` is the document, for checking the file by eye).
 */
export async function runBenchmark({ renderer, registry, overlays = true, seconds = BENCHMARK.seconds, exporter = {}, workDir = null, keep = false, signal, onProgress } = {}) {
  const dir = workDir ?? await mkdtemp(path.join(os.tmpdir(), "studio-benchmark-"));
  const started = Date.now();
  try {
    const doc = await benchmarkDocument(dir, { registry, overlays, seconds, ffmpeg: renderer.ffmpeg });
    const prepared = (Date.now() - started) / 1000;
    const state = await doc.state(registry);
    if (state.errors.length) throw new Error(`benchmark document is invalid: ${state.errors.join("; ")}`);
    const record = await renderer.render(doc, state, { exporter, force: true, signal, onProgress });
    const total = record.timings.totalSeconds;
    const report = {
      benchmark: { seconds, overlays, width: BENCHMARK.width, height: BENCHMARK.height, fps: BENCHMARK.fps, prepareSeconds: Math.round(prepared * 10) / 10 },
      machine: machineFacts(),
      speed: Math.round(record.duration / Math.max(total, 1e-3) * 1000) / 1000, // film seconds per wall second
      ...record,
      ...(keep ? { dir: doc.dir } : {}),
    };
    log.info("render benchmark finished", { seconds, total, speed: report.speed, encoder: record.encoder?.name ?? null });
    return report;
  } finally {
    if (!keep && !workDir) await rm(dir, { recursive: true, force: true });
  }
}
