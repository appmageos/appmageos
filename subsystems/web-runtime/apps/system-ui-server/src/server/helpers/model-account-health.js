import { readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

// Which AI accounts are out of credit right now. A turn that fails because the
// provider refuses for billing (no credit, quota used up) marks its account; the model picker
// then shows that account's models as unavailable with the reason instead of hiding it, and
// background work skips it. A later successful turn on the account clears it; a mark
// also lapses after a while so a topped-up account is tried again.
// 2026-12-06 ("model must work"): the backend manager reads the marks too, so a turn goes to the
// next working account instead of the one out of credit; a mark lapses after 15 minutes, after
// which the account is tried again (a re-probe). Providers do not retry a billing refusal.

const BILLING = /allowance is used up|credit[_\s-]?balance|insufficient[_\s-]?quota|out of credit|no credits? remaining|no credit|quota (?:exceeded|exhausted)|billing|payment required|exceeded your current quota|spending (?:cap|limit)|spend(?:ing)? cap/iu;
// Words that only ever mean money (never a per-minute limit).
const BILLING_ONLY = /allowance is used up|credit[_\s-]?balance|insufficient[_\s-]?quota|out of credit|no credits? remaining|payment required|spending (?:cap|limit)|spend(?:ing)? cap/iu;
// A per-minute limit: Gemini's "...PerMinute..." quota ids or a RetryInfo delay, "per min",
// "TPM"/"RPM". Gemini words these "Quota exceeded ... check your plan and billing details" too,
// so without this they read as out of credit (2026-12-06).
const PER_MINUTE = /per[_\s-]?min(?:ute)?|PerMinute|"retryDelay"|\b[RT]PM\b|try again in \d/u;

const TEMPORARY = /or wait before retrying/iu;

/**
 * The reason shown when a service we run (AppMage Cloud) says its own model provider is
 * unavailable (code PROVIDER_UNAVAILABLE): the person's plan and credit are fine, so never "out of
 * credit" or "add credit". It still moves the turn to another working account, like billing.
 */
export const SERVICE_BUSY = "Busy right now";

/**
 * The reason for AppMage Cloud refusing because the plan's AI allowance is used up (402
 * POOL_EMPTY: the month; 429 USAGE_LIMIT: a 5-hour or weekly window). It moves the turn to another
 * working account like billing; the person reads aiAllowance's words, never "payment required".
 */
export const ALLOWANCE_USED = "AI allowance used up";

/** True when a reason from billingFailure() is ALLOWANCE_USED. */
export function isAllowanceUsed(reason) {
  return reason === ALLOWANCE_USED;
}

/** True when a reason from billingFailure() is SERVICE_BUSY (not the person's credit). */
export function isServiceBusy(reason) {
  return reason === SERVICE_BUSY;
}

/** How long an account stays marked before it is tried again. */
export const BILLING_BACKOFF_MS = 15 * 60 * 1000;

/** An outage answer (a 5xx or 52x, a proxy's HTML page) is usually a hiccup: the account
 * is skipped for a minute only, not the billing back-off. */
export const OUTAGE_COOLDOWN_MS = 60 * 1000;

/**
 * How long to skip an account after `error`: a minute for a gateway hiccup (providerFailure marks
 * those `outage`, or any 5xx without the service's own "busy" refusal); the billing back-off for
 * credit and for a service that said itself it is busy (AppMage Cloud's 503 PROVIDER_UNAVAILABLE).
 */
export function accountCooldownMs(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.code);
  if (error?.outage === true) return OUTAGE_COOLDOWN_MS;
  if (status >= 500 && status <= 599 && error?.code !== "PROVIDER_UNAVAILABLE") return OUTAGE_COOLDOWN_MS;
  // A used-up window opens again at a known time: skipped until then (at least a minute).
  if (error?.code === "USAGE_LIMIT" && Number.isFinite(Date.parse(error?.resetsAt || ""))) {
    return Math.max(OUTAGE_COOLDOWN_MS, Date.parse(error.resetsAt) - Date.now());
  }
  return BILLING_BACKOFF_MS;
}

/**
 * The reason a model call failed for billing, or null when it failed for another reason.
 * @param {unknown} error
 * @returns {string|null}
 */
export function billingFailure(error) {
  if (!error) return null;
  const status = Number(error.status ?? error.statusCode ?? error.response?.status ?? error.code);
  const text = [error.message, error.code, error.type, error.error?.message, error.error?.type, error.body]
    .filter((part) => typeof part === "string").join(" ");
  if (error.code === "PROVIDER_UNAVAILABLE") return SERVICE_BUSY;
  if (error.code === "USAGE_LIMIT" || error.code === "POOL_EMPTY") return ALLOWANCE_USED;
  // Never reached the service (offline, DNS, reset, timeout): not billing, not busy.
  if (["NETWORK_UNREACHABLE", "BACKEND_UNREACHABLE"].includes(error.code)) return null;
  if (status === 402) return "Out of credit (payment required)";
  // An outage (5xx, Cloudflare 52x) is the service, not the person's credit; an HTML page is a
  // proxy's or portal's and its words ("billing" in a footer) say nothing about the account.
  if (status >= 500 && status <= 599) return SERVICE_BUSY;
  if (typeof error.body === "string" && /^\s*<(?:!doctype|html)/iu.test(error.body)) return null;
  // "Your project is temporarily rate-limited ... raise your project spend cap or
  // wait before retrying" (Gemini, 2026-12-07): a throttle that lifts; "... to continue" stays billing.
  if (TEMPORARY.test(text)) return null;
  if (BILLING.test(text) && (BILLING_ONLY.test(text) || !PER_MINUTE.test(text))) {
    if (/spending (?:cap|limit)|spend(?:ing)? cap/iu.test(text)) return "Out of credit (monthly spending cap reached)";
    return status === 429 || /429/u.test(text) ? "Out of credit (quota or credit used up)" : "Out of credit";
  }
  return null;
}

/**
 * True when an HTTP refusal is for billing, so the provider must not retry it as a rate limit
 * (retrying a "no credit" 429 with back-off only made a turn fail after ~30 s).
 * @param {number} status
 * @param {string} [body]
 */
export function isBillingRefusal(status, body = "") {
  return Boolean(billingFailure({ status, message: String(body || "") }));
}

export class ModelAccountHealth {
  /** @param {{ ttlMs?: number, now?: () => number, file?: string|null }} [options] */
  constructor({ ttlMs = BILLING_BACKOFF_MS, now = Date.now, file = null } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.file = file; // kept across restarts, so the picker is right before the next failure
    this._marks = new Map(); // backendId -> { reason, since, at }
    this._loaded = null;
  }

  /** Read the saved marks once (no file: nothing to read). */
  load() {
    this._loaded ||= (async () => {
      if (!this.file) return;
      const saved = await readJsonSafe(this.file, {});
      for (const [id, mark] of Object.entries(saved || {})) {
        if (mark && typeof mark.reason === "string" && Number.isFinite(mark.at) && !this._marks.has(id)) this._marks.set(id, mark);
      }
    })();
    return this._loaded;
  }

  async _save() {
    if (!this.file) return;
    await writeJsonAtomic(this.file, Object.fromEntries(this._marks), { rebuildable: true });
  }

  /** Record a billing failure on an account (ttlMs: how long it is skipped; default the back-off). */
  async mark(backendId, reason, { ttlMs = null } = {}) {
    if (!backendId || !reason) return;
    await this.load();
    const current = this._marks.get(backendId);
    this._marks.set(backendId, { reason, since: current?.since ?? this.now(), at: this.now(), ...(Number.isFinite(ttlMs) && ttlMs > 0 ? { ttlMs } : {}) });
    await this._save();
  }

  /** A turn on the account worked: it is usable again. */
  async clear(backendId) {
    if (!backendId) return;
    await this.load();
    if (this._marks.delete(backendId)) await this._save();
  }

  /** { reason, since } while the account is marked, else null. */
  get(backendId) {
    const mark = backendId ? this._marks.get(backendId) : null;
    if (!mark) return null;
    const ttl = Number.isFinite(mark.ttlMs) ? mark.ttlMs : this.ttlMs;
    if (this.now() - mark.at > ttl) {
      this._marks.delete(backendId);
      return null;
    }
    return { reason: mark.reason, since: mark.since, at: mark.at, until: mark.at + ttl };
  }

  /** Backends with health "unavailable" (and the reason) where marked, unchanged otherwise. */
  annotate(backends = []) {
    return backends.map((backend) => {
      const mark = this.get(backend?.id);
      return mark ? { ...backend, health: "unavailable", unavailableReason: mark.reason, unavailableSince: mark.since, unavailableUntil: mark.until } : backend;
    });
  }
}
