import { spawn } from "node:child_process";
import { childEnvironment, childInput } from "../../../../user-session-server/src/runtime-kit/index.js";

/** Below this a source is not heard: a quiet room is louder, a muted or unplugged microphone is not. */
const HEARD_DB = -70;
/** appmage-streamd reports ten times a second; a desktop that plays nothing sends no sound and so no report. */
const FRESH_MS = 600;
/** What a reader that asks a few times a second gets: the loudest since it last asked, about. */
const PEAK_MS = 300;

/** How loud each sound source is, from appmage-streamd's `level` lines. Numbers only, kept nowhere. */
export class SoundLevels {
  constructor(sources = [], { now = () => Date.now() } = {}) {
    this.now = now;
    this.tracks = sources.map(source => ({ source, heardAt: now(), recent: [] }));
  }

  /** Counting silence starts when sound can arrive, not while the recorder is still starting. */
  restart() {
    for (const track of this.tracks) { track.heardAt = this.now(); track.recent = []; }
  }

  /** This source, or without a number each of them, can't be measured (any more). */
  fail(index) {
    for (const track of index === undefined ? this.tracks : [this.tracks[index]]) if (track) track.failed = true;
  }

  note({ track: index, peak } = {}) {
    const track = this.tracks[index];
    if (!track) return;
    const at = this.now(), db = Number.isFinite(peak) ? Math.min(0, peak) : null;
    if (db !== null && db > HEARD_DB) track.heardAt = at;
    track.recent = [...track.recent.filter(entry => at - entry.at < FRESH_MS), { at, db }];
  }

  /** Per source its peak in dB (null: nothing is heard now) and for how many seconds it has been silent. */
  read() {
    const at = this.now();
    return this.tracks.map(({ source, heardAt, recent, failed }) => {
      const fresh = recent.filter(entry => at - entry.at < FRESH_MS);
      const latest = fresh.filter(entry => at - entry.at < PEAK_MS);
      const heard = (latest.length ? latest : fresh.slice(-1)).map(entry => entry.db).filter(db => db !== null && db > HEARD_DB);
      return { source, peakDb: heard.length ? Math.max(...heard) : null, silentSeconds: Math.floor((at - heardAt) / 1000), ...(failed ? { failed: true } : {}) };
    });
  }
}

/** Calls `onStatus` with each JSON status line of a child's stdout. */
export function readStatusLines(stream, onStatus) {
  let pending = "";
  stream?.on("data", chunk => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      let status = null;
      try { status = JSON.parse(line); } catch { continue; }
      if (status) onStatus(status);
    }
    if (pending.length > 65536) pending = "";
  });
}

/**
 * How loud the microphone and the desktop are before anything is recorded: appmage-streamd in its measuring mode,
 * which writes no file. It opens the microphone, so it lives only as long as somebody keeps asking: every read
 * renews it, and LEASE_MS after the last one it ends. The options page can close or crash without a word.
 */
export class SoundMeter {
  static LEASE_MS = 2000;

  constructor({ spawnImpl = spawn, command, killWaitMs = 1500, log = null } = {}) {
    Object.assign(this, { spawnImpl, command, killWaitMs, log });
    this.running = null;
  }

  /** The levels of these sources now ("mic", "desktop"); none ends the measuring. */
  read(sources = [], { env = childEnvironment() } = {}) {
    const wanted = [...new Set(sources)];
    if (!wanted.length) { this.stop(); return []; }
    if (this.running?.key !== wanted.join()) {
      this.stop();
      this.start(wanted, env);
    }
    clearTimeout(this.lease);
    this.lease = setTimeout(() => this.stop(), SoundMeter.LEASE_MS);
    this.lease.unref?.();
    return this.running.levels.read();
  }

  start(sources, env) {
    // stdin is the lifeline: when this server ends, it closes, and the measuring ends with it.
    const child = this.spawnImpl(this.command, sources.flatMap(source => ["--measure-audio", source]), { env, stdio: ["pipe", "pipe", "ignore"], detached: false });
    const levels = new SoundLevels(sources);
    // A source that can't be opened is said to be so; it is not started again with each read.
    child.on("error", error => { levels.fail(); this.log?.warn("The sound meter did not start", { code: error?.code }); });
    child.on("close", code => {
      if (this.running?.child !== child) return;
      if (code === 0) this.running = null;   // its longest time is over: the next question starts it again
      else levels.fail();
    });
    childInput(child);
    readStatusLines(child.stdout, status => { if (status.event === "level") levels.note(status); else if (status.event === "trackError") levels.fail(status.track); });
    this.running = { key: sources.join(), child, levels };
  }

  stop() {
    clearTimeout(this.lease);
    const child = this.running?.child;
    this.running = null;
    if (!child) return;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* it has ended */ } }, this.killWaitMs);
    timer.unref?.();
    child.on("close", () => clearTimeout(timer));
    try { childInput(child)?.end?.(); child.kill("SIGTERM"); } catch { /* it has ended */ }
  }
}
