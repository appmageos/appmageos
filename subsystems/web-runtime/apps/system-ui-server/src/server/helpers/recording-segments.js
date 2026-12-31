import { rename, rm, writeFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

/**
 * Pause and resume for a screen recording. The recorder (appmage-streamd) has no pause, so a pause
 * finishes the current piece and a resume starts a new one with the same arguments. Stop joins the pieces into the
 * one file the recording promised, without re-encoding (`ffmpeg -f concat -c copy`). A recording that is never
 * paused is exactly the recorder's own file: no join, no copy.
 *
 * The recording keeps one identity for its whole life (the first piece's recordingId): callers never see the pieces.
 * While a pause or resume swaps pieces, `transitioning` is true, so the owner can hold back the recorder's own
 * started/stopped events, which would otherwise tell the panel the recording ended.
 */
export class SegmentedRecording {
  constructor({ recorder, join = joinMp4Pieces, renameImpl = rename, rmImpl = rm, statImpl = stat, verify = null, now = () => Date.now(),
    resumeAttempts = 4, resumeDelayMs = 400, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    if (!recorder) throw new Error("SegmentedRecording needs a recorder");
    this.recorder = recorder;
    this.join = join;
    this.renameImpl = renameImpl;
    this.rmImpl = rmImpl;
    this.statImpl = statImpl;
    this.verify = verify;
    this.now = now;
    this.resumeAttempts = Math.max(1, resumeAttempts);
    this.resumeDelayMs = resumeDelayMs;
    this.sleep = sleep;
    this.session = null;
    this.transitioning = false;
  }

  owns(recordingId) {
    return Boolean(this.session && this.session.id === recordingId);
  }

  piecePath(index) {
    const final = this.session.finalPath;
    const dot = final.lastIndexOf(".");
    return `${final.slice(0, dot)}.part${index}${final.slice(dot)}`;
  }

  check(recordingId) {
    if (!this.owns(recordingId)) throw codeError("STALE_RECORDING", "That recording is not the current recording", recordingId);
    if (this.busy) throw codeError("RECORDING_NOT_READY", "The recording is still switching between paused and recording", recordingId);
  }

  async start({ command, args, env, filePath }) {
    if (this.session) throw codeError("ALREADY_RECORDING", "A screen recording is already in progress", this.session.id);
    const started = await this.recorder.start({ command, args, env, filePath });
    this.session = { id: started.recordingId, finalPath: filePath, command, args, env, pieces: [], childId: started.recordingId, paused: false, activeMs: 0, resumedAt: this.now(), startedAt: started.startedAt };
    return { ...started, recordingId: this.session.id };
  }

  /** Finishes the current piece. Paused time is not in the video and not in the elapsed time. */
  async pause({ recordingId }) {
    this.check(recordingId);
    const s = this.session;
    if (s.paused) return this.state();
    this.busy = true;
    this.transitioning = true;
    try {
      const stopped = await this.recorder.stop({ recordingId: s.childId });
      const piece = this.piecePath(s.pieces.length);
      if (stopped.filepath !== piece) await this.renameImpl(stopped.filepath, piece);
      s.pieces.push(piece);
      s.activeMs += Math.max(0, this.now() - s.resumedAt);
      s.paused = true;
      s.childId = null;
      return this.state();
    } finally {
      this.busy = false;
      this.transitioning = false;
    }
  }

  async resume({ recordingId }) {
    this.check(recordingId);
    const s = this.session;
    if (!s.paused) return this.state();
    this.busy = true;
    this.transitioning = true;
    try {
      // The screen source can still be held for a moment after the previous piece stopped (found live: "pipewiresrc
      // could not start" right after a pause), so a resume tries again a few times before it fails.
      let started = null;
      for (let attempt = 0; ; attempt++) {
        try {
          started = await this.recorder.start({ command: s.command, args: s.args, env: s.env, filePath: this.piecePath(s.pieces.length) });
          break;
        } catch (error) {
          if (attempt >= this.resumeAttempts - 1) throw error;
          await this.sleep(this.resumeDelayMs * (attempt + 1));
        }
      }
      s.childId = started.recordingId;
      s.paused = false;
      s.resumedAt = this.now();
      return this.state();
    } finally {
      this.busy = false;
      this.transitioning = false;
    }
  }

  /** Stops (from recording or paused) and returns the one finished file under the recording's own identity. */
  async stop({ recordingId }) {
    this.check(recordingId);
    const s = this.session;
    this.busy = true;
    s.stopping = true;   // nothing more is recorded; joining the pieces can take minutes
    try {
      let last = null;
      if (!s.paused) {
        last = await this.recorder.stop({ recordingId: s.childId });
        s.activeMs += Math.max(0, this.now() - s.resumedAt);
        if (s.pieces.length) s.pieces.push(last.filepath);
      }
      let bytes = last?.bytes ?? null;
      if (s.pieces.length === 1) {
        // paused once and stopped while paused: the one piece is the recording (the recorder's timestamps are not
        // remuxable as they are, found live, so it is never copied into a new file)
        await this.renameImpl(s.pieces[0], s.finalPath);
        bytes = this.verify ? (await this.verify(s.finalPath)).bytes : (await this.statImpl(s.finalPath)).size;
      } else if (s.pieces.length) {
        try {
          await this.join(s.pieces, s.finalPath);
        } catch (error) {
          // the pieces stay on disk, named .partN, and the recording ends: nothing the person recorded is lost
          this.session = null;
          throw Object.assign(error, { pieces: [...s.pieces], recordingId: s.id });
        }
        bytes = this.verify ? (await this.verify(s.finalPath)).bytes : (await this.statImpl(s.finalPath)).size;
        await Promise.all(s.pieces.map(piece => this.rmImpl(piece, { force: true }).catch(() => {})));
      }
      const result = { recordingId: s.id, filepath: s.finalPath, bytes, startedAt: s.startedAt, endedAt: this.now(), durationMs: s.activeMs, pieces: Math.max(1, s.pieces.length), wasPaused: s.pieces.length > 0 };
      // the recorder's own "last" names the last piece; status reports the whole recording instead
      this.last = { ...result, state: "finished", lastPieceId: last?.recordingId || null };
      this.session = null;
      return result;
    } finally {
      this.busy = false;
      s.stopping = false;
    }
  }

  /** Status under the recording's own identity, with elapsed time that leaves out pauses. */
  state() {
    const s = this.session;
    if (!s) return null;
    return { recordingId: s.id, state: s.paused ? "paused" : "recording", paused: s.paused, ...(s.stopping ? { stopping: true } : {}), filepath: s.finalPath, startedAt: s.startedAt,
      elapsedMs: s.activeMs + (s.paused ? 0 : Math.max(0, this.now() - s.resumedAt)) };
  }

  /** The recorder's status, under the recording's identity when its last piece belongs to a joined recording. */
  translate(status) {
    if (this.last && status?.recordingId && status.recordingId === this.last.lastPieceId && status.state === "finished") {
      const { lastPieceId, ...rest } = this.last;
      return rest;
    }
    return status;
  }

  /** The recorder failed on its own (not a pause): forget the session so a new recording can start. */
  forget(childId) {
    if (this.session && this.session.childId === childId && !this.transitioning) this.session = null;
  }
}

function codeError(code, message, recordingId = null) {
  return Object.assign(new Error(message), { code, recordingId });
}

/** One ffmpeg concat-demuxer list line; single quotes in a path are escaped as the demuxer expects. */
export function concatListLine(file) {
  return `file '${String(file).replace(/'/g, "'\\''")}'`;
}

/** Joins MP4 pieces of one recording (same encoder and size) into `out` without re-encoding. */
export async function joinMp4Pieces(pieces, out, { execFileImpl = execFile, timeoutMs = 600000 } = {}) {
  const list = `${out}.pieces.txt`;
  await writeFile(list, pieces.map(concatListLine).join("\n") + "\n", { mode: 0o600 });
  const run = (codec) => new Promise((resolve, reject) => execFileImpl("ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, ...codec, "-movflags", "+faststart", out],
    { env: childEnvironment(), timeout: timeoutMs }, (error, _stdout, stderr) => error ? reject(Object.assign(new Error(String(stderr || error.message).trim().slice(-400)), { code: "RECORDING_JOIN_FAILED" })) : resolve()));
  try {
    try {
      await run(["-c", "copy"]);
    } catch {
      // The recorder writes absolute stream timestamps (a 3 s piece reads as days long), which a stream copy cannot
      // put into a new MP4. Re-encoding gives every piece fresh timestamps.
      await run(["-fflags", "+genpts", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k"]);
    }
  } finally {
    await rm(list, { force: true }).catch(() => {});
  }
}
