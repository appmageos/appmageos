import path from "node:path";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CompositorSession } from "../helpers/compositor-session.js";
import { RECORDER_COMMAND, ScreencastRecorder } from "../helpers/screencast-session.js";
import { finalizeTake } from "../helpers/take-finalize.js";

const TAKE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MARK_KINDS = ["scene", "beat", "caption", "zoom-hint", "note", "sync", "say", "spark", "reply", "cursor", "attempt", "retry"]; // attempt/retry: a shot-runner beat's attempt and a failed one (data.attempt, data.error), so the edit drops failed attempts; say: a line spoken (data.text); spark: a line Spark says as itself (data.text); reply: the Assistant's spoken reply (data.text, StudioRpc.captureMark); cursor: a scripted click/type target (data.rect + data.viewport, or data.screen)

export class CaptureError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

/**
 * Offset that maps `performance.now()` onto the compositor's CLOCK_MONOTONIC milliseconds, from one request answered
 * with the compositor's time `t`. Bun's `process.hrtime` is not CLOCK_MONOTONIC (seen 5 h off), so it is never used.
 */
export function clockOffset(compositorMs, sentAt, receivedAt) {
  return Number.isFinite(compositorMs) ? compositorMs - (sentAt + receivedAt) / 2 : null;
}

/**
 * One compositor event as an event-log line, or null for events a take does not keep. Printable keys arrive from
 * the compositor as `char` only (never the text typed); shortcuts keep their names.
 */
export function eventLogLine(message) {
  const t = Number(message?.t);
  if (!Number.isFinite(t)) return null;
  const at = { x: message.x, y: message.y };
  switch (message.event) {
    case "appmage/pointer#": return { t, type: "pointer", ...at, output: message.output || undefined };
    case "appmage/button#": return { t, type: "button", button: message.button, state: message.state, ...at };
    case "appmage/axis#": return { t, type: "scroll", orientation: message.orientation, delta: message.delta, ...at };
    case "appmage/key#": return { t, type: "key", key: message.key, state: message.state, modifiers: message.modifiers?.length ? message.modifiers : undefined };
    case "appmage/view#": {
      const v = message.view || {};
      return { t, type: "window", change: message.change, view: { id: v.id, appId: v.appId, title: v.title, x: v.x, y: v.y, width: v.width, height: v.height, output: v.output, activated: v.activated, minimized: v.minimized } };
    }
    default: return null;
  }
}

/** A popup/dialog shown or ended, as an event-log line's fields (text cut short; never a password field's value). */
export function transientLogFields(change, data = {}) {
  const text = v => (typeof v === "string" && v ? v.slice(0, 300) : undefined);
  const props = data.props ?? data.payload ?? data.request ?? {};
  return {
    change, requestId: data.requestId, component: data.component, lane: data.lane, reason: data.reason,
    dialogType: text(props.type ?? data.type), title: text(props.title ?? data.title), message: text(props.message ?? data.message),
  };
}

/** wlr-randr --json -> enabled outputs in logical (compositor) pixels, the space window and pointer events use. */
export function logicalOutputs(randr) {
  return (Array.isArray(randr) ? randr : []).filter(o => o.enabled).map(o => {
    const mode = (o.modes ?? o.current ?? []).find(m => m.current) ?? null;
    const scale = Number(o.scale) || 1;
    const rotated = /90|270/.test(String(o.transform ?? ""));
    const w = mode ? (rotated ? mode.height : mode.width) : 0, h = mode ? (rotated ? mode.width : mode.height) : 0;
    return { name: o.name, x: o.position?.x ?? 0, y: o.position?.y ?? 0, width: Math.round(w / scale), height: Math.round(h / scale), scale, pixels: { width: w, height: h } };
  }).filter(o => o.width > 0);
}

/** Seconds a video may be shorter than its take (the recorder's start and the final frame). */
export const SHORT_TAKE_S = 5;
/** { video, take } in seconds when the video is shorter than the take by more than SHORT_TAKE_S, else null. */
export function videoShortfall(videoSeconds, takeSeconds) {
  if (!(videoSeconds > 0) || !(takeSeconds > 0) || takeSeconds - videoSeconds <= SHORT_TAKE_S) return null;
  return { video: Math.round(videoSeconds * 10) / 10, take: Math.round(takeSeconds * 10) / 10 };
}

/**
 * Black-video verdict from ffmpeg blackdetect output. A portal stream that never delivered frames records as black
 * while the recorder reports success, so a take says so instead of looking done.
 */
export function blackVerdict(stderr, duration) {
  let black = 0;
  for (const m of String(stderr).matchAll(/black_duration:\s*([\d.]+)/g)) black += Number(m[1]);
  const ratio = duration > 0 ? Math.min(1, black / duration) : null;
  return { blackSeconds: Math.round(black * 100) / 100, duration: duration > 0 ? Math.round(duration * 100) / 100 : null, blackRatio: ratio === null ? null : Math.round(ratio * 1000) / 1000, ok: ratio === null ? null : ratio < 0.5 };
}

const run = (program, args, options = {}) => new Promise(resolve => {
  execFile(program, args, { maxBuffer: 8 * 1024 * 1024, timeout: options.timeout ?? 120000, env: options.env }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
});

/** Recorder arguments for one take. `video` is a source spec (`screen`, `screen:<output>`, `window:<id>`, `camera:…`). */
// Frame path: gpu (dma-bufs straight to the encoder), memory (frames copied through system memory) or auto.
const SOURCE_FLAG = { auto: "auto", gpu: "pipewiresrc", memory: "appmage" };

export function takeArguments({ video = "screen", audio = [], cursor = "embedded", fps = 60, maxSeconds, pipeline = "auto" } = {}) {
  const args = ["--record-video", video, "--record-cursor", cursor, "--record-fps", String(fps)];
  if (pipeline && pipeline !== "auto") {
    if (!SOURCE_FLAG[pipeline]) throw new CaptureError("CAPTURE_INVALID_INPUT", "pipeline is auto, gpu or memory");
    args.push("--record-source", SOURCE_FLAG[pipeline]);
  }
  for (const track of audio) args.push("--record-audio", track);
  if (maxSeconds) args.push("--record-max-seconds", String(maxSeconds));
  return args;
}

/**
 * CaptureService — takes for Studio and agents (Studio spec §6). A take is a recording plus an event log
 * on the same clock: `<dir>/video.mp4`, `<dir>/events.jsonl` (pointer, buttons, scroll, keys, windows, director
 * marks; `t` in CLOCK_MONOTONIC ms) and `<dir>/take.json`. Video time of an event is
 * `(t * 1e6 - baseTimeMonotonicNs) / 1e9`. One take at a time; the recorder refuses while any other recording runs.
 */
export default class CaptureService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.recorderFactory = config.recorderFactory || (options => new ScreencastRecorder(options));
    this.sessionFactory = config.sessionFactory || (options => new CompositorSession(options));
    this.run = config.run || run;
    this.finalize = config.finalize || finalizeTake;
    this.take = null;
    this.last = null;
  }

  static capabilities() {
    return { reloadable: false };
  }

  waylandEnv() {
    return childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-1" });
  }

  /** Enabled outputs in logical pixels (null when wlr-randr is unavailable). */
  async outputs() {
    const r = await this.run("wlr-randr", ["--json"], { env: this.waylandEnv(), timeout: 5000 });
    if (r.code !== 0) { this.log.warn("output geometry unavailable", { error: r.stderr.trim().slice(-200) }); return null; }
    try { return logicalOutputs(JSON.parse(r.stdout)); } catch (err) { this.log.warn("output geometry unreadable", { error: err.message }); return null; }
  }

  /** Measures how much of a recorded video is black. */
  async videoQuality(file) {
    const probe = await this.run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
    const duration = Number(probe.stdout.trim());
    const r = await this.run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vf", "fps=4,blackdetect=d=0.25:pix_th=0.06:pic_th=0.97", "-an", "-f", "null", "-"], { timeout: 300000 });
    if (r.code !== 0) return { ok: null, error: r.stderr.trim().slice(-200) };
    return blackVerdict(r.stderr, duration);
  }

  emit(name, data) {
    // events: capture-take-started, capture-take-stopped
    try { this.appServer?.io?.emit?.(name, data); } catch (err) { this.log.debug("capture event not delivered", { error: err.message }); }
  }

  /**
   * Starts a take into `dir` (an absolute folder the caller owns; created if missing). Events are subscribed before
   * the recorder starts, so the log covers the whole video.
   */
  // pipeline defaults to memory: on a test laptop (Intel VA) about one take in four came out black on the gpu (dma-buf)
  // path, intermittently and whatever was on screen; the memory path recorded 16 of 16 (2026-12-03).
  async startTake({ dir, id, label, video = "screen", audio = [], cursor = "embedded", fps = 60, maxSeconds, pointerHz = 60, pipeline = "memory" } = {}) {
    if (this.take) throw new CaptureError("CAPTURE_BUSY", `take '${this.take.id}' is still recording`, { take: this.take.id });
    if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new CaptureError("CAPTURE_INVALID_INPUT", "dir must be an absolute folder");
    const takeId = id ?? `take-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-").toLowerCase()}`;
    if (!TAKE_ID_RE.test(takeId)) throw new CaptureError("CAPTURE_INVALID_INPUT", "take ids use lowercase letters, digits and dashes");
    await mkdir(dir, { recursive: true });

    const take = { id: takeId, label: label ?? null, dir, video, audio, cursor, fps, state: "starting", events: 0, marks: 0, startedAt: new Date().toISOString() };
    this.take = take;
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const log = createWriteStream(path.join(dir, "events.jsonl"), { flags: "w" });
    const write = line => { log.write(`${JSON.stringify(line)}\n`); take.events += 1; };
    take.log = log;
    take.write = write;
    const session = this.sessionFactory({ resolveSocketPath: () => compositor.ensureSocketPath(), log: this.log });
    take.session = session;
    session.on("event", message => { const line = eventLogLine(message); if (line) write(line); });
    session.on("closed", () => { if (this.take === take && take.state === "recording") this.log.warn("compositor event stream closed during a take", { take: take.id }); });
    try {
      const sentAt = performance.now();
      const subscribed = await session.request("appmage/subscribe-input", { pointerHz });
      take.offset = clockOffset(Number(subscribed?.t), sentAt, performance.now());
      take.outputs = await this.outputs().catch(() => null);
      if (take.offset === null) throw new CaptureError("CAPTURE_CLOCK_UNAVAILABLE", "the compositor did not report its clock");
      const views = await session.request("appmage/list-views").catch(() => ({ views: [] }));
      write({ t: Number(subscribed.t), type: "windows", views: (views?.views || []).filter(v => v.toplevel).map(v => ({ id: v.id, appId: v.appId, title: v.title, x: v.x, y: v.y, width: v.width, height: v.height, output: v.output, activated: v.activated, minimized: v.minimized })) });
      write({ t: this.now(take), type: "sync", kind: "take-start", take: take.id });
      take.unobserve = await this.observeTransients(take).catch(() => null);
      take.recorder = this.recorderFactory({ onScreen: ({ on, offMs }) => {
        take.write({ t: this.now(take), type: "screen", on });
        take.screenOffMs = (take.screenOffMs || 0) + offMs;
      } });
      const started = await take.recorder.start({ command: RECORDER_COMMAND, args: takeArguments({ video, audio, cursor, fps, maxSeconds, pipeline }), env: this.waylandEnv(), filePath: path.join(dir, "video.mp4") });
      take.recording = started;
      take.state = "recording";
    } catch (err) {
      take.state = "failed";
      await this.closeTake(take);
      this.take = null;
      throw new CaptureError(err.code || "CAPTURE_START_FAILED", err.message);
    }
    this.log.info("take started", { take: take.id, video, audio: audio.length, encoder: take.recording.encoder });
    this.emit("capture-take-started", this.describe(take));
    return this.describe(take);
  }

  /** Adds a director mark (scene, beat, caption, zoom-hint, note, sync) to the current take at this moment. */
  mark({ kind = "note", label, data } = {}) {
    const take = this.take;
    if (!take || take.state !== "recording") throw new CaptureError("CAPTURE_NOT_RECORDING", "no take is recording");
    if (!MARK_KINDS.includes(kind)) throw new CaptureError("CAPTURE_INVALID_INPUT", `mark kind is one of ${MARK_KINDS.join(", ")}`);
    const line = { t: this.now(take), type: "director", kind, ...(label ? { label: String(label).slice(0, 500) } : {}), ...(data !== undefined ? { data } : {}) };
    take.write(line);
    take.marks += 1;
    return { take: take.id, ...line, videoSeconds: this.videoSeconds(take, line.t) };
  }

  /** Now on the compositor's CLOCK_MONOTONIC (ms), through the take's calibrated offset. */
  now(take) {
    return Math.round((performance.now() + take.offset) * 1000) / 1000;
  }

  videoSeconds(take, tMs) {
    const base = Number(take.recording?.baseTimeMonotonicNs);
    return Number.isFinite(base) && base > 0 ? Math.round((tMs * 1e6 - base) / 1e6) / 1e3 : null;
  }

  /** Stops the take, verifies the video and writes take.json. */
  async stopTake() {
    const take = this.take;
    if (!take) throw new CaptureError("CAPTURE_NOT_RECORDING", "no take is recording");
    take.state = "finalizing";
    const endT = this.now(take);
    take.write({ t: endT, type: "sync", kind: "take-end", take: take.id });
    let stopped;
    try {
      stopped = await take.recorder.stop({ recordingId: take.recording.recordingId });
    } catch (err) {
      take.state = "failed";
      await this.closeTake(take);
      this.take = null;
      this.emit("capture-take-stopped", { take: take.id, ok: false, error: err.message });
      throw new CaptureError(err.code || "CAPTURE_STOP_FAILED", err.message);
    }
    await this.closeTake(take);
    take.state = "done";
    const finalized = await this.finalizeVideo(take);
    // A sound-only take (video "none") has no frames to check for black.
    const quality = take.video === "none"
      ? { ok: true, audioOnly: true }
      : await this.videoQuality(path.join(take.dir, "video.mp4")).catch(err => ({ ok: null, error: err.message }));
    // 2026-12-10 default, s04b take 3: the take ran 225 s and the video held 137 s, and every check
    // passed. A video shorter than the take by more than SHORT_TAKE_S had its frames stop arriving.
    const shortBy = take.video === "none" ? null : videoShortfall(quality.duration, this.videoSeconds(take, endT));
    if (shortBy) Object.assign(quality, { ok: false, short: shortBy });
    const warnings = [];
    if (shortBy) warnings.push(`the video is ${shortBy.video} s but the take ran ${shortBy.take} s: frames stopped arriving about ${shortBy.video} s in; retake`);
    if (take.screenOffMs) warnings.push(`the screen was off for ${Math.round(take.screenOffMs / 1000)} s during the take: nothing new was recorded then; retake`);
    if (finalized.action === "kept") warnings.push(`the take was kept as recorded (not compacted${take.video === "none" ? "" : " or retimed"}): ${finalized.error}`);
    if (quality.blackRatio >= 0.5) warnings.push(`the video is black for ${quality.blackSeconds} of ${quality.duration} s: the screen cast probably never delivered frames; retake`);
    const manifest = {
      schemaVersion: 1, id: take.id, label: take.label, startedAt: take.startedAt, endedAt: new Date().toISOString(),
      video: { file: "video.mp4", source: take.video, audio: take.audio, cursor: take.cursor, fps: take.fps, bytes: finalized.after?.bytes ?? stopped.bytes, encoder: stopped.encoder, backend: stopped.source, finalize: finalized },
      clock: { name: "CLOCK_MONOTONIC", baseTimeMonotonicNs: take.recording.baseTimeMonotonicNs ?? stopped.baseTimeMonotonicNs ?? null, eventUnit: "ms", videoTime: "(t * 1e6 - baseTimeMonotonicNs) / 1e9" },
      events: { file: "events.jsonl", count: take.events, marks: take.marks },
      outputs: take.outputs ?? null,
      quality,
    };
    await writeFile(path.join(take.dir, "take.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    this.take = null;
    this.last = { ...this.describe(take), manifest: path.join(take.dir, "take.json"), quality, warnings };
    this.log.info("take finished", { take: take.id, events: take.events, bytes: stopped.bytes, black: quality.blackRatio });
    this.emit("capture-take-stopped", { take: take.id, ok: quality.ok !== false, warnings });
    return this.last;
  }

  /**
   * Rewrites the finished file once: compact (index at the front, no reserved padding) and, when the picture is not
   * at the requested constant frame rate, retimed to it. Event times stay valid: the timeline is unchanged.
   */
  async finalizeVideo(take) {
    try {
      return await this.finalize(path.join(take.dir, "video.mp4"), { fps: Number(take.fps) || 60, run: this.run, log: this.log });
    } catch (err) {
      return { action: "kept", error: err.message };
    }
  }

  /**
   * Popups and dialogs shown during the take, as `transient` lines (component, lane, title and message): the gate
   * fails a take with an error dialog over it (showcase a6, 2026-12-10: "Could not read file: EISDIR" sat over a take
   * whose every step passed).
   */
  async observeTransients(take) {
    const windows = await this.appServer.getService("DesktopWindowService");
    if (typeof windows?.observeTransients !== "function") return null;
    take.write({ t: this.now(take), type: "transient", change: "watching" });
    // what is already showing when the take starts (a dialog raised during setup stays over the take)
    for (const record of windows.activeTransientByLane?.values?.() ?? []) take.write({ t: this.now(take), type: "transient", ...transientLogFields("open", record), already: true });
    return windows.observeTransients((change, data) => {
      if (this.take !== take || !take.write) return;
      take.write({ t: this.now(take), type: "transient", ...transientLogFields(change, data) });
    });
  }

  async closeTake(take) {
    try { take.unobserve?.(); } catch { /* nothing to unwatch */ }
    try { take.session?.close(); } catch { /* the connection is gone either way */ }
    if (take.log) await new Promise(resolve => take.log.end(resolve));
  }

  status() {
    if (this.take) return { ...this.describe(this.take), elapsedSeconds: this.take.recording ? Math.round((Date.now() - this.take.recording.startedAt) / 100) / 10 : 0 };
    return this.last ? { ...this.last } : { state: "idle" };
  }

  describe(take) {
    return { take: take.id, label: take.label, state: take.state, dir: take.dir, video: path.join(take.dir, "video.mp4"), events: take.events, marks: take.marks, encoder: take.recording?.encoder ?? null, backend: take.recording?.source ?? null, startedAt: take.startedAt };
  }
}
