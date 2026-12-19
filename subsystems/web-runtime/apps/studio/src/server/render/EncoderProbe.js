// Which H.264 encoder a render uses (render speed, 2026-12-11): hardware when this machine has one that really
// encodes, libx264 otherwise. Generic: every candidate is tried with a real test encode (a few 1080p frames through
// the exact upload and codec arguments a part uses), never assumed from a driver name or `ffmpeg -encoders`.
//
// Candidates, in order: VAAPI (each /dev/dri/renderD* node; AMD and Intel on Linux), NVENC, Quick Sync, AMF, then
// libx264. The choice is per process (probed once) and part of every part key, as its arguments are: a part made by
// one encoder is never reused for another.
//
// Quality is matched, not assumed. VAAPI qp 16 was measured against libx264 crf 18 / medium / tune animation on
// 24 s of 1080p screen footage from a lossless reference (Vega iGPU, 2026-12-11): VMAF 97.13 vs 96.94, SSIM 0.9954
// vs 0.9955 (qp 17: 97.01 / 0.9950, a little under on SSIM), files about twice the size. NVENC, Quick Sync and AMF
// have not been measured on a machine of theirs yet (`measured: false`): they start at the same qp, and the render
// record names the encoder so a render can be checked. A render asks for libx264 with exporter.encoder "cpu".
import { readdir } from "node:fs/promises";
import { Logger } from "@appmage/app-sdk/server";
import { runProcess } from "./MediaProbe.js";

const log = Logger.fromComponent("studio:encoder-probe");

/**
 * The encoders, with their arguments: `global` before the inputs (a hardware device), `upload` appended to the
 * graph's output chain (software frames to the device), `codec` the video codec options. `quality` is the
 * constant-quality value matched to libx264 crf 18.
 */
export const ENCODERS = Object.freeze({
  vaapi: { codec: "h264_vaapi", quality: 16, measured: true,
    args: ({ device, quality }) => ({ global: ["-init_hw_device", `vaapi=va:${device}`, "-filter_hw_device", "va"], upload: ["format=nv12", "hwupload"],
      codec: ["-c:v", "h264_vaapi", "-rc_mode", "CQP", "-qp", String(quality), "-profile:v", "high"] }) },
  nvenc: { codec: "h264_nvenc", quality: 16, measured: false,
    args: ({ quality }) => ({ global: [], upload: ["format=yuv420p"], codec: ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "constqp", "-qp", String(quality), "-profile:v", "high"] }) },
  qsv: { codec: "h264_qsv", quality: 16, measured: false,
    args: ({ quality }) => ({ global: [], upload: ["format=nv12"], codec: ["-c:v", "h264_qsv", "-preset", "slower", "-global_quality", String(quality), "-profile:v", "high"] }) },
  amf: { codec: "h264_amf", quality: 16, measured: false,
    args: ({ quality }) => ({ global: [], upload: ["format=nv12"], codec: ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", String(quality), "-qp_p", String(quality), "-profile:v", "high"] }) },
});

/** The render nodes of this machine's GPUs (VAAPI devices), sorted. */
export async function renderNodes(dir = "/dev/dri") {
  try { return (await readdir(dir)).filter(n => /^renderD\d+$/.test(n)).sort().map(n => `${dir}/${n}`); } catch { return []; }
}

/** The candidates to try, in order: [{id, device?}]. */
export async function candidates({ nodes = renderNodes } = {}) {
  return [...(await nodes()).map(device => ({ id: "vaapi", device })), { id: "nvenc" }, { id: "qsv" }, { id: "amf" }];
}

/** The argument parts of one encoder choice (`{id: "cpu"}` or a probed hardware entry). */
export function encoderArgs(choice) {
  if (!choice || choice.id === "cpu") return null;
  const e = ENCODERS[choice.id];
  if (!e) throw new Error(`unknown encoder ${choice.id}`);
  return { id: choice.id, ...e.args({ device: choice.device, quality: choice.quality ?? e.quality }) };
}

/** A few 1080p frames through the encoder's own upload and codec arguments; ok when ffmpeg exits 0 and wrote packets. */
export async function testEncode(choice, { ffmpeg = "ffmpeg", run = runProcess, timeoutMs = 20000 } = {}) {
  const a = encoderArgs(choice);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await run(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", ...a.global, "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=0.2",
      "-vf", ["format=yuv420p", ...a.upload].join(","), ...a.codec, "-frames:v", "6", "-f", "h264", "pipe:1"], { signal: controller.signal });
    const ok = r.code === 0 && r.stdout.length > 0;
    return { ok, ms: Date.now() - started, ...(ok ? {} : { error: r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300) || `exit ${r.code}` }) };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The encoders that work here, tried in order: {chosen, tried: [{id, device, ok, ms, error}]}. `chosen` is the first
 * that worked, or {id: "cpu"}.
 */
export async function probeEncoders({ ffmpeg = "ffmpeg", run = runProcess, nodes = renderNodes } = {}) {
  const tried = [];
  for (const c of await candidates({ nodes })) {
    const r = await testEncode(c, { ffmpeg, run });
    tried.push({ ...c, ...r });
    if (r.ok) return { chosen: { ...c, quality: ENCODERS[c.id].quality }, tried };
  }
  return { chosen: { id: "cpu" }, tried };
}

let probed = null;
/** This process's probe, made once (a failed or slow device is not tried again on every render). */
export function encoderChoice(options = {}) {
  probed ??= probeEncoders(options).then(r => {
    log.info("render encoder", { chosen: r.chosen.id, device: r.chosen.device ?? null, tried: r.tried.map(t => `${t.id}${t.device ? `@${t.device}` : ""}:${t.ok ? "ok" : "no"}`) });
    return r;
  });
  return probed;
}

/** Forget the probe (tests; a device added). */
export function resetEncoderChoice() { probed = null; }

/**
 * The encoder a render uses for `exporter.encoder`: "auto" (default: the probed hardware encoder, else CPU), "cpu",
 * or a hardware id ("vaapi", "nvenc", "qsv", "amf"), refused when the probe found it not working.
 */
const ALIASES = { libx264: "cpu", h264_vaapi: "vaapi", h264_nvenc: "nvenc", h264_qsv: "qsv", h264_amf: "amf" };

export async function resolveEncoder(wanted = "auto", options = {}) {
  wanted = ALIASES[wanted] ?? wanted;
  if (wanted === "cpu") return { id: "cpu" };
  const { chosen, tried } = await encoderChoice(options);
  if (wanted === "auto") return chosen;
  const hit = tried.find(t => t.id === wanted && t.ok);
  if (!hit) throw Object.assign(new Error(`encoder ${wanted} does not work on this machine (${tried.filter(t => t.id === wanted).map(t => t.error).join("; ") || "not found"})`), { code: "STUDIO_ENCODER_UNAVAILABLE" });
  return { ...hit, quality: ENCODERS[wanted].quality };
}
