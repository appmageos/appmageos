import { open, stat, rename, rm, readFile } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { standardUserDirectories } from "./user-dirs.js";
import { SoundLevels, readStatusLines } from "./sound-levels.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const MAX_BOXES = 4096;

/** The recorder: appmage-streamd's recording mode, the same capture backend as streaming and Studio. */
export const RECORDER_COMMAND = "/usr/bin/appmage-streamd";

/**
 * Distinct outputs from the compositor state (appmage/get-state targets): name, layout position and logical size.
 */
export function outputsFromCompositorState(state) {
  const outputs = new Map();
  for (const target of state?.targets || []) {
    if (!target?.output || outputs.has(target.output)) continue;
    outputs.set(target.output, {
      name: target.output,
      x: Number(target.layoutX) || 0,
      y: Number(target.layoutY) || 0,
      width: Number(target.logicalWidth) || 0,
      height: Number(target.logicalHeight) || 0
    });
  }
  return [...outputs.values()].filter(output => output.width > 0 && output.height > 0);
}

/**
 * Repackages a finished recording without re-encoding (`ffmpeg -c copy`), dropping the header
 * space the recorder reserves for a long recording (about 47 MB for its 12-hour default, which
 * a few seconds of voice never use). Always the plain MP4 muxer: for ".m4a" ffmpeg would pick
 * the iPod one, which cannot hold Opus. The original stays when repackaging fails.
 */
export async function compactRecording(file, { execFileImpl = execFile, timeoutMs = 60000 } = {}) {
  const temp = `${file}.compact${file.slice(file.lastIndexOf("."))}`;
  try {
    await new Promise((resolve, reject) => execFileImpl("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-c", "copy", "-movflags", "+faststart", "-f", "mp4", temp],
      { env: childEnvironment(), timeout: timeoutMs }, (error) => error ? reject(error) : resolve()));
    await rename(temp, file);
    return { compacted: true, bytes: (await stat(file)).size };
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    return { compacted: false, bytes: (await stat(file).catch(() => ({ size: 0 }))).size };
  }
}

/** Where an everyday recording is saved: screen recordings in Screencasts inside the person's Videos folder, sound-only
 * (voice) recordings in Recordings inside their Music folder; both folders from the shared resolver (user-dirs.js). */
export function recordingTarget({ home, dirs = standardUserDirectories(home), video = "screen", stamp, id }) {
  if (video === "none") {
    const dir = path.join(dirs.music, "Recordings");
    return { dir, file: path.join(dir, `Recording_${stamp}_${id}.m4a`), kind: "audio" };
  }
  const dir = path.join(dirs.videos, "Screencasts");
  return { dir, file: path.join(dir, `Screencast_${stamp}_${id}.mp4`), kind: "video" };
}

/**
 * appmage-streamd recording arguments. A region (global logical coordinates) is recorded from the output that holds
 * its centre, cropped on the GPU path to the part inside that output; colour is BT.709 limited range with matching
 * stream metadata. The pointer is drawn into the video unless `cursor` says otherwise.
 */
export function recordArguments({ region = null, output: monitor = null, outputs = [], cursor = "embedded", audio = [], fps = 60, video = "screen" } = {}) {
  const args = ["--record-cursor", cursor, "--record-fps", String(fps)];
  for (const track of audio) args.push("--record-audio", track);
  // Sound only (a voice recording): no video stream at all.
  if (video === "none") {
    if (!audio.length) throw recorderError("RECORDING_NEEDS_AUDIO", "A sound-only recording needs an audio source (mic or desktop)");
    args.push("--record-video", "none");
    return args;
  }
  if (!region) {
    args.push("--record-video", monitor ? `screen:${monitor}` : "screen");
    return args;
  }
  const cx = region.x + region.width / 2;
  const cy = region.y + region.height / 2;
  const output = outputs.find(o => cx >= o.x && cx < o.x + o.width && cy >= o.y && cy < o.y + o.height)
    || (outputs.length === 1 ? outputs[0] : null);
  if (!output) throw recorderError("SCREENSHOT_REGION_INVALID", "The region is not on a known screen");
  const left = Math.max(region.x, output.x);
  const top = Math.max(region.y, output.y);
  const right = Math.min(region.x + region.width, output.x + output.width);
  const bottom = Math.min(region.y + region.height, output.y + output.height);
  if (right - left < 2 || bottom - top < 2) throw recorderError("SCREENSHOT_REGION_INVALID", "The region is outside the screen");
  args.push("--record-video", `screen:${output.name}`,
    "--record-crop", [left - output.x, top - output.y, right - left, bottom - top].map(v => Math.round(v)).join(","),
    "--record-crop-reference", `${Math.round(output.width)},${Math.round(output.height)}`);
  return args;
}

/** Parses one box header at offset; `limit` is how far the box may extend (the file size, or the parent end). */
function readBox(buffer, offset, limit, available = buffer.length) {
  if (offset + 8 > available) return null;
  let size = buffer.readUInt32BE(offset);
  const type = buffer.toString("latin1", offset + 4, offset + 8);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > available) return null;
    size = Number(buffer.readBigUInt64BE(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (!Number.isSafeInteger(size) || size < header || offset + size > limit) return null;
  return { type, size, header };
}

function inspectMoov(buffer) {
  const found = { mvhd: null, tracks: 0, samples: 0, boxes: 0 };
  const walk = (start, end, depth) => {
    let offset = start;
    while (offset < end) {
      if (++found.boxes > MAX_BOXES || depth > 8) throw new Error("movie header is not bounded");
      const box = readBox(buffer, offset, end);
      if (!box) throw new Error("movie header has a truncated box");
      const body = offset + box.header;
      if (box.type === "mvhd") {
        const version = buffer[body];
        if (version === 1) found.mvhd = { timescale: buffer.readUInt32BE(body + 20), duration: Number(buffer.readBigUInt64BE(body + 24)) };
        else found.mvhd = { timescale: buffer.readUInt32BE(body + 12), duration: buffer.readUInt32BE(body + 16) };
      } else if (box.type === "trak") {
        found.tracks += 1;
      } else if (box.type === "stsz") {
        found.samples += buffer.readUInt32BE(body + 8);
      }
      if (MP4_CONTAINERS.has(box.type)) walk(body, offset + box.size, depth + 1);
      offset += box.size;
    }
  };
  walk(0, buffer.length, 0);
  return found;
}

/**
 * Bounded structural validation of a finalized MP4: complete top-level box chain to EOF, a movie header with a
 * positive duration, at least one track with samples and non-empty media data. Installed decode remains a separate proof.
 */
export async function verifyMp4File(filePath, { maxMoovBytes = 16 * 1024 * 1024 } = {}) {
  const fail = message => Object.assign(new Error(message), { code: "RECORDING_VERIFY_FAILED" });
  const metadata = await stat(filePath);
  if (!metadata.isFile() || metadata.size < 32) throw fail("Screencast output is not a finalized regular file");
  const handle = await open(filePath, "r");
  try {
    const seen = { ftyp: false, moov: null, mdat: 0, moof: 0 };
    let offset = 0;
    let boxes = 0;
    while (offset < metadata.size) {
      if (++boxes > MAX_BOXES) throw fail("Screencast output has too many top-level boxes");
      const head = Buffer.alloc(16);
      const { bytesRead } = await handle.read(head, 0, Math.min(16, metadata.size - offset), offset);
      const box = readBox(head, 0, metadata.size - offset, bytesRead);
      if (!box) throw fail("Screencast output has a truncated or invalid box");
      const size = box.size;
      if (offset === 0 && box.type !== "ftyp") throw fail("Screencast output has no MP4 container header");
      if (box.type === "ftyp") seen.ftyp = true;
      if (box.type === "mdat") seen.mdat += size - box.header;
      if (box.type === "moof") seen.moof += 1;
      if (box.type === "moov") {
        const bodyLength = size - box.header;
        if (bodyLength > maxMoovBytes) throw fail("Screencast movie header is too large to validate");
        const body = Buffer.alloc(bodyLength);
        await handle.read(body, 0, bodyLength, offset + box.header);
        try { seen.moov = inspectMoov(body); } catch (error) { throw fail(`Screencast movie header is invalid: ${error.message}`); }
      }
      offset += size;
    }
    if (!seen.ftyp) throw fail("Screencast output has no MP4 container header");
    if (!seen.moov) throw fail("Screencast output has no movie header (not finalized)");
    // A fragmented file (appmage-streamd) keeps its samples in moof fragments, so its movie header may carry no
    // duration; the fragments with media data are the proof there.
    if (!(seen.moov.mvhd?.timescale > 0 && (seen.moov.mvhd?.duration > 0 || seen.moof > 0))) throw fail("Screencast output has no playable duration");
    if (seen.moov.tracks < 1) throw fail("Screencast output has no video track");
    if (seen.mdat <= 0) throw fail("Screencast output has no media data");
    if (seen.moov.samples < 1 && seen.moof < 1) throw fail("Screencast output has no recorded frames");
    return { bytes: metadata.size, durationSeconds: seen.moov.mvhd.duration / seen.moov.mvhd.timescale, tracks: seen.moov.tracks, samples: seen.moov.samples, fragments: seen.moof };
  } finally {
    await handle.close();
  }
}

/** What the recorder calls a refusal, and the code it has here. */
const RECORDER_ERRORS = { "screen-off": "RECORDING_SCREEN_OFF" };

function recorderError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/**
 * Lists this user's screen recorders by argv-based pgrep: wf-recorder, and appmage-streamd only in recording mode
 * (the streaming daemon itself is not a recorder). Fails closed when it cannot tell.
 */
/** Studio's take recorder (StudioService owns it) writes into a Studio document; it is not an orphan. */
const STUDIO_TAKE_OUTPUT = /\.amstudio\//u;

export function listUserRecorders({ uid = process.getuid?.(), execFileImpl = execFile, readCmdline = (pid) => readFile(`/proc/${pid}/cmdline`, "utf8") } = {}) {
  const run = args => new Promise((resolve, reject) => {
    execFileImpl("pgrep", ["-u", String(uid), ...args], { timeout: 3000, maxBuffer: 4096 }, (error, stdout) => {
      if (!error) return resolve(String(stdout).split("\n").filter(Boolean).map(Number).filter(Number.isInteger));
      if (error.code === 1) return resolve([]);
      reject(recorderError("RECORDING_STATE_UNKNOWN", `Cannot determine whether a recorder is running: ${error.message}`));
    });
  });
  // A Studio take runs beside a screencast (filming "record my screen" by voice, 2026-12-04);
  // a recorder that exited while listed is not counted.
  const notStudio = async (pid) => {
    try {
      const args = String(await readCmdline(pid)).split("\0");
      const out = args[args.indexOf("--record-out") + 1] || "";
      return !STUDIO_TAKE_OUTPUT.test(out);
    } catch { return false; }
  };
  return Promise.all([run(["-x", "wf-recorder"]), run(["-f", "appmage-streamd .*--record-out"])])
    .then(async ([legacy, streamd]) => {
      const kept = await Promise.all(streamd.map(async (pid) => ((await notStudio(pid)) ? pid : null)));
      return [...legacy, ...kept.filter((pid) => pid !== null)];
    });
}

/**
 * One owned screen recording per user session. Identity is an opaque id minted here and retained from spawn until the
 * child's exit is confirmed. Start and stop observe the real process lifecycle and file finalization; every wait is
 * bounded, and while an owned child may still be alive no other recording may start.
 */
/**
 * How long a stop may take to finish the file: the base wait, plus 3 s for each minute recorded (a long take has more
 * queued work to drain at the end), at most `maxMs`. Studio takes of 9-12 min failed at the fixed 10 s (2026-12-09/10,
 * default and test laptop: "did not finish writing the file in time"). appmage-streamd's own end-of-stream wait scales the same
 * way and stays below this cap, so its own reason reaches the person when it gives up.
 */
export function stopBudgetMs({ baseMs = 10000, recordedMs = 0, maxMs = 120000 } = {}) {
  return Math.min(maxMs, Math.max(baseMs, baseMs + Math.max(0, recordedMs) / 20));
}

/**
 * How much longer than appmage-streamd's own limits the session waits after a stop: streamd's recording loop gives
 * up at its finish limit and its watchdog 5 s later, each with its own reason; the session's SIGKILL comes after
 * both, so the person reads streamd's reason and the file keeps what was written (2026-12-10 default b2).
 */
export const STREAMD_STOP_MARGIN_MS = 10000;

export class ScreencastRecorder {
  /**
   * `readyOn`: "status" waits for the recorder's own `{"event":"started"}` stdout line (appmage-streamd: the first
   * frame was captured); "file" waits for the output file to appear (wf-recorder). `fileFlag` names the output file.
   */
  constructor({ spawnImpl = spawn, listRecorders = listUserRecorders, verifyOutput = verifyMp4File, statImpl = stat, readyOn = "status", fileFlag = "--record-out", startTimeoutMs = 20000, stopTimeoutMs = 10000, stopMarginMs = STREAMD_STOP_MARGIN_MS, maxStopTimeoutMs = 120000, growthWindowMs = 2000, killWaitMs = 2000, pollMs = 50, onChange = () => {}, onScreen = () => {}, now = () => Date.now() } = {}) {
    Object.assign(this, { spawnImpl, listRecorders, verifyOutput, statImpl, readyOn, fileFlag, startTimeoutMs, stopTimeoutMs, stopMarginMs, maxStopTimeoutMs, growthWindowMs, killWaitMs, pollMs, onChange, onScreen, now });
    this.current = null;
    this.last = null;
    this.starting = false;
  }

  /** True while an owned child may still be alive. */
  holdsChild() {
    return Boolean(this.current && !this.current.exited);
  }

  async start({ command = RECORDER_COMMAND, args = [], env = childEnvironment(), filePath }) {
    if (this.starting || this.holdsChild()) {
      const unsettled = this.current?.state === "unconfirmed";
      throw recorderError(unsettled ? "RECORDING_UNSETTLED" : "ALREADY_RECORDING",
        unsettled ? "A previous recorder has not been confirmed stopped" : "A screen recording is already in progress",
        { recordingId: this.current?.recordingId || null });
    }
    this.starting = true;
    let record = null;
    try {
      const foreign = await this.listRecorders();
      if (foreign.length) throw recorderError("RECORDING_UNKNOWN_ACTIVE", "A recorder this session did not start is running; it was not stopped or replaced");
      record = { recordingId: randomUUID(), filePath, startedAt: this.now(), state: "starting", child: null, stderr: "", exitCode: null, signal: null, error: null, exited: false, spawnError: null, waiters: [], stopPromise: null,
        sound: new SoundLevels(args.filter((_, at) => args[at - 1] === "--record-audio"), { now: this.now }) };
      const markExited = () => {
        if (record.exited) return;
        record.exited = true;
        for (const waiter of record.waiters.splice(0)) waiter();
      };
      const child = this.spawnImpl(command, [...args, this.fileFlag, filePath], { env, stdio: ["ignore", "pipe", "pipe"], detached: false });
      record.child = child;
      this.current = record;
      child.on("error", error => {
        record.spawnError = error;
        // only a failed spawn proves there is no process; a kill error proves nothing
        if (child.pid === undefined || error?.code === "ENOENT") markExited();
      });
      child.on("close", (code, signal) => { record.exitCode = code; record.signal = signal; markExited(); });
      child.stderr?.on("data", chunk => { record.stderr = `${record.stderr}${chunk}`.slice(-2048); });
      readStatusLines(child.stdout, status => {
        if (status.event === "level") return record.sound.note(status);
        if (status.event === "started") { record.status = status; record.sound.restart(); }
        if (status.event === "screen") this._noteScreen(record, status.on === true);
        if (status.event === "error") { record.statusError = String(status.message || "recording failed"); record.errorCode = RECORDER_ERRORS[status.code] || null; }
      });

      const deadline = this.now() + this.startTimeoutMs;
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, this.pollMs));
        if (record.exited && record.spawnError) throw this._failStart(record, recorderError("RECORDER_UNAVAILABLE", `Cannot start ${command}: ${record.spawnError.message}`));
        if (record.exited) throw this._failStart(record, recorderError(record.errorCode || "RECORDER_EXITED", record.statusError || record.stderr.trim() || `${command} exited immediately (${record.exitCode ?? record.signal})`));
        if (record.statusError) {
          await this._terminate(record);
          throw this._failStart(record, recorderError(record.errorCode || "RECORDER_EXITED", record.statusError));
        }
        if (this.readyOn === "status" ? Boolean(record.status) : await this.statImpl(filePath).then(info => info.isFile(), () => false)) break;
        if (this.now() > deadline) {
          const settled = await this._terminate(record);
          throw this._failStart(record, settled
            ? recorderError("RECORDER_START_TIMEOUT", `${command} produced no output file in time`)
            : recorderError("RECORDING_UNSETTLED", `${command} produced no output file and did not confirm exit`, { recordingId: record.recordingId }), !settled);
        }
      }
      record.state = "recording";
      record.waiters.push(() => {
        // an exit nobody asked for ends the recording as a failure the panel can see
        if (this.current === record && record.state === "recording") {
          record.state = "failed";
          record.error = record.stderr.trim() || `recorder exited unexpectedly (${record.exitCode ?? record.signal})`;
          this.last = this.snapshot(record);
          this.onChange("failed", { ...this.last, unasked: true });
        }
      });
      if (record.exited) {
        record.waiters.splice(0).forEach(waiter => waiter());
      }
      this.onChange("started", this.snapshot(record));
      return this.snapshot(record);
    } finally {
      this.starting = false;
    }
  }

  /** The recorded screen went off (lid, power button) or came back. A screen that is off gives no pictures. */
  _noteScreen(record, on) {
    if (on === (record.screenOffAt === undefined)) return;
    const offMs = on ? this.now() - record.screenOffAt : 0;
    record.screenOffAt = on ? undefined : this.now();
    if (record === this.current && record.state === "recording") this.onScreen({ on, offMs }, this.snapshot(record));
  }

  _failStart(record, error, unsettled = false) {
    if (unsettled) {
      record.state = "unconfirmed";
      record.error = error.message;
      this.last = this.snapshot(record);
    } else {
      record.state = "failed";
      record.error = error.message;
      this.last = this.snapshot(record);
      if (this.current === record) this.current = null;
    }
    return error;
  }

  /** SIGKILL and wait a bounded time for confirmed exit. */
  async _terminate(record) {
    if (record.exited) return true;
    let sent = false;
    try { sent = record.child.kill("SIGKILL") !== false; } catch { sent = false; }
    return this._waitExit(record, this.killWaitMs).then(exited => exited || (sent && false));
  }

  _waitExit(record, ms) {
    if (record.exited) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const index = record.waiters.indexOf(onExit);
        if (index >= 0) record.waiters.splice(index, 1);
        resolve(false);
      }, ms);
      const onExit = () => { clearTimeout(timer); resolve(true); };
      record.waiters.push(onExit);
    });
  }

  /**
   * Waits for the recorder to finish its file after SIGINT: the stop budget for the recording's length, and longer
   * while the file is still growing (the end is still being written), never past maxStopTimeoutMs.
   */
  async _waitFinish(record) {
    const begun = Date.now();
    const budget = stopBudgetMs({ baseMs: this.stopTimeoutMs + this.stopMarginMs, recordedMs: this.now() - record.startedAt, maxMs: this.maxStopTimeoutMs });
    const cap = Math.max(budget, this.maxStopTimeoutMs);
    if (await this._waitExit(record, budget)) return true;
    let last = await this.statImpl(record.filePath).then(info => info.size, () => null);
    while (Date.now() - begun < cap) {
      if (await this._waitExit(record, Math.min(this.growthWindowMs, cap - (Date.now() - begun)))) return true;
      const size = await this.statImpl(record.filePath).then(info => info.size, () => null);
      if (size === null || size === last) return false;
      last = size;
    }
    return record.exited;
  }

  async stop({ recordingId }) {
    const record = this.current;
    if (!record || record.recordingId !== recordingId) {
      throw recorderError("STALE_RECORDING", "That recording is not the current recording", { recordingId: record?.recordingId || null });
    }
    if (record.state === "starting") throw recorderError("RECORDING_NOT_READY", "The recording has not finished starting", { recordingId });
    if (!record.stopPromise) {
      record.stopPromise = this._stop(record).finally(() => { record.stopPromise = null; });
    }
    return record.stopPromise;
  }

  async _stop(record) {
    const recordingId = record.recordingId;
    if (record.state === "failed" && record.exited) throw recorderError("RECORDING_FAILED", record.error || "The recording had already failed", { recordingId });
    if (!record.exited) {
      record.state = "finalizing";
      if (record.state !== "unconfirmed") {
        try { record.child.kill("SIGINT"); } catch { /* escalated below if no exit is confirmed */ }
      }
      let exited = await this._waitFinish(record);
      if (!exited) {
        exited = await this._terminate(record);
        if (!exited) {
          record.state = "unconfirmed";
          record.error = "The recorder did not confirm exit after SIGKILL; it may still be running";
          this.last = this.snapshot(record);
          this.onChange("failed", this.last);
          throw recorderError("RECORDING_UNSETTLED", record.error, { recordingId });
        }
        record.state = "failed";
        const tail = record.stderr.trim().split("\n").slice(-3).join(" | ").slice(-400);
        record.error = `The recorder did not finish writing the file in time and was terminated${tail ? ` (recorder said: ${tail})` : ""}`;
        this.last = this.snapshot(record);
        this.onChange("failed", this.last);
        throw recorderError("RECORDING_FINALIZE_TIMEOUT", record.error, { recordingId });
      }
    }
    if (record.exitCode !== 0) {
      record.state = "failed";
      record.error = record.statusError || record.stderr.trim() || `recorder exited with ${record.exitCode ?? record.signal}`;
      this.last = this.snapshot(record);
      this.onChange("failed", this.last);
      throw recorderError("RECORDING_FAILED", record.error, { recordingId });
    }
    let verified;
    try {
      verified = await this.verifyOutput(record.filePath);
    } catch (error) {
      record.state = "failed";
      record.error = error.message;
      this.last = this.snapshot(record);
      this.onChange("failed", this.last);
      throw recorderError(error.code || "RECORDING_VERIFY_FAILED", error.message, { recordingId });
    }
    record.state = "finished";
    record.bytes = verified.bytes;
    record.endedAt = this.now();
    this.last = this.snapshot(record);
    this.current = null;
    this.onChange("stopped", this.last);
    return this.last;
  }

  screenOff() {
    return this.current?.state === "recording" && this.current.screenOffAt !== undefined;
  }

  /** How loud each recorded sound track is now; empty when nothing with sound is being recorded. */
  sound() {
    return this.current?.state === "recording" ? this.current.sound.read() : [];
  }

  snapshot(record) {
    return { recordingId: record.recordingId, state: record.state, filepath: record.filePath, startedAt: record.startedAt, endedAt: record.endedAt || null, bytes: record.bytes ?? null, error: record.error || null, exitCode: record.exitCode, ownedChildMayLive: !record.exited,
      encoder: record.status?.encoder ?? null, source: record.status?.source ?? null, baseTimeMonotonicNs: record.status?.baseTimeMonotonicNs ?? null,
      screenOff: record.state === "recording" && record.screenOffAt !== undefined };
  }

  async status() {
    if (this.current) {
      const snapshot = this.snapshot(this.current);
      if (this.current.state === "recording") {
        const info = await this.statImpl(this.current.filePath).catch(() => null);
        snapshot.bytes = info?.isFile?.() ? info.size : null;
        snapshot.elapsedMs = this.now() - this.current.startedAt;
      }
      if (this.current.state === "unconfirmed") snapshot.state = "unknown";
      return snapshot;
    }
    let foreign = [];
    try { foreign = await this.listRecorders(); } catch { return { state: "unknown", recordingId: null, error: "Cannot determine recorder state" }; }
    if (foreign.length) return { state: "unknown", recordingId: null, error: "A recorder this session did not start is running" };
    return this.last ? { ...this.last } : { state: "idle", recordingId: null };
  }
}
