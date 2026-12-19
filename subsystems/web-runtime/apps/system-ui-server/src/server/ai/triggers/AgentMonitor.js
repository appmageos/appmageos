// AgentMonitor -- a trigger that streams a source line by line and wakes the agent on a
// pattern match (design §12).
//
// Sources (config.source):
//   command -- a long-running shell command, run in the target thread's sandbox;
//   file    -- `tail -F` of a file, also in the sandbox, so hidden paths stay hidden;
//   journal -- `journalctl [--user] -u <unit> -f`, read-only, outside the sandbox (the
//              sandbox has no journal), started from an argument vector, never a shell.
// The process is started by the `spawnSource(trigger)` the runner passes in; this class only
// reads its output.
//
// Matching: config.pattern is a JavaScript regular expression (case-insensitive unless
// config.caseSensitive). A match wakes the agent at most once per config.rateLimitMs; matches
// inside that window are counted and delivered together when it ends. config.timeoutMs ends
// the monitor; so does the source exiting. Either way the agent is told once, and the runner
// disables the trigger.
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

export const MONITOR_SOURCES = Object.freeze(["command", "file", "journal"]);
export const MONITOR_LIMITS = Object.freeze({
  rateLimitMs: { min: 5_000, default: 60_000, max: 24 * 3600_000 },
  timeoutMs: { min: 60_000, default: 24 * 3600_000, max: 7 * 24 * 3600_000 },
});
const MAX_LINE = 4096;
const SAMPLE_LINES = 5;
const UNIT_NAME = /^[A-Za-z0-9@:._\\-]{1,200}$/u;

const clamp = (value, { min, max, default: fallback }) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

/** Validates and normalizes a monitor config; throws with a message the agent can act on. */
export function normalizeMonitorConfig(input = {}) {
  const source = String(input.source || "");
  if (!MONITOR_SOURCES.includes(source)) throw new Error(`monitor source must be one of ${MONITOR_SOURCES.join(", ")}.`);
  const config = { source };
  if (source === "command") {
    config.command = String(input.command || "").trim();
    if (!config.command || config.command.length > 2000) throw new Error("command is required for source:'command' (at most 2000 characters).");
  } else if (source === "file") {
    config.path = String(input.path || "").trim();
    if (!config.path.startsWith("/") && !config.path.startsWith("~/")) throw new Error("path must be absolute (or start with ~/) for source:'file'.");
  } else {
    config.unit = String(input.unit || "").trim();
    if (!UNIT_NAME.test(config.unit)) throw new Error("unit must be a systemd unit name for source:'journal'.");
    config.userUnit = input.userUnit !== false;
  }
  config.pattern = String(input.pattern || "");
  if (!config.pattern || config.pattern.length > 500) throw new Error("pattern is required (a regular expression, at most 500 characters).");
  config.caseSensitive = Boolean(input.caseSensitive);
  try { new RegExp(config.pattern, config.caseSensitive ? "u" : "iu"); } catch (error) { throw new Error(`pattern is not a valid regular expression: ${error.message}`); }
  config.rateLimitMs = clamp(input.rateLimitMs, MONITOR_LIMITS.rateLimitMs);
  config.timeoutMs = clamp(input.timeoutMs, MONITOR_LIMITS.timeoutMs);
  return config;
}

/** journalctl's argument vector for a journal monitor. */
export function journalArgv(config) {
  return [...(config.userUnit ? ["--user"] : []), "-u", config.unit, "-f", "-n", "0", "-o", "cat", "--no-pager"];
}

export class AgentMonitor extends BaseClass {
  /**
   * @param {{ trigger: object, spawnSource: (trigger) => Promise<{ stdout: import("stream").Readable, stderr?: import("stream").Readable, exited: Promise<number|null>, stop: () => Promise<void> }>,
   *           onMatch: (text: string, info: object) => Promise<void>|void, onEnd: (text: string, info: object) => Promise<void>|void, now?: () => number }} options
   */
  constructor({ trigger, spawnSource, onMatch, onEnd, now = Date.now }, appServer = null) {
    super(appServer);
    this.trigger = trigger;
    this.config = trigger.config;
    this.spawnSource = spawnSource;
    this.onMatch = onMatch;
    this.onEnd = onEnd;
    this.now = now;
    this.regex = new RegExp(this.config.pattern, this.config.caseSensitive ? "u" : "iu");
    this.source = null;
    this.pending = [];
    this.pendingCount = 0;
    this.lastDelivered = 0;
    this.flushTimer = null;
    this.timeoutTimer = null;
    this.ended = false;
    this.totalMatches = 0;
    this._partial = "";
  }

  async start() {
    this.source = await this.spawnSource(this.trigger);
    this.source.stdout.setEncoding?.("utf8");
    this.source.stdout.on("data", (chunk) => this._onData(chunk));
    this.source.exited.then((code) => this._end(`its source ended${code === null || code === undefined ? "" : ` (exit code ${code})`}`, { exitCode: code ?? null }));
    this.timeoutTimer = setTimeout(() => this._end(`it reached its time limit (${Math.round(this.config.timeoutMs / 60000)} min)`, { timedOut: true }), this.config.timeoutMs);
    this.timeoutTimer.unref?.();
    this.log.info("Agent monitor started", { triggerId: this.trigger.id, source: this.config.source, threadId: this.trigger.targetThreadId });
    return this;
  }

  _onData(chunk) {
    if (this.ended) return;
    const text = this._partial + String(chunk);
    const lines = text.split(/\r?\n/u);
    this._partial = lines.pop().slice(-MAX_LINE);
    for (const raw of lines) {
      const line = raw.slice(0, MAX_LINE);
      if (this.regex.test(line)) this._match(line);
    }
  }

  _match(line) {
    this.totalMatches += 1;
    this.pendingCount += 1;
    if (this.pending.length < SAMPLE_LINES) this.pending.push(line);
    const wait = this.lastDelivered + this.config.rateLimitMs - this.now();
    if (wait <= 0) this._flush();
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this._flush(), wait);
      this.flushTimer.unref?.();
    }
  }

  _flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pendingCount) return;
    const count = this.pendingCount;
    const lines = this.pending;
    this.pending = [];
    this.pendingCount = 0;
    this.lastDelivered = this.now();
    const text = `${count === 1 ? "A line matched" : `${count} lines matched`} /${this.config.pattern}/:\n${lines.join("\n")}${count > lines.length ? `\n… and ${count - lines.length} more` : ""}`;
    Promise.resolve(this.onMatch(text, { count, lines })).catch((error) => this.log.warn("Agent monitor wake-up failed", { triggerId: this.trigger.id, error: error?.message }));
  }

  async _end(why, info) {
    if (this.ended) return;
    this._flush();
    this.ended = true;
    clearTimeout(this.timeoutTimer);
    await this.source?.stop().catch(() => {});
    this.log.info("Agent monitor ended", { triggerId: this.trigger.id, why, matches: this.totalMatches });
    await Promise.resolve(this.onEnd?.(`The monitor stopped because ${why}, after ${this.totalMatches} matching line${this.totalMatches === 1 ? "" : "s"}.`, info)).catch(() => {});
  }

  /** Stops without telling the agent (the trigger was cancelled or the session is ending). */
  async stop() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timeoutTimer);
    clearTimeout(this.flushTimer);
    await this.source?.stop().catch(() => {});
  }
}
