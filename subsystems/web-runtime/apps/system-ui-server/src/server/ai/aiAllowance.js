// AppMage Cloud's AI allowance, as the person sees it (first-run spec §3 and §4):
// the plan's usage windows (5 hours and a week, per person or per account, from the portal's
// `limits`) and its monthly pool, read from the usage AppMageAccountService already fetches (no
// extra request). Three users:
//   - Settings › Assistant shows each window and when it resets (allowanceWindows).
//   - One notification at about 80% of whichever window runs out first, once per window period
//     (AiAllowanceNotifier, run after each usage read).
//   - A turn refused because the allowance is used up, with no other account to answer, says so
//     plainly, shown and spoken: "You've used this 5-hour window's AI. It's back at 14:00." plus
//     what to do (allowanceRefusal + allowanceSentence). Never "payment required", never a body.
//
// What the portal gives: each window's `resetsAt` (GET /public/ai/v1/usage `limits`, and `pool`,
// `voice.stt.pool`, `voice.tts.pool`); a refusal's body {code: USAGE_LIMIT|POOL_EMPTY, window,
// resetsAt} (429 / 402, also the Deepgram proxy's HTTP refusals); a live voice socket that runs out
// sends {"type":"AppMageRefusal", ...} then closes 4429 / 4402 with the same JSON as its reason.
// A refusal without a reset time (a 402 with resetsAt null) says "It's back soon."

import { systemTimeZone } from "../helpers/system-time-zone.js";
import { readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../desktop/serverText.js";

/** The windows, in the order they are shown. */
export const ALLOWANCE_WINDOWS = Object.freeze(["5h", "7d", "month"]);

/** How full a window is when the person is told (percent). */
export const NEAR_LIMIT_PERCENT = 80;

/** The sentences (client/i18n dictionaries, keyed by the English text). */
export const ALLOWANCE_SENTENCES = Object.freeze({
  usedUp: {
    "5h": "You've used this 5-hour window's AI.",
    "7d": "You've used this week's AI.",
    month: "You've used this month's AI.",
  },
  backAt: "It's back at {time}.",
  backOn: "It's back on {day}.",
  backSoon: "It's back soon.",
  whatToDo: "You can upgrade, or add your own AI account in Settings.",
  nearTitle: "AI usage",
  near: {
    "5h": "You've used {percent}% of this 5-hour window's AI.",
    "7d": "You've used {percent}% of this week's AI.",
    month: "You've used {percent}% of this month's AI.",
  },
  resetsAt: "It resets at {time}.",
  resetsOn: "It resets on {day}.",
  viewUsage: "View usage",
  upgrade: "Upgrade",
});

const HOUR_MS = 3600_000;

/** "5h", "7d", "1w", "month"... as one of ALLOWANCE_WINDOWS, or null. */
export function normalizeWindow(window) {
  const text = String(window || "").trim().toLowerCase();
  if (!text) return null;
  if (text === "month" || text === "monthly" || /^(?:30|31)d$|^1mo$/u.test(text)) return "month";
  if (text === "7d" || text === "1w" || text === "week" || text === "weekly") return "7d";
  if (text === "5h" || text === "5-hour") return "5h";
  return null;
}

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);

/**
 * The plan's windows from an AppMage Cloud usage snapshot (AppMageAccountService.aiUsage value):
 * `[{ id, used, max, percent, resetsAt }]`, 5 hours, week, month, each only when the plan has it.
 * Several pools (chat, listening, speech) or scopes in one window: the fullest one is the window.
 * `resetsAt` is null when the portal doesn't say (the monthly pool, or a window not opened yet).
 */
export function allowanceWindows(usage) {
  const byId = new Map();
  const keep = (id, entry) => {
    const current = byId.get(id);
    if (!current || entry.percent > current.percent) byId.set(id, entry);
  };
  for (const limit of Array.isArray(usage?.limits) ? usage.limits : []) {
    const id = normalizeWindow(limit?.window);
    const max = num(limit?.maxUnits);
    if (!id || !max || max <= 0) continue;
    const used = Math.max(0, num(limit?.used) ?? 0);
    keep(id, { id, used, max, percent: Math.min(100, Math.round((used / max) * 100)), resetsAt: isoOrNull(limit?.resetsAt) });
  }
  const pool = usage?.pool;
  const free = num(pool?.free);
  if (free && free > 0) {
    const used = Math.max(0, num(pool?.used) ?? 0);
    keep("month", { id: "month", used, max: free, percent: Math.min(100, Math.round((used / free) * 100)), resetsAt: isoOrNull(pool?.resetsAt) });
  }
  return ALLOWANCE_WINDOWS.filter((id) => byId.has(id)).map((id) => byId.get(id));
}

/** The window nearest its limit at or past `threshold` percent (the one that runs out first), or null. */
export function nearestLimit(windows, threshold = NEAR_LIMIT_PERCENT) {
  const near = (windows || []).filter((w) => w.percent >= threshold);
  if (!near.length) return null;
  return near.sort((a, b) => b.percent - a.percent || (Date.parse(a.resetsAt || "") || Infinity) - (Date.parse(b.resetsAt || "") || Infinity))[0];
}

/**
 * The allowance refusal in a failed call, or null: `{ window, resetsAt }` (either may be null).
 * AppMage Cloud's 429 USAGE_LIMIT (a 5-hour or weekly window) and 402 POOL_EMPTY (the month).
 */
export function allowanceRefusal(error, depth = 0) {
  if (!error || depth > 3 || typeof error !== "object") return null;
  if (error.code === "USAGE_LIMIT") return { window: normalizeWindow(error.window), resetsAt: isoOrNull(error.resetsAt) };
  if (error.code === "POOL_EMPTY") return { window: "month", resetsAt: isoOrNull(error.resetsAt) };
  return error.cause ? allowanceRefusal(error.cause, depth + 1) : null;
}

const ALLOWANCE_CODES = new Set(["USAGE_LIMIT", "POOL_EMPTY"]);
// The portal's Deepgram proxy closes a live voice socket with these when the allowance runs out
// (DeepgramProxy: 4402 for the month's pool; 4429 for a 5-hour or weekly window).
const CLOSE_CODES = Object.freeze({ 4402: "POOL_EMPTY", 4429: "USAGE_LIMIT" });

/**
 * An allowance refusal as an Error the voice and chat paths recognise (allowanceRefusal()):
 * `{ code, status, window, resetsAt, provider, part }`. part: "stt" (listening) or "tts" (speech).
 */
export function allowanceError({ code, window = null, resetsAt = null, part = null } = {}) {
  const usage = code === "USAGE_LIMIT";
  return Object.assign(new Error("AppMage Cloud: this period's AI allowance is used up."), {
    code: usage ? "USAGE_LIMIT" : "POOL_EMPTY", status: usage ? 429 : 402,
    window: normalizeWindow(window) || (usage ? null : "month"), resetsAt: isoOrNull(resetsAt), provider: "AppMage Cloud", ...(part ? { part } : {}),
  });
}

/** The refusal in a portal answer's body (an object or JSON text), or null. */
export function allowanceFromBody(body, { part = null } = {}) {
  let value = body;
  if (typeof value === "string") {
    const text = value.trim();
    if (ALLOWANCE_CODES.has(text)) return allowanceError({ code: text, part });
    try { value = JSON.parse(text); } catch { return null; }
  }
  const code = value?.code ?? value?.error?.code;
  if (!ALLOWANCE_CODES.has(code)) return null;
  return allowanceError({ code, window: value.window ?? value.error?.window, resetsAt: value.resetsAt ?? value.error?.resetsAt, part });
}

/**
 * The refusal in a WebSocket close (the portal's Deepgram proxy, mid-stream or at once): its
 * reason ({code, window, resetsAt} as JSON, or the bare code), else the close code. Null for any
 * other close.
 */
export function allowanceFromClose(event, { part = null } = {}) {
  const reason = typeof event?.reason === "string" ? event.reason : (event?.reason ? String(event.reason) : "");
  const fromReason = reason ? allowanceFromBody(reason, { part }) : null;
  if (fromReason) return fromReason;
  const code = CLOSE_CODES[Number(event?.code)];
  return code ? allowanceError({ code, part }) : null;
}

/**
 * Fills what the refusal left out from the usage windows: the window that is full, and its reset
 * time. A window still unknown is guessed from how far away the reset is.
 */
export function completeRefusal(refusal, windows = [], now = Date.now()) {
  if (!refusal) return null;
  let { window, resetsAt } = refusal;
  const known = (windows || []).filter((w) => !window || w.id === window);
  const full = known.filter((w) => w.percent >= 100).sort((a, b) => (Date.parse(b.resetsAt || "") || 0) - (Date.parse(a.resetsAt || "") || 0))[0]
    || (window ? known[0] : null);
  if (!window && full) window = full.id;
  if (!resetsAt && full && full.id === window) resetsAt = full.resetsAt;
  if (!window && resetsAt) {
    const ahead = Date.parse(resetsAt) - now;
    window = ahead <= 5 * HOUR_MS + 5 * 60_000 ? "5h" : ahead <= 7 * 24 * HOUR_MS + HOUR_MS ? "7d" : "month";
  }
  return { window: window || "5h", resetsAt: resetsAt && Date.parse(resetsAt) > now ? resetsAt : null };
}

const sameDay = (a, b, timeZone) => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return f.format(a) === f.format(b);
};

/** "14:00", "Tue 01:30" (a 5-hour reset after midnight), "Monday 21 December" (a week or a month). */
export function formatReset(window, resetsAt, { language = "en", now = Date.now(), timeZone = systemTimeZone() } = {}) {
  const at = new Date(resetsAt);
  const locale = language || "en";
  try {
    if (window === "5h") {
      const time = { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) };
      return sameDay(at, new Date(now), timeZone)
        ? new Intl.DateTimeFormat(locale, time).format(at)
        : new Intl.DateTimeFormat(locale, { weekday: "short", ...time }).format(at);
    }
    return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", ...(timeZone ? { timeZone } : {}) }).format(at);
  } catch {
    return at.toISOString();
  }
}

/**
 * The words for a turn refused because the allowance is used up (translated with `t`, from
 * serverText). `refusal` from completeRefusal().
 */
export function allowanceSentence(refusal, { t = (key, params = {}) => Object.entries(params).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), key), language = "en", now = Date.now(), timeZone } = {}) {
  const window = ALLOWANCE_SENTENCES.usedUp[refusal?.window] ? refusal.window : "5h";
  const used = t(ALLOWANCE_SENTENCES.usedUp[window]);
  const back = refusal?.resetsAt
    ? window === "5h"
      ? t(ALLOWANCE_SENTENCES.backAt, { time: formatReset(window, refusal.resetsAt, { language, now, timeZone }) })
      : t(ALLOWANCE_SENTENCES.backOn, { day: formatReset(window, refusal.resetsAt, { language, now, timeZone }) })
    : t(ALLOWANCE_SENTENCES.backSoon);
  return `${used} ${back} ${t(ALLOWANCE_SENTENCES.whatToDo)}`;
}

/**
 * The words for a failed turn when AppMage Cloud refused it because the allowance is used up, in
 * the person's language, or null when the failure is something else. The window and its reset
 * time come from the refusal, else from the usage AppMageAccountService already has (cached).
 */
export async function allowanceFailureText(appServer, error, { now = Date.now() } = {}) {
  return allowanceTextFor(appServer, allowanceRefusal(error), { now });
}

/** allowanceFailureText() for a refusal already read ({ window, resetsAt }), or null. */
export async function allowanceTextFor(appServer, refusal, { now = Date.now() } = {}) {
  if (!refusal) return null;
  const account = await Promise.resolve(appServer?.getService?.("AppMageAccountService")).catch(() => null);
  const usage = (await Promise.resolve(account?.aiUsageStatus?.()).catch(() => null))?.value || null;
  const t = await serverText(appServer).catch(() => undefined);
  return allowanceSentence(completeRefusal(refusal, allowanceWindows(usage), now), { ...(t ? { t, language: t.language } : {}), now });
}

/** The ~80% notice's text for one window. */
export function nearLimitText(window, { t = (k, p = {}) => Object.entries(p).reduce((s, [k2, v]) => s.replaceAll(`{${k2}}`, String(v)), k), language = "en", now = Date.now(), timeZone } = {}) {
  const first = t(ALLOWANCE_SENTENCES.near[window.id], { percent: window.percent });
  if (!window.resetsAt) return first;
  const when = formatReset(window.id, window.resetsAt, { language, now, timeZone });
  return `${first} ${window.id === "5h" ? t(ALLOWANCE_SENTENCES.resetsAt, { time: when }) : t(ALLOWANCE_SENTENCES.resetsOn, { day: when })}`;
}

/**
 * One notification at about 80% of the window that runs out first, once per window period. A
 * period is the window's reset time when the portal gives one; without one (the monthly pool),
 * the mark is cleared once usage falls back under the threshold (the pool was reset), so the next
 * period tells again. Marks are kept in a small JSON file so a restart doesn't repeat the notice.
 */
export class AiAllowanceNotifier {
  /**
   * @param {{ file?: string|null, notify: (notification: object) => Promise<any>, text: () => Promise<Function>, now?: () => number, log?: any }} deps
   */
  constructor({ file = null, notify, text, now = Date.now, log = null } = {}) {
    this.file = file;
    this.notify = notify;
    this.text = text;
    this.now = now;
    this.log = log;
    this._marks = null;
    this._checking = null;
  }

  async _load() {
    if (this._marks) return this._marks;
    const saved = this.file ? await readJsonSafe(this.file, {}).catch(() => ({})) : {};
    this._marks = saved && typeof saved === "object" ? { ...saved } : {};
    return this._marks;
  }

  async _save() {
    if (!this.file) return;
    await writeJsonAtomic(this.file, this._marks).catch((error) => this.log?.warn?.("AI allowance notice marks not saved", { error: error?.message }));
  }

  /** After a usage read: tell once per period when a window passes the threshold. One check at a time. */
  check(usage) {
    if (this._checking) return this._checking;
    this._checking = this._check(usage).catch((error) => {
      this.log?.warn?.("AI allowance notice not shown", { error: error?.message });
      return null;
    }).finally(() => { this._checking = null; });
    return this._checking;
  }

  async _check(usage) {
    const windows = allowanceWindows(usage);
    if (!windows.length) return null;
    const marks = await this._load();
    let changed = false;
    // Back under the threshold (a new period): the window may tell again.
    for (const w of windows) {
      if (w.percent < NEAR_LIMIT_PERCENT && marks[w.id]) { delete marks[w.id]; changed = true; }
    }
    const near = nearestLimit(windows);
    const period = near ? (near.resetsAt || "open") : null;
    if (near && marks[near.id] !== period) {
      const t = await this.text();
      await this.notify({
        id: "appmage-cloud-ai-allowance",
        appName: t("AppMage Account"),
        appId: "org.appmage.Settings",
        category: "account",
        title: t(ALLOWANCE_SENTENCES.nearTitle),
        text: nearLimitText(near, { t, language: t.language || "en", now: this.now() }),
        actions: [
          { id: "view-usage", label: t(ALLOWANCE_SENTENCES.viewUsage), rpc: "AppMageAccountRpc.openAiUsage" },
          { id: "upgrade", label: t(ALLOWANCE_SENTENCES.upgrade), rpc: "AppMageAccountRpc.openPlan" },
        ],
      });
      marks[near.id] = period;
      changed = true;
      this.log?.info?.("AI allowance notice shown", { window: near.id, percent: near.percent });
    }
    if (changed) await this._save();
    return near;
  }
}
