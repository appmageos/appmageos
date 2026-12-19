// Paces model calls under each account's per-minute limits (requests and tokens per minute)
// instead of firing into 429s (a Gemini-only setup works as long as it stays
// under the per-minute limits). A call that would go over waits in a short queue for room in
// the last minute; a call that would wait longer than the queue allows goes ahead anyway and the
// provider's own one quick retry-after handles a refusal. A per-minute 429 pauses the key for the
// time the provider asked, so calls already queued wait too.
//
// Limits are per project and model on Gemini (ai.google.dev/gemini-api/docs/rate-limits); the
// numbers come from the model's `rateLimits` in models.config.js, or from a config override.

import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";

const WINDOW_MS = 60 * 1000;
const log = Logger.getLogger("ai-core", "CallPacer");

/** A rough input size for messages: about 4 characters per token. */
export function estimateTokens(messages = []) {
  let chars = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content;
    chars += typeof content === "string" ? content.length : JSON.stringify(content ?? "").length;
    if (message?.tool_calls) chars += JSON.stringify(message.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}

export class CallPacer {
  /**
   * @param {{ limitsFor?: (key: string) => ({ rpm?: number, tpm?: number }|null), maxQueueMs?: number,
   *   now?: () => number, sleep?: (ms: number) => Promise<void> }} [options]
   */
  constructor({ limitsFor = () => null, maxQueueMs = 20000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    this.limitsFor = limitsFor;
    this.maxQueueMs = maxQueueMs;
    this.now = now;
    this.sleep = sleep;
    this._calls = new Map(); // key -> [{ at, tokens }]
    this._pausedUntil = new Map(); // key -> time a per-minute 429 asked us to wait until
  }

  _recent(key) {
    const cutoff = this.now() - WINDOW_MS;
    const list = (this._calls.get(key) || []).filter((call) => call.at > cutoff);
    this._calls.set(key, list);
    return list;
  }

  /** How long a call of `tokens` must wait for room under the key's limits (0 = go now). */
  waitFor(key, tokens = 0) {
    const now = this.now();
    let wait = Math.max(0, (this._pausedUntil.get(key) || 0) - now);
    const limits = this.limitsFor(key);
    if (!limits) return wait;
    const recent = this._recent(key);
    if (limits.rpm && recent.length >= limits.rpm) {
      wait = Math.max(wait, recent[recent.length - limits.rpm].at + WINDOW_MS - now);
    }
    if (limits.tpm) {
      let used = recent.reduce((sum, call) => sum + call.tokens, 0) + tokens;
      // Room appears as the oldest calls leave the minute.
      for (const call of recent) {
        if (used <= limits.tpm) break;
        used -= call.tokens;
        wait = Math.max(wait, call.at + WINDOW_MS - now);
      }
    }
    return wait;
  }

  /**
   * Wait (in a short queue) until a call fits, then count it.
   * @returns {Promise<{ waitedMs: number, entry: { at: number, tokens: number } }>}
   */
  async acquire(key, { tokens = 0, signal = null } = {}) {
    const started = this.now();
    let wait = this.waitFor(key, tokens);
    while (wait > 0 && this.now() - started + wait <= this.maxQueueMs) {
      if (signal?.aborted) break;
      await this.sleep(Math.min(wait, 1000));
      wait = this.waitFor(key, tokens);
    }
    const waitedMs = this.now() - started;
    if (waitedMs > 0) log.info("Paced a model call under its per-minute limit", { key, waitedMs, tokens });
    const entry = { at: this.now(), tokens };
    const list = this._calls.get(key) || [];
    list.push(entry);
    this._calls.set(key, list);
    return { waitedMs, entry };
  }

  /** The call's real input size, once the provider reported it. */
  record(entry, tokens) {
    if (entry && Number.isFinite(tokens) && tokens > 0) entry.tokens = tokens;
  }

  /** A per-minute 429: hold every call on this key for the time the provider asked. */
  pause(key, ms) {
    if (!key || !(ms > 0)) return;
    this._pausedUntil.set(key, Math.max(this._pausedUntil.get(key) || 0, this.now() + ms));
  }
}

/**
 * The wait a per-minute 429 asks for, in ms: the Retry-After header, Gemini's RetryInfo
 * "retryDelay": "17s", or OpenAI's "try again in 1.2s". Null when the refusal names none.
 */
export function retryAfterMs({ headers = null, body = "" } = {}) {
  const header = headers?.get?.("retry-after") ?? headers?.["retry-after"];
  if (header != null && header !== "") {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const text = String(body || "");
  const delay = text.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/u) || text.match(/try again in (\d+(?:\.\d+)?)\s*(ms|s)\b/iu);
  if (!delay) return null;
  const value = Number(delay[1]);
  return delay[2] === "ms" ? value : value * 1000;
}
