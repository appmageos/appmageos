// AgentTerminal -- the Assistant's shell as real terminal sessions.
//
// Replaces the pipe-based PersistentShellSession for the agent: commands run in PTY sessions
// from the Terminal app's own stack, so interactive and TTY-checking programs behave, a long
// command can keep running as a background job the agent types into / reads / kills, and the
// person can open the same session in the Terminal app to watch or take over.
//
// - Completion: bash shell integration. Each session's PROMPT_COMMAND prints an invisible
//   OSC 633 "D;<exit>" (command finished) and "P;Cwd=<dir>" marker before every prompt, the
//   same convention VS Code's terminal uses, so no visible sentinel text is needed.
// - One command at a time per session. A thread's first session is reused; if it is busy
//   with a background job, the next command gets another session (up to MAX_SESSIONS).
// - The agent never answers a password/passphrase prompt: the job is flagged and the person
//   is asked to type it in the Terminal app. Agent input pauses while the person is typing.
// - Output for the model has ANSI/OSC sequences removed and is bounded; the full transcript
//   stays in the terminal session itself.
// - Root jobs (run_privileged) run in the thread's "root" session: the
//   foreground command is appmage-agent-root-wait, and Root1 runs the job as a transient unit
//   with that terminal as its stdin/stdout/stderr. Ctrl-C reaches the waiter, which prints an
//   OSC 633 "R;<signal>;<id>" marker; that is forwarded to the root job through Root1.
// - Secrets never pass through the command line or the model: with secretEnv
//   the command runs in a subshell that turns the terminal's echo off, prints an OSC 633
//   "S;<id>" marker, and reads one line per variable; only after that marker are the values
//   typed. typeSecret types one value into a running job's prompt.

import { visibleText } from "../permissions/VisibleText.js";
import crypto from "node:crypto";
import { currentActor } from "../../helpers/agent-actor.js";

const MAX_SESSIONS_PER_THREAD = 4;
const JOB_OUTPUT_LIMIT = 64 * 1024;
const DEFAULT_YIELD_MS = 15000;
const MAX_YIELD_MS = 120000;
const USER_TYPING_PAUSE_MS = 5000;
/** A shell nothing the Assistant ran before can have changed: no startup files, no readline macros,
 * only system folders on PATH (os-cfg is in /usr/bin; images before 2026-12-17 have it in
 * /usr/local/bin), and none of the variables that load code into bash, bun or a library. */
export const CLEAN_VARIANT = "clean";
export const CLEAN_SHELL = Object.freeze(["/usr/bin/env", ...["BASH_ENV", "ENV", "BUN_OPTIONS", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"].flatMap((name) => ["-u", name]),
  "PATH=/usr/bin:/usr/local/bin:/bin", "INPUTRC=/dev/null", "SHELL=/bin/bash", "/bin/bash", "--noprofile", "--norc", "-p"]);
/** What every shell of a conversation tells the programs in it: the Assistant started them, and for which conversation. */
export const shellMark = (threadId) => ({ APPMAGE_ACTOR: currentActor() || "assistant", APPMAGE_THREAD: String(threadId || "") });
/** For the conversation's other shells: the person's inputrc can turn typed letters into other text (macros). */
export const SHELL_ENVIRONMENT = Object.freeze({ INPUTRC: "/dev/null" });
// What is typed at the prompt goes through readline and history expansion: only plain visible text without
// "!" (or "^" at its start, which edits the last command) arrives as it was checked. Anything else (a control character, a tab, another script) is sent encoded.
const TYPED_AS_IS = /^(?!\^)[\x20\x22-\x7e]*$/u;
const encoded = (text) => `eval "$(printf %s ${Buffer.from(text).toString("base64")} | base64 -d)"`;
const ROOT_WAITER = "/usr/lib/appmage/appmage-agent-root-wait";
const SECRET_PROMPT = /(password|passphrase|passcode|pin|token|secret|(?:api|access|secret) key)[^\n]{0,60}:\s*$|\[sudo\][^\n]*$/iu;
// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
// eslint-disable-next-line no-control-regex
const CSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
// eslint-disable-next-line no-control-regex
const MARKER = /\u001b\]633;([A-Z]);?([^\u0007\u001b]*)(?:\u0007|\u001b\\)/gu;

const KEYS = Object.freeze({
  enter: "\r", tab: "\t", escape: "\u001b", backspace: "\u007f",
  "ctrl-c": "\u0003", "ctrl-d": "\u0004", "ctrl-z": "\u001a", "ctrl-l": "\u000c",
  up: "\u001b[A", down: "\u001b[B", right: "\u001b[C", left: "\u001b[D",
});
const ENDS_PROGRAM = new Set(["ctrl-c", "ctrl-d", "ctrl-z"]);

// Installed once per session, before the first command. Ours runs first so $? is the
// command's own status; an existing PROMPT_COMMAND still runs after it.
// PS0 prints OSC 633 "C" right before a command starts executing, so the job's output begins
// exactly there -- the prompt and the echoed command line (which readline redraws when it
// wraps) are never part of it.
// Pagers never wait for a key in the Assistant's terminal (man, git log, systemctl status);
// a program that forces one can still be answered with shell_write_stdin (q).
// What was typed for a program that ended without reading it never reaches the prompt: after each "D" marker
// the shell throws away its input up to the ACK that answers the marker (_onOutput). Everything typed for the
// program was sent before the ACK; after it the job is done, and write() types nothing more. The time limit
// is only for a server that has gone away.
const ACK = "\x06";
const SHELL_INTEGRATION = " export PAGER=cat GIT_PAGER=cat MANPAGER=cat SYSTEMD_PAGER=cat LESS=FRX; PS0=$'\\033]633;C\\007'; __appmage_pc() { local s=$?; printf '\\033]633;D;%s\\007\\033]633;P;Cwd=%s\\007' \"$s\" \"$PWD\"; IFS= read -rs -t 10 -d $'\\006' _; return $s; }; PROMPT_COMMAND=\"__appmage_pc${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; clear\n";

/** What a terminal would show: colour and OSC codes removed, and a line rewritten with \r
 * (a progress bar) kept only as its last state. */
export function cleanTerminalOutput(text) {
  return String(text || "").replace(OSC, "").replace(CSI, "").replace(/\r+\n/gu, "\n")
    .split("\n").map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((part) => part.length);
      return parts.length ? parts[parts.length - 1] : "";
    }).join("\n").replace(/[^\S\n]+\n/gu, "\n");
}

/** Appends a raw chunk the way a terminal shows it: a carriage return goes back to the
 * start of the current line, so a progress bar redrawn over many chunks stays one line. A
 * trailing \r is held until the next chunk shows whether it was half of \r\n. */
export function applyTerminalText(previous, raw, pendingCR = false) {
  let text = String(previous || "");
  let chunk = String(raw || "").replace(OSC, "").replace(CSI, "");
  if (pendingCR) chunk = `\r${chunk}`;
  let carry = false;
  if (chunk.endsWith("\r")) { carry = true; chunk = chunk.slice(0, -1); }
  for (const piece of chunk.replace(/\r+\n/gu, "\n").split(/(\r)/u)) {
    if (piece === "\r") text = text.slice(0, text.lastIndexOf("\n") + 1);
    else text += piece;
  }
  return { text: text.replace(/[^\S\n]+\n/gu, "\n"), pendingCR: carry };
}

function keepTail(text, limit) {
  return text.length > limit ? text.slice(text.length - limit) : text;
}

export class AgentTerminal {
  /**
   * @param {{ pty: { create(threadId, title, cwd): Promise<string>, write(sessionId, data): void,
   *                  onOutput(sessionId, fn): () => void, onExit(sessionId, fn): () => void,
   *                  kill(sessionId): void, lastUserInputAt(sessionId): number },
   *           log?: object, onJobFinished?: (job) => void }} options
   */
  constructor({ pty, log = null, onJobFinished = null }) {
    this.pty = pty;
    this.log = log;
    this.onJobFinished = onJobFinished;
    this._sessions = new Map(); // sessionId -> { id, threadId, ready, readyPromise, cwd, job, unsub }
    this._jobs = new Map(); // jobId -> job
    this._counter = 0;
  }

  _threadSessions(threadId, variant = null) {
    return [...this._sessions.values()].filter((s) => s.threadId === threadId && !s.dead && (variant === null || s.variant === variant));
  }

  /**
   * `variant` separates sessions that must not be shared: "sandbox:<plan key>",
   * "unsandboxed", or "plain". When a thread's sandbox plan changes (its profile changed),
   * its sessions from the old plan are closed -- a running sandbox is never widened or
   * narrowed in place. A "clean" session runs one command only: the next one gets a new shell.
   */
  async _sessionFor(threadId, cwd, variant = "plain", sandbox = null) {
    if (variant.startsWith("sandbox:")) {
      for (const stale of this._threadSessions(threadId).filter((s) => s.variant.startsWith("sandbox:") && s.variant !== variant)) {
        this.log?.info?.("AgentTerminal: closing a session from the thread's previous sandbox", { threadId, sessionId: stale.id });
        this.pty.kill(stale.id);
        this._onExit(stale);
      }
    }
    const idle = this._threadSessions(threadId, variant).filter((s) => !s.job);
    if (variant === CLEAN_VARIANT) {
      cwd ||= this._threadSessions(threadId).find((s) => s.variant === "unsandboxed")?.cwd || idle[0]?.cwd || null;
      for (const used of idle) { this.pty.kill(used.id); this._onExit(used); }
    } else if (idle.length) return idle[0];
    if (this._threadSessions(threadId).length >= MAX_SESSIONS_PER_THREAD) {
      throw Object.assign(new Error(`This conversation already has ${MAX_SESSIONS_PER_THREAD} terminal jobs running; read or kill one first (shell_list_jobs).`), { code: "TOO_MANY_JOBS" });
    }
    const n = this._threadSessions(threadId).length + 1;
    const id = await this.pty.create(threadId, n === 1 ? "Assistant" : `Assistant · ${n}`, cwd, { variant, sandbox });
    const session = { id, threadId, cwd, variant, job: null, ready: false, dead: false, pending: "" };
    session.readyPromise = new Promise((resolve) => { session.markReady = resolve; });
    const offOutput = this.pty.onOutput(id, (data) => this._onOutput(session, data));
    const offExit = this.pty.onExit(id, () => this._onExit(session));
    session.unsub = () => { offOutput(); offExit(); };
    this._sessions.set(id, session);
    this.pty.write(id, SHELL_INTEGRATION);
    const exited = new Promise((resolve) => { session.markExited = resolve; });
    await Promise.race([session.readyPromise, exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (session.dead) {
      // The shell ended before its first prompt: for a sandbox, it could not start. Nothing
      // runs anywhere else (fail closed).
      throw Object.assign(new Error(variant.startsWith("sandbox:")
        ? "The Assistant's sandbox exited before it started, so the command was not run."
        : "The terminal session ended before it started."), { code: variant.startsWith("sandbox:") ? "SANDBOX_START_FAILED" : "SESSION_START_FAILED" });
    }
    session.ready = true;
    return session;
  }

  _onOutput(session, data) {
    const text = session.pending + String(data);
    session.pending = "";
    // Keep an incomplete escape sequence for the next chunk.
    const cut = text.lastIndexOf("\u001b");
    let body = text;
    if (cut >= 0 && !/(\u0007|\u001b\\)/u.test(text.slice(cut + 1)) && text.slice(cut, cut + 2) === "\u001b]") {
      session.pending = text.slice(cut);
      body = text.slice(0, cut);
    }
    let lastIndex = 0;
    MARKER.lastIndex = 0;
    let match;
    while ((match = MARKER.exec(body))) {
      this._appendJobOutput(session, body.slice(lastIndex, match.index));
      lastIndex = MARKER.lastIndex;
      const [, kind, value] = match;
      if (kind === "P" && value.startsWith("Cwd=")) session.cwd = value.slice(4);
      if (kind === "C" && session.job) session.job.started = true;
      if (kind === "R") this._forwardRootSignal(session, value);
      if (kind === "S" && session.secretFeed?.id === value) {
        const { values } = session.secretFeed;
        session.secretFeed = null;
        this.pty.write(session.id, values.map((v) => `${v}\n`).join(""));
      }
      if (kind === "D") {
        this.pty.write(session.id, ACK);
        if (!session.ready) session.markReady?.();
        else if (session.job) this._finish(session.job, Number.parseInt(value, 10));
      }
    }
    this._appendJobOutput(session, body.slice(lastIndex));
  }

  _appendJobOutput(session, raw) {
    const job = session.job;
    if (!job || !raw || !job.started) return;
    const applied = applyTerminalText(job.output, raw, job.pendingCR);
    job.pendingCR = applied.pendingCR;
    job.output = keepTail(applied.text, JOB_OUTPUT_LIMIT);
    const lastLine = job.output.split("\n").pop();
    job.waitingForSecret = SECRET_PROMPT.test(lastLine);
    job.updatedAt = Date.now();
    job.waiters.forEach((wake) => wake());
  }

  _finish(job, exitCode) {
    if (job.done) return;
    job.done = true;
    job.exitCode = Number.isFinite(exitCode) ? exitCode : null;
    job.waitingForSecret = false;
    job.finishedAt = Date.now();
    const session = this._sessions.get(job.sessionId);
    if (session?.job === job) session.job = null;
    // Decided before waking the waiters: waking them is what drops `attended` to zero.
    const unattended = job.attended === 0;
    job.waiters.forEach((wake) => wake());
    // Wake the thread only for a job that finished with nobody watching it (the agent is
    // not inside a read/write/run wait on it at this moment).
    if (job.backgrounded && !job.collected && unattended) {
      try { this.onJobFinished?.(job); } catch (error) { this.log?.warn?.("AgentTerminal: job-finished hook failed", { error: error?.message }); }
    }
  }

  _onExit(session) {
    session.dead = true;
    session.markExited?.();
    session.unsub?.();
    this._sessions.delete(session.id);
    if (session.job) this._finish(session.job, null);
  }

  _wait(job, ms) {
    job.attended += 1;
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { job.attended -= 1; resolve(); };
      const wake = () => {
        if (job.done || job.waitingForSecret) { clearTimeout(timer); job.waiters.delete(wake); done(); }
      };
      timer = setTimeout(() => { job.waiters.delete(wake); done(); }, ms);
      job.waiters.add(wake);
      wake();
    });
  }

  _report(job, { tailBytes = 16000 } = {}) {
    const base = { job_id: job.id, command: job.command, running: !job.done, cwd: this._sessions.get(job.sessionId)?.cwd || job.cwd };
    const output = keepTail(job.output.replace(/^\n+|\n+$/gu, ""), tailBytes);
    if (job.done) {
      job.collected = true;
      return { ...base, exitCode: job.exitCode, output };
    }
    return {
      ...base,
      output,
      ...(job.waitingForSecret ? { waitingForSecret: true, hint: "The command is asking for a password or secret. Never type one yourself: if it is in the user's keyring, answer with secret_type (by name; secret_list lists them); otherwise ask the user to enter it in the Terminal app (session \"Assistant\"), then read the output again." } : { hint: "Still running in the background. Use shell_read_output to check on it, shell_write_stdin to answer prompts or send keys, shell_kill_job to stop it. You will be woken when it finishes." }),
    };
  }

  _forwardRootSignal(session, value) {
    const [name, rootId] = String(value).split(";");
    const job = session.job;
    if (!job?.root || job.root.id !== rootId || !["INT", "TERM", "KILL"].includes(name)) return;
    Promise.resolve(job.root.sendSignal(rootId, name)).catch((error) => this.log?.warn?.("AgentTerminal: could not signal the root job", { error: error?.message }));
  }

  /**
   * Runs one root job in the thread's "root" terminal session.
   * `start({ id, tty })` asks Root1 to start it on that terminal; `sendSignal(id, name)`
   * forwards Ctrl-C/TERM/KILL; `abandon(id)` releases the waiter when starting failed.
   * Returns like run(): finished, or still running as a background job.
   */
  async runRoot(threadId, { command, timeoutSeconds, start, sendSignal, abandon }, { cwd = null, yieldMs = DEFAULT_YIELD_MS, signal = null } = {}) {
    const session = await this._sessionFor(threadId, cwd, "root");
    const tty = await this.pty.ttyPath?.(session.id);
    if (!tty) throw Object.assign(new Error("The Assistant's terminal could not be found for this root job."), { code: "TTY_UNAVAILABLE" });
    const rootId = crypto.randomBytes(12).toString("hex");
    const id = `job-${++this._counter}-${crypto.randomBytes(3).toString("hex")}`;
    const job = { id, threadId, sessionId: session.id, command, cwd: cwd || session.cwd, output: "", started: false, done: false, exitCode: null, waitingForSecret: false, startedAt: Date.now(), waiters: new Set(), backgrounded: false, collected: false, attended: 0, root: { id: rootId, sendSignal } };
    this._jobs.set(id, job);
    session.job = job;
    this.pty.write(session.id, `${ROOT_WAITER} ${rootId} ${Math.round(Number(timeoutSeconds) || 0)} ${Buffer.from(visibleText(command).slice(0, 2000)).toString("base64")}\r`);
    for (let waited = 0; !job.started && !job.done && waited < 5000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      if (!job.started) throw new Error("The root job's waiter did not start in the terminal.");
      await start({ id: rootId, tty });
    } catch (error) {
      await Promise.resolve(abandon?.(rootId)).catch(() => {});
      await this._wait(job, 3000);
      if (!job.done) await this.kill(id);
      job.collected = true;
      throw error;
    }
    const onAbort = () => this.kill(id).catch(() => {});
    signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      await this._wait(job, Math.max(100, Math.min(Number(yieldMs) || DEFAULT_YIELD_MS, MAX_YIELD_MS)));
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
    if (!job.done) job.backgrounded = true;
    return this._report(job);
  }

  /** Runs `command`; returns when it finishes or after `yieldMs` (then it keeps running as a job). */
  async run(threadId, command, { cwd = null, yieldMs = DEFAULT_YIELD_MS, signal = null, variant = "plain", sandbox = null, secretEnv = null } = {}) {
    const session = await this._sessionFor(threadId, cwd, variant, sandbox);
    const secrets = Object.entries(secretEnv || {});
    const id = `job-${++this._counter}-${crypto.randomBytes(3).toString("hex")}`;
    const job = { id, threadId, sessionId: session.id, command, cwd: cwd || session.cwd, output: "", started: false, done: false, exitCode: null, waitingForSecret: false, startedAt: Date.now(), waiters: new Set(), backgrounded: false, collected: false, attended: 0 };
    this._jobs.set(id, job);
    session.job = job;
    const prefix = cwd ? `cd ${quote(cwd)} && ` : "";
    let body = secrets.length ? encoded(command) : command;
    if (secrets.length) {
      const feedId = crypto.randomBytes(6).toString("hex");
      const names = secrets.map(([name]) => name);
      session.secretFeed = { id: feedId, values: secrets.map(([, value]) => String(value)) };
      body = `( trap 'stty echo 2>/dev/null' EXIT; stty -echo; printf '\\033]633;S;${feedId}\\007'; ${names.map((n) => `IFS= read -r ${n};`).join(" ")} stty echo; export ${names.join(" ")}; ${body} )`;
    }
    // The whole line runs in that folder or not at all: after `cd x && a; b`, b would run where the shell was.
    const plain = `${prefix}${prefix && !secrets.length && /[;\n&|#]/u.test(body) ? encoded(body) : body}`;
    const line = TYPED_AS_IS.test(plain) ? plain : encoded(plain);
    this.pty.write(session.id, `${line}\r`);
    const onAbort = () => this.kill(id).catch(() => {});
    signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      await this._wait(job, Math.max(100, Math.min(Number(yieldMs) || DEFAULT_YIELD_MS, MAX_YIELD_MS)));
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
    if (!job.done) job.backgrounded = true;
    return this._report(job);
  }

  _ownJob(threadId, jobId) {
    const job = this._jobs.get(jobId);
    if (!job || job.threadId !== threadId) throw Object.assign(new Error(`No job ${jobId} in this conversation (shell_list_jobs lists them).`), { code: "JOB_NOT_FOUND" });
    return job;
  }

  async read(threadId, jobId, { waitMs = 0, signal = null } = {}) {
    const job = this._ownJob(threadId, jobId);
    if (waitMs > 0 && !job.done) {
      const stop = this._stopOnAbort(job, signal);
      try { await this._wait(job, Math.min(waitMs, MAX_YIELD_MS)); } finally { stop.release(); }
      if (stop.fired) return { ...(await stop.killed), interrupted: true };
    }
    return this._report(job);
  }

  /** "Interrupt now" while the agent waits on a job stops the job itself (Ctrl-C, then kill),
   * not just the wait -- otherwise the command keeps running behind an "interrupted" result. */
  _stopOnAbort(job, signal) {
    const stop = { fired: false, killed: null, release: () => {} };
    if (!signal) return stop;
    const onAbort = () => { stop.fired = true; stop.killed = this.kill(job.id); };
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      stop.release = () => signal.removeEventListener("abort", onAbort);
    }
    return stop;
  }

  /** Types into a running job: `text` as-is and/or named `keys` (enter, ctrl-c, up, ...). */
  async write(threadId, jobId, { text = "", keys = [], waitMs = 2000, signal = null } = {}) {
    const job = this._ownJob(threadId, jobId);
    if (job.done) return { ...this._report(job), note: "The job has already finished." };
    const onlyInterrupt = !text && keys.every((k) => k === "ctrl-c" || k === "ctrl-d");
    if (job.waitingForSecret && !onlyInterrupt) {
      return { ...this._report(job), refused: true, reason: "The command is waiting for a password or secret; the Assistant never types those. Ask the user to enter it in the Terminal app." };
    }
    if (Date.now() - (this.pty.lastUserInputAt(job.sessionId) || 0) < USER_TYPING_PAUSE_MS) {
      return { ...this._report(job), refused: true, reason: "The user is typing in this terminal right now; wait and try again." };
    }
    // Text is text: a key is asked for by name, and after one that ends or stops the program the rest would
    // be typed at the shell's own prompt.
    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(String(text))) return { refused: true, reason: "The text has control characters; name keys in `keys` instead." };
    if (keys.slice(0, -1).some((k) => ENDS_PROGRAM.has(k))) return { refused: true, reason: "ctrl-c, ctrl-d and ctrl-z can only be the last key." };
    const unknown = keys.filter((k) => !KEYS[k]);
    if (unknown.length) return { refused: true, reason: `Unknown keys: ${unknown.join(", ")}. Known: ${Object.keys(KEYS).join(", ")}.` };
    const data = String(text) + keys.map((k) => KEYS[k]).join("");
    const before = job.updatedAt;
    job.attended += 1; // the agent is watching this job for the whole exchange
    const stop = this._stopOnAbort(job, signal);
    try {
      if (data) this.pty.write(job.sessionId, data);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!job.done) await this._wait(job, Math.min(Math.max(waitMs, 100), MAX_YIELD_MS));
    } finally {
      job.attended -= 1;
      stop.release();
    }
    if (stop.fired) return { ...(await stop.killed), interrupted: true };
    return { ...this._report(job), ...(job.updatedAt === before ? { note: "No new output yet." } : {}) };
  }

  /** Types a secret into a running job's prompt: the one input the Assistant
   * may send to a password prompt, because the value comes from the keyring, not the model. */
  async typeSecret(threadId, jobId, value, { enter = true, waitMs = 2000, signal = null } = {}) {
    const job = this._ownJob(threadId, jobId);
    if (job.done) return { ...this._report(job), note: "The job has already finished." };
    if (/[\x00-\x1f\x7f]/u.test(String(value))) return { refused: true, reason: "This secret has control characters; it cannot be typed into a terminal." };
    if (Date.now() - (this.pty.lastUserInputAt(job.sessionId) || 0) < USER_TYPING_PAUSE_MS) {
      return { ...this._report(job), refused: true, reason: "The user is typing in this terminal right now; wait and try again." };
    }
    if (!job.waitingForSecret) return { ...this._report(job), refused: true, reason: "This command is not asking for a password, so none is typed: it would be shown or taken as a command. Read the output again; for a command that reads a secret from its environment use secret_env." };
    job.attended += 1;
    const stop = this._stopOnAbort(job, signal);
    try {
      this.pty.write(job.sessionId, `${value}${enter ? "\r" : ""}`);
      job.waitingForSecret = false;
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!job.done) await this._wait(job, Math.min(Math.max(waitMs, 100), MAX_YIELD_MS));
    } finally {
      job.attended -= 1;
      stop.release();
    }
    if (stop.fired) return { ...(await stop.killed), interrupted: true };
    return { ...this._report(job), typed: true };
  }

  /** Ctrl-C first; if it is still running after a moment, the session is closed. */
  async kill(threadIdOrJobId, maybeJobId) {
    const job = maybeJobId ? this._ownJob(threadIdOrJobId, maybeJobId) : this._jobs.get(threadIdOrJobId);
    if (!job || job.done) return job ? this._report(job) : { killed: false };
    job.collected = true; // the agent asked for this: no "job finished" wake-up
    this.pty.write(job.sessionId, KEYS["ctrl-c"]);
    await this._wait(job, job.root ? 3000 : 1500);
    // A root job is not in this session: closing the terminal would leave it running.
    for (const name of job.root ? ["TERM", "KILL"] : []) {
      if (job.done) break;
      await Promise.resolve(job.root.sendSignal(job.root.id, name)).catch(() => {});
      await this._wait(job, 3000);
    }
    if (!job.done) {
      this.pty.kill(job.sessionId);
      const session = this._sessions.get(job.sessionId);
      if (session) this._onExit(session);
      this._finish(job, null);
    }
    job.collected = true;
    return { ...this._report(job), killed: true };
  }

  list(threadId) {
    return [...this._jobs.values()].filter((j) => j.threadId === threadId)
      .map((j) => ({ job_id: j.id, command: j.command, running: !j.done, exitCode: j.exitCode, waitingForSecret: j.waitingForSecret || undefined, startedAt: new Date(j.startedAt).toISOString() }));
  }

  /** Ends every session of a thread (thread deleted / Stop all). */
  closeThread(threadId) {
    for (const session of this._threadSessions(threadId)) {
      this.pty.kill(session.id);
      this._onExit(session);
    }
  }
}

function quote(value) {
  return `'${String(value).replace(/'/gu, "'\\''")}'`;
}
