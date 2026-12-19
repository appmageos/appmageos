// One JSON line per Assistant turn (voice, text, background, phone) so slow or wrong
// turns can be found and fixed from real use: what was said, the hints given, every model call
// (time, tokens), every step (command, outcome, error code), whether it delegated, and the reply.
//
// The setting `turnTrace` decides: "on", "off", or "auto" (the default) -- on only in development
// images (/usr/lib/appmage/development-mode). Production images record nothing unless the user
// turns it on. The file lives in the user's own agent folder, readable only by them, and is
// rotated at MAX_BYTES (one old file kept). Read with `just assistant-turn-report`.
import path from "node:path";
import { access, appendFile, mkdir, rename, stat } from "node:fs/promises";

export const DEV_MARKER = "/usr/lib/appmage/development-mode";
export const MAX_BYTES = 5 * 1024 * 1024;
const SAID_CHARS = 500;
const REPLY_CHARS = 400;
// A long reply keeps its start and its end: how a reply ends (a question back, an offer) is what the showcase gate and a
// reader of the trace look for (b4 on a test VM 2026-12-11: "…Do you want me to install it set to the Goa trip, or would you
// prefer it blank…?" was cut at 400 characters before its question and passed the clarify check).
export function clipReply(reply) {
  const text = String(reply || "");
  if (text.length <= REPLY_CHARS) return text;
  const tail = 160;
  return `${text.slice(0, REPLY_CHARS - tail - 3)} … ${text.slice(-tail)}`;
}
const DETAIL_CHARS = 300;

/** The error code in a step's output, when it has one. */
function codeOf(entry) {
  if (entry.outcome === "refused" && entry.reason) return /not available/u.test(entry.reason) ? "NOT_OFFERED" : /at most \d+ direct/u.test(entry.reason) ? "VOICE_BUDGET" : "REFUSED";
  const out = String(entry.formattedOutput || "");
  return out.match(/"code":"([A-Z_]+)"/u)?.[1] || (/"ok":false/u.test(out) ? "FAILED" : null);
}

/** One step of a turn, from the loop's tool-activity entry. */
export function stepOf(entry) {
  if (!entry || entry.kind || !entry.toolName || (entry.phase && entry.phase !== "finished")) return null;
  const code = codeOf(entry);
  return {
    tool: entry.toolName,
    ...(entry.command || entry.toolName === "os" ? { cmd: String(entry.command || entry.args?.cmd || "").slice(0, 120) } : {}),
    outcome: entry.outcome || null,
    ...(code ? { code } : {}),
    ...(code || entry.outcome === "refused" ? { detail: String(entry.reason || entry.formattedOutput || "").slice(0, DETAIL_CHARS) } : {}),
  };
}

export class AgentTurnTrace {
  constructor({ dir, devMarker = DEV_MARKER, log = null } = {}) {
    this.dir = dir;
    this.devMarker = devMarker;
    this.log = log;
    this._dev = null;
  }

  /** Logs a state once per process, so the trace is never silently missing. Returns false. */
  _once(key, message, data) {
    (this._logged ||= new Set());
    if (!this._logged.has(key)) { this._logged.add(key); this.log?.info?.(message, data); }
    return key === "on";
  }

  async enabled(setting) {
    const value = String(setting || "auto").toLowerCase();
    if (value === "on" || value === "true") return true;
    if (value === "off" || value === "false") return false;
    if (this._dev === null) this._dev = await access(this.devMarker).then(() => true, () => false);
    return this._dev;
  }

  /** A turn finished (or failed). Never throws. */
  async record(setting, turn) {
    try {
      if (!(await this.enabled(setting))) return this._once("off", "AgentTurnTrace: off (setting turnTrace, or auto on a production image)", { setting: setting ?? null });
      const dir = this.dir?.();
      if (!dir) return this._once("nodir", "AgentTurnTrace: no user folder to record in", {});
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, "turn-trace.jsonl");
      const size = await stat(file).then((s) => s.size, () => 0);
      if (size > MAX_BYTES) await rename(file, `${file}.1`).catch(() => {});
      const calls = turn.modelCalls || [];
      const steps = (turn.activity || []).map(stepOf).filter(Boolean);
      const line = {
        at: new Date(turn.startedAt || Date.now()).toISOString(),
        threadId: turn.threadId,
        profile: turn.profile || null,
        wake: turn.wakeKind || "user",
        said: String(turn.said || "").slice(0, SAID_CHARS),
        ms: Date.now() - (turn.startedAt || Date.now()),
        firstCallMs: calls[0]?.ms ?? null,
        model: turn.model || null,
        modelCalls: calls,
        hints: turn.hints || [],
        hintIds: turn.hintIds || [],
        named: turn.named || null,
        lookupMs: turn.lookupMs ?? null,
        recallMs: turn.recallMs ?? null,
        recalled: turn.recalled ?? 0,
        // Setup before the first model call, and a turn its one change finished (OneCallFinish).
        preMs: turn.preMs ?? null,
        ...(turn.oneCallFinish ? { oneCallFinish: true } : {}),
        steps,
        delegated: steps.some((s) => s.tool === "spawn_agent" || /^agent spawn\b/u.test(s.cmd || "")),
        failedSteps: steps.filter((s) => s.code || s.outcome === "refused").length,
        outcome: turn.outcome || null,
        ...(turn.error ? { error: String(turn.error).slice(0, DETAIL_CHARS) } : {}),
        reply: clipReply(turn.reply),
      };
      await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      this._once("on", "AgentTurnTrace: recording turns", { file });
      return true;
    } catch (error) {
      this.log?.warn?.("AgentTurnTrace: could not record the turn", { error: error?.message });
      return false;
    }
  }
}
