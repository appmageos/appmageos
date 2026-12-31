// A persistent shell process per conversation thread, so `run_shell_command` behaves
// like a real terminal session across calls in the same thread -- `cd`, exported env
// vars, and shell state (aliases, etc.) all carry over -- instead of the previous
// one-shot `execFile` per call (a fresh subprocess every time, `cd` never sticking).
//
// Deliberately NOT built on PtySessionService/appmage-pty-helper: that stack is a live,
// socket-streamed interactive terminal for the Terminal app's UI (raw PTY, ANSI escapes,
// resize events) -- adapting it for a simple synchronous
// "run this command, give me back stdout/stderr/exit code" tool call is a much bigger,
// riskier integration than this actually needs. A single long-lived `bash` child process
// fed over stdin, with a unique sentinel line echoed after each command to detect
// completion, gets the real goal (persistent cwd/env across calls) without that.
import { spawn } from "child_process";
import crypto from "crypto";
import { personEnvironment, childInput } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { withNormalScore } from "../../helpers/person-program.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 200_000; // guard against a runaway command flooding memory

export class PersistentShellSession {
  /** `command` replaces bash (the Assistant's sandbox launcher); `onDestroy` runs once. */
  constructor({ cwd, env, command = null, onDestroy = null }) {
    this.onDestroy = onDestroy;
    const [file, ...argv] = withNormalScore(command || ["/bin/bash", "--noprofile", "--norc"]);
    this.child = spawn(file, argv, {
      cwd,
      env: personEnvironment({ ...env, PS1: "" }),
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group -- a timed-out or killed command (e.g. `sleep 100`)
      // spawned BY this shell is bash's child, not this session's direct child, so
      // SIGTERM to the shell alone doesn't reach it (plain bash doesn't forward
      // signals to a running foreground child) and it's left running as an orphan.
      // Killing the whole group (see the negative-pid kill in destroy()/the timeout
      // path below) takes the runaway command down with the shell.
      detached: true,
    });
    this._buffers = { stdout: "", stderr: "" };
    this._destroyed = false;
    this._pendingFinish = null; // set only while a run() call is in flight
    // A command that ends the shell itself (`exit N`, a fatal `kill -9 $$`, etc.)
    // never gets to echo the completion marker `run()` normally waits for --
    // live-confirmed via a test that ran `exit 7` and got back exitCode -1 instead
    // of 7 (the write-to-a-dying-process catch path, not the real code). The
    // child's own "exit" event carries the real exit code, so use it directly
    // whenever a run() is still waiting when this fires, instead of only ever
    // resolving from the marker/timeout paths.
    this.child.on("exit", (code) => {
      this._destroyed = true;
      this._release();
      this._pendingFinish?.(code ?? -1, false);
    });
    // Without its program or its folder the shell never runs, and so never exits.
    this.child.on("error", (error) => {
      if (this.child.pid) return; // it runs; this was about a signal
      this._destroyed = true;
      this._release();
      this._buffers.stderr = `The shell could not be started (${error?.code || "unknown"}).`;
      this._pendingFinish?.(127, false);
    });
    this.child.stdout.on("data", (chunk) => this._append("stdout", chunk));
    this.child.stderr.on("data", (chunk) => this._append("stderr", chunk));
  }

  _append(stream, chunk) {
    const buf = this._buffers[stream] + chunk.toString("utf8");
    this._buffers[stream] = buf.length > MAX_OUTPUT_BYTES ? buf.slice(buf.length - MAX_OUTPUT_BYTES) : buf;
  }

  get alive() {
    return !this._destroyed && this.child.exitCode === null;
  }

  /** Runs one command to completion in this persistent shell, returning
   * { stdout, stderr, exitCode, timedOut }. Commands run one at a time per session
   * (no overlap) -- AgentToolLoop only ever calls tools sequentially per thread anyway. */
  run(command, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.alive) return Promise.resolve({ stdout: "", stderr: "Shell session has exited.", exitCode: -1, timedOut: false });

    return new Promise((resolve) => {
      const marker = `__AGENT_SHELL_DONE_${crypto.randomBytes(8).toString("hex")}__`;
      this._buffers.stdout = "";
      this._buffers.stderr = "";

      let settled = false;
      const finish = (exitCode, timedOut) => {
        if (settled) return;
        settled = true;
        this._pendingFinish = null;
        clearInterval(poll);
        clearTimeout(timer);
        resolve({ stdout: this._buffers.stdout, stderr: this._buffers.stderr, exitCode, timedOut });
      };
      this._pendingFinish = finish;

      const poll = setInterval(() => {
        const idx = this._buffers.stdout.indexOf(marker);
        if (idx === -1) return;
        const exitCodeMatch = this._buffers.stdout.slice(idx).match(new RegExp(`${marker}:(-?\\d+)`));
        const exitCode = exitCodeMatch ? parseInt(exitCodeMatch[1], 10) : 0;
        this._buffers.stdout = this._buffers.stdout.slice(0, idx);
        finish(exitCode, false);
      }, 30);

      const timer = setTimeout(() => {
        // A timed-out command forfeits this whole session, not just itself -- there's
        // no generic way to kill only "whatever bash's current foreground child is"
        // from outside without job-control bookkeeping, and leaving a hung command
        // (or worse, something it spawned, like `sleep`/`tail -f`) running as an
        // orphan is worse than losing this thread's accumulated cd/env state. The
        // next call for this thread (PersistentShellSessionManager.sessionFor) will
        // transparently start a fresh session once `alive` is false.
        this.destroy();
        finish(-1, true);
      }, timeoutMs);

      try {
        childInput(this.child).write(`${command}\necho "${marker}:$?"\n`);
      } catch {
        finish(-1, false);
      }
    });
  }

  _release() {
    const onDestroy = this.onDestroy;
    this.onDestroy = null;
    try { onDestroy?.(); } catch {}
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._release();
    try { childInput(this.child).end(); } catch {}
    // Negative pid = kill the whole process group (see the `detached: true` doc
    // comment above) -- takes down anything the shell spawned too, not just bash
    // itself. Falls back to a plain kill if the group signal fails for any reason
    // (e.g. already reaped).
    try { process.kill(-this.child.pid, "SIGTERM"); } catch { try { this.child.kill("SIGTERM"); } catch {} }
  }
}

/** One persistent session per thread, created lazily -- mirrors AgentToolLoop's own
 * fileScopes/pendingApprovals "in-memory, per-thread, not persisted" precedent. */
export class PersistentShellSessionManager {
  constructor() {
    this._sessions = new Map(); // threadId -> PersistentShellSession
  }

  /** `variant` + `command`: a sandboxed session is replaced when its plan changes. */
  sessionFor(threadId, { cwd, env, variant = "plain", command = null, onDestroy = null } = {}) {
    let session = this._sessions.get(threadId);
    if (session && session.variant !== variant) {
      session.destroy();
      session = null;
    }
    if (!session || !session.alive) {
      session = new PersistentShellSession({ cwd, env, command, onDestroy });
      session.variant = variant;
      this._sessions.set(threadId, session);
    }
    return session;
  }

  peek(threadId) {
    return this._sessions.get(threadId) || null;
  }

  destroy(threadId) {
    this._sessions.get(threadId)?.destroy();
    this._sessions.delete(threadId);
  }

  destroyAll() {
    for (const session of this._sessions.values()) session.destroy();
    this._sessions.clear();
  }
}
