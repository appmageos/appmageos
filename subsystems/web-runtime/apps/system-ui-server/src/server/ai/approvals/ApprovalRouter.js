// ApprovalRouter -- every approval the Assistant asks for is a durable request delivered to
// every enabled channel (design §10).
//
// A request is stored in <userConfigDir>/ai-agent/approval-requests.json before any channel
// sees it:
//   { id, threadId, rootThreadId, subAgentId, subAgentPath, toolName, description, risk, sensitive, rule, source,
//     required, createdAt, expiresAt, status, answeredAt, channel, reason }
// status is pending | approved | denied | expired | interrupted.
//
// Channels implement:
//   id                      -- a short name ("thread", "notification", later "companion"...)
//   deliver(request)        -- show the request; may be async; failures are logged, never fatal
//   resolved(request)       -- show the outcome (whoever answered it)
// A channel that takes answers calls `router.answer(id, approved, { channel })` only after it
// has authenticated the person answering (the session transport for the thread card and the
// desktop notification; a companion app or messaging bridge must do its own pairing check).
// The first answer wins: `answer` marks the request under a file lock and returns
// { ok: false, code: "ALREADY_ANSWERED" } to every later one. The caller resumes the agent
// only when it won.
//
// A paused agent turn lives in memory. After a restart a request that was still pending can no
// longer run, so `restore()` marks it "interrupted" (nothing ran) and every channel shows that.
// A request with expiresAt (a timed request) becomes "expired" at that time and the
// router calls onExpire(request) so the caller can resume the turn with a refusal.
import { clip, showsAll } from "../tools/ActionDescription.js";
import path from "node:path";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

const KEEP_RESOLVED_MS = 7 * 24 * 3600 * 1000;
const MAX_RECORDS = 200;
const TOO_LATE = "Nobody answered in time, so it was refused.";
const FINAL = new Set(["approved", "denied", "expired", "interrupted"]);

/** Where a request is answered with everything it does in view: its card in the conversation, and the sub-agents' panel once opened up. */
const SHOWS_EVERYTHING = new Set(["thread", "panel"]);

/** Why a request can't be approved from a channel that shows only its sentence, or null: "files", "unchecked", "cut", or "own" for one about the Assistant's own rights. */
export function notShownWhole(request) {
  return request?.windowOnly ? "own" : request?.filesChanged ? "files" : request?.descriptionUnchecked ? "unchecked" : request?.cut ? "cut" : null;
}

/** An approval covers what the person saw: a channel nobody listed above counts as one that shows only the sentence. */
export const needsWindow = (request, channel) => !SHOWS_EVERYTHING.has(channel) && Boolean(notShownWhole(request));

export class ApprovalRouter extends BaseClass {
  /**
   * @param {{ userConfigDir?: string, file?: string, channels?: object[], onExpire?: Function, now?: Function }} options
   */
  constructor({ userConfigDir, file, channels = [], onExpire = null, now = Date.now } = {}, appServer = null) { // time of day: saved, and a request that ends is only refused
    super(appServer);
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.file = file || path.join(userConfigDir, "ai-agent", "approval-requests.json");
    this.channels = [...channels];
    this.onExpire = onExpire;
    this.now = now;
    this.timers = new Map();
    this.restored = null;
    // Ids closed before their request was stored (see cancel).
    this.closedEarly = new Set();
  }

  addChannel(channel) {
    if (!channel?.id || typeof channel.deliver !== "function") throw new Error("An approval channel needs an id and deliver(request).");
    this.channels = this.channels.filter((c) => c.id !== channel.id).concat(channel);
  }

  async _read() {
    const raw = await this.readJson(this.file, {}, { quarantineCorrupt: true });
    return Array.isArray(raw?.requests) ? raw.requests : [];
  }

  async _write(requests) {
    const now = this.now();
    const kept = requests
      .filter((r) => !FINAL.has(r.status) || now - (r.answeredAt || r.createdAt || 0) < KEEP_RESOLVED_MS)
      .slice(-MAX_RECORDS);
    await this.writeJson(this.file, { requests: kept }, { mode: 0o600 });
  }

  _update(id, change) {
    return this.withFileLock(this.file, async () => {
      const requests = await this._read();
      const index = requests.findIndex((r) => r.id === id);
      if (index < 0) return { ok: false, code: "NOT_FOUND" };
      const result = change(requests[index]);
      if (!result.ok) return result;
      requests[index] = result.request;
      await this._write(requests);
      return result;
    });
  }

  async _each(method, request) {
    await Promise.all(this.channels.map(async (channel) => {
      if (typeof channel[method] !== "function") return;
      try {
        await channel[method](structuredClone(request));
      } catch (error) {
        this.log.warn("ApprovalRouter: channel failed", { channel: channel.id, method, approvalId: request.id, error: error?.message });
      }
    }));
  }

  /** Marks requests left pending by a previous run as interrupted. Runs once. */
  restore() {
    this.restored ||= (async () => {
      const interrupted = await this.withFileLock(this.file, async () => {
        const requests = await this._read();
        const stale = [];
        for (const request of requests) {
          if (request.status !== "pending") continue;
          Object.assign(request, { status: "interrupted", answeredAt: this.now(), channel: "system", reason: "The Assistant restarted before this was answered, so nothing ran." });
          stale.push(request);
        }
        if (stale.length) await this._write(requests);
        return stale;
      });
      for (const request of interrupted) await this._each("resolved", request);
      if (interrupted.length) this.log.info("ApprovalRouter: requests interrupted by a restart", { count: interrupted.length });
    })();
    return this.restored;
  }

  /** Stores the request, then delivers it to every channel. */
  async request(input) {
    await this.restore();
    if (!input?.id || !input.threadId) throw new Error("An approval request needs an id and a threadId.");
    if (this.closedEarly.delete(String(input.id))) {
      this.log.info("ApprovalRouter: request closed before it was stored; not shown", { approvalId: String(input.id), threadId: String(input.threadId) });
      return null;
    }
    const description = clip(String(input.description || input.toolName || ""), 1000); // root work's text is shown whole (600, more when escaped)
    const request = {
      id: String(input.id),
      threadId: String(input.threadId),
      subAgentPath: Array.isArray(input.subAgentPath) ? input.subAgentPath.map(String) : [],
      // A sub-agent's request is shown in its root thread.
      rootThreadId: input.rootThreadId ? String(input.rootThreadId) : null,
      subAgentId: input.subAgentId ? String(input.subAgentId) : null,
      toolName: String(input.toolName || ""),
      description,
      ...(showsAll(input.toolName, description) ? {} : { cut: true }),
      risk: input.risk || null,
      sensitive: Boolean(input.sensitive),
      // Approving needs the system password dialog (only the Assistant shows it).
      ...(input.elevation === "agent.run-privileged" ? { elevation: input.elevation } : {}),
      // Root work whose description nobody could check: approved only where its script is shown, the Assistant's window.
      ...(input.descriptionUnchecked ? { descriptionUnchecked: true } : {}), ...(input.windowOnly ? { windowOnly: true } : {}),
      // Outside the sandbox or as administrator: for this one time; a file changed since the card before this one.
      // `folderYes`: the yes covers the folder that the sentence names, until the task is done.
      ...(input.onceOnly ? { onceOnly: true } : {}), ...(input.folderYes ? { folderYes: true } : {}), ...(input.filesChanged ? { filesChanged: true } : {}),
      rule: input.rule ? { kind: input.rule.kind, pattern: input.rule.pattern, ...(input.rule.scope ? { scope: input.rule.scope } : {}) } : null,
      source: input.source || null,
      required: input.required !== false,
      createdAt: this.now(),
      expiresAt: Number.isFinite(input.expiresAt) ? input.expiresAt : null,
      status: "pending",
      answeredAt: null,
      channel: null,
      reason: null,
    };
    await this.withFileLock(this.file, async () => {
      const requests = (await this._read()).filter((r) => r.id !== request.id);
      requests.push(request);
      await this._write(requests);
    });
    this.log.info("ApprovalRouter: approval requested", { approvalId: request.id, threadId: request.threadId, toolName: request.toolName, risk: request.risk, channels: this.channels.map((c) => c.id) });
    this._schedule(request);
    await this._each("deliver", request);
    return request;
  }

  _schedule(request) {
    if (!request.expiresAt) return;
    const delay = Math.max(0, request.expiresAt - this.now());
    const timer = setTimeout(() => {
      this.timers.delete(request.id);
      this.expire(request.id).catch((error) => this.log.warn("ApprovalRouter: expiry failed", { approvalId: request.id, error: error?.message }));
    }, Math.min(delay, 2 ** 31 - 1));
    timer.unref?.();
    this.timers.set(request.id, timer);
  }

  _clearTimer(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  async _finish(id, status, channel, reason = null) {
    const result = await this._update(id, (request) => {
      if (request.status !== "pending") return { ok: false, code: "ALREADY_ANSWERED", request };
      // The timer stands still while the computer sleeps, so a yes can come after the time but before the timer.
      if (status === "approved" && request.expiresAt && request.expiresAt <= this.now()) return { ok: false, code: "TOO_LATE", request };
      if (status === "approved" && needsWindow(request, channel)) return { ok: false, code: "NEEDS_ASSISTANT_WINDOW", request };
      return { ok: true, request: { ...request, status, answeredAt: this.now(), channel, reason } };
    });
    if (result.code === "NOT_FOUND") return result;
    if (!result.ok) return result;
    this._clearTimer(id);
    this.log.info("ApprovalRouter: approval answered", { approvalId: id, status, channel });
    await this._each("resolved", result.request);
    return result;
  }

  /**
   * The first authenticated answer wins.
   * A yes to something the channel did not show whole is refused (needsWindow).
   * @returns {Promise<{ok:true, request}|{ok:false, code:"ALREADY_ANSWERED"|"NOT_FOUND"|"NEEDS_ASSISTANT_WINDOW", request?}>}
   */
  async answer(id, approved, { channel = "unknown" } = {}) {
    const result = await this._finish(String(id), approved ? "approved" : "denied", String(channel));
    if (result.code !== "TOO_LATE") return result;
    // Not waited for: it goes on with the turn. Already closed (the timer came first): that one tells it.
    this.expire(id).catch((error) => this.log.warn("ApprovalRouter: expiry failed", { approvalId: String(id), error: error?.message }));
    return { ok: false, code: "ALREADY_ANSWERED", request: { ...result.request, status: "expired", channel: "timer", reason: TOO_LATE } };
  }

  /** A timed request ran out: it is refused, and the caller resumes the turn with that. */
  async expire(id) {
    const result = await this._finish(String(id), "expired", "timer", TOO_LATE);
    if (result.ok) await this.onExpire?.(result.request);
    return result;
  }

  /**
   * The turn was stopped or replaced: close the request without running anything.
   * 2026-12-10 default b2: a message that withdrew an approval arrived while the request was still
   * being stored; the close found nothing, the request was then stored and shown, and two minutes
   * later its timer resumed a turn that no longer existed ("This approval request is no longer
   * pending" said to the person). A close that finds nothing is remembered, and the request it
   * closed is never stored or shown.
   */
  async cancel(id, reason = "The turn was stopped.") {
    const result = await this._finish(String(id), "interrupted", "system", reason);
    if (result?.code === "NOT_FOUND") {
      this.closedEarly.add(String(id));
      if (this.closedEarly.size > 100) this.closedEarly.delete(this.closedEarly.values().next().value);
    }
    return result;
  }

  /** The conversation was deleted (or cleared): what its answered requests said goes too. That one was answered, and
   * how, stays. One that still waits keeps its words: the person needs them to answer. */
  async forget(threadIds) {
    const gone = new Set([].concat(threadIds).map(String));
    await this.withFileLock(this.file, async () => {
      const requests = await this._read();
      const theirs = requests.filter((r) => FINAL.has(r.status) && (gone.has(r.threadId) || gone.has(r.rootThreadId)));
      if (!theirs.length) return;
      for (const request of theirs) Object.assign(request, { description: "", rule: null, reason: null });
      await this._write(requests);
    });
  }

  async get(id) {
    return (await this._read()).find((r) => r.id === String(id)) || null;
  }

  async list({ threadId = null, status = null } = {}) {
    await this.restore();
    return (await this._read()).filter((r) => (!threadId || r.threadId === threadId) && (!status || r.status === status));
  }

  stop() {
    for (const id of [...this.timers.keys()]) this._clearTimer(id);
  }
}
