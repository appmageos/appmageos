// Session end: what is still busy when the person logs out, restarts or shuts down.
//
// Any app or service registers a busy *activity*: { id, app, label, kind, policy, etaAt? }.
//   kind   - "resumes"    pauses and resumes later (an Assistant job)
//            "interrupts" is cut off (a download, a render, a recording)
//            "unsaved"    unsaved work
//   policy - what happens to it at the end: "resume" (after the next login), "save" (its owner
//            saves state first) or "lost".
// Activities are released when done. One registered over the session transport is bound to its
// connection and goes when that connection closes (the owner died); one may also carry a lease
// (ttlMs) that it renews, and expires when it stops renewing. Nothing here polls: one timer
// tracks the next lease expiry.
//
// An unsaved activity may be reviewable (review: true): its window can save it when the person
// chooses that in the one session-end dialog (SessionEndService, "Save").
// An installed app's window (openWindow: true) is only named there, so an app can never hold up a
// restart.
//
// EndScheduler holds "when these finish": the logout / restart / shutdown happens once every
// activity it waits for is released (or a deadline passes). New activities do not delay it,
// except unsaved work, which makes it ask again instead of firing; it gives a notice before it
// fires, and an activity that failed counts as finished but is named in that notice.

import { childInput } from "../../../../user-session-server/src/runtime-kit/ChildInput.js";
import { isPersonUid } from "../helpers/person-uid.js";
export const KINDS = Object.freeze(["resumes", "interrupts", "unsaved"]);
export const POLICIES = Object.freeze(["resume", "save", "lost"]);
export const ACTIONS = Object.freeze(["logout", "reboot", "poweroff"]);
export const DEFAULT_POLICY = Object.freeze({ resumes: "resume", interrupts: "lost", unsaved: "lost" });

const ID = /^[A-Za-z0-9][A-Za-z0-9:._@/-]{0,159}$/u;
const APP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_ACTIVITIES = 500;
const MAX_TTL_MS = 24 * 3600 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export function normalizeAction(action) {
  const value = String(action || "").toLowerCase();
  if (value === "shutdown" || value === "power-off" || value === "power_off") return "poweroff";
  if (value === "restart") return "reboot";
  if (value === "log-out" || value === "signout") return "logout";
  return ACTIONS.includes(value) ? value : null;
}

const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_PARAMS" });

export class ActivityRegistry {
  /** @param {{ now?: () => number, setTimer?: Function, clearTimer?: Function }} options */
  constructor({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.items = new Map(); // id -> activity
    this.listeners = new Set();
    this.timer = null;
    this.seq = 0;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _emit(event) { for (const fn of this.listeners) { try { fn(event); } catch { /* a listener never breaks the registry */ } } }

  /** Registers (or, with the same id, replaces) an activity. Returns the stored copy. */
  register(input = {}, { owner = null } = {}) {
    const kind = KINDS.includes(input.kind) ? input.kind : null;
    if (!kind) throw invalid(`An activity needs a kind (${KINDS.join(", ")}).`);
    const app = String(input.app || "");
    if (!APP.test(app)) throw invalid("An activity needs the app it belongs to.");
    const label = String(input.label || "").replace(/\s+/gu, " ").trim().slice(0, 160);
    if (!label) throw invalid("An activity needs a one-line label.");
    const id = input.id === undefined || input.id === null ? `${app}:${++this.seq}:${this.now().toString(36)}` : String(input.id);
    if (!ID.test(id)) throw invalid("An activity id is 1-160 letters, digits or : . _ @ / -.");
    const policy = POLICIES.includes(input.policy) ? input.policy : DEFAULT_POLICY[kind];
    const ttlMs = input.ttlMs === undefined || input.ttlMs === null ? null : Math.max(1000, Math.min(MAX_TTL_MS, Math.round(Number(input.ttlMs) || 0)));
    const existing = this.items.get(id);
    if (!existing && this.items.size >= MAX_ACTIVITIES) throw Object.assign(new Error("Too many activities are registered."), { code: "LIMIT_EXCEEDED" });
    if (existing?.owner && owner && existing.owner !== owner) throw Object.assign(new Error("That activity belongs to another connection."), { code: "FORBIDDEN" });
    const activity = {
      id, app, label, kind, policy,
      etaAt: this._eta(input),
      review: kind === "unsaved" && input.review === true,
      ...(kind === "unsaved" && input.openWindow === true ? { openWindow: true } : {}),
      ttlMs,
      expiresAt: ttlMs ? this.now() + ttlMs : null,
      owner: owner || existing?.owner || null,
      startedAt: existing?.startedAt || this.now(),
    };
    this.items.set(id, activity);
    this._rearm();
    this._emit({ type: existing ? "updated" : "registered", activity: this.view(activity) });
    return this.view(activity);
  }

  /** Label, ETA or kind changes, and renews the lease. */
  update(id, patch = {}, { owner = null } = {}) {
    const current = this._owned(id, owner);
    return this.register({ ...current, ...patch, id: current.id, app: current.app, ttlMs: patch.ttlMs ?? current.ttlMs }, { owner: current.owner });
  }

  /** Done (or failed). Returns false when it was not registered. */
  release(id, { outcome = "done", owner = null } = {}) {
    const current = this.items.get(String(id));
    if (!current) return false;
    if (owner && current.owner && current.owner !== owner) throw Object.assign(new Error("That activity belongs to another connection."), { code: "FORBIDDEN" });
    this.items.delete(current.id);
    this._rearm();
    this._emit({ type: "released", outcome: outcome === "failed" ? "failed" : "done", activity: this.view(current) });
    return true;
  }

  /** The connection that registered these closed: its process is gone. */
  releaseOwner(owner) {
    if (!owner) return 0;
    let count = 0;
    for (const activity of [...this.items.values()]) {
      if (activity.owner !== owner) continue;
      this.items.delete(activity.id);
      count += 1;
      this._emit({ type: "released", outcome: "expired", activity: this.view(activity) });
    }
    if (count) this._rearm();
    return count;
  }

  get(id) { const a = this.items.get(String(id)); return a ? this.view(a) : null; }
  has(id) { return this.items.has(String(id)); }
  size() { return this.items.size; }
  list() { return [...this.items.values()].map((a) => this.view(a)); }

  /** Grouped by app, for the dialog: [{ app, activities: [...] }]. */
  groups(activities = this.list()) {
    const byApp = new Map();
    for (const activity of activities) {
      if (!byApp.has(activity.app)) byApp.set(activity.app, []);
      byApp.get(activity.app).push(activity);
    }
    return [...byApp.entries()].map(([app, list]) => ({ app, activities: list }));
  }

  view(activity) {
    const { owner, expiresAt, ...rest } = activity;
    return { ...rest };
  }

  _owned(id, owner) {
    const current = this.items.get(String(id));
    if (!current) throw Object.assign(new Error(`No activity "${id}".`), { code: "NOT_FOUND" });
    if (owner && current.owner && current.owner !== owner) throw Object.assign(new Error("That activity belongs to another connection."), { code: "FORBIDDEN" });
    return current;
  }

  _eta(input) {
    if (input.etaAt !== undefined && input.etaAt !== null) {
      const at = typeof input.etaAt === "number" ? input.etaAt : Date.parse(input.etaAt);
      return Number.isFinite(at) ? at : null;
    }
    if (input.etaMs !== undefined && input.etaMs !== null && Number.isFinite(Number(input.etaMs))) return this.now() + Math.max(0, Number(input.etaMs));
    return null;
  }

  _rearm() {
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
    let next = Infinity;
    for (const activity of this.items.values()) if (activity.expiresAt && activity.expiresAt < next) next = activity.expiresAt;
    if (next === Infinity) return;
    this.timer = this.setTimer(() => { this.timer = null; this._expire(); }, Math.max(0, Math.min(MAX_TIMER_MS, next - this.now())));
    this.timer?.unref?.();
  }

  _expire() {
    const now = this.now();
    for (const activity of [...this.items.values()]) {
      if (!activity.expiresAt || activity.expiresAt > now) continue;
      this.items.delete(activity.id);
      this._emit({ type: "released", outcome: "expired", activity: this.view(activity) });
    }
    this._rearm();
  }
}

export const PRE_FIRE_MS = 60_000;
// After a session-runtime restart, resumed jobs re-register under the same ids; a schedule
// waits this long before it counts a missing activity as finished.
export const SETTLE_MS = 30_000;
const MAX_DEADLINE_MS = 7 * 24 * 3600 * 1000;

/**
 * "When these finish". States: waiting -> notice (60 s countdown) -> fire, or -> asking (unsaved
 * work: the person decides again). Persisted through `save`/`load` so it survives a restart.
 */
export class EndScheduler {
  /**
   * @param {{ registry: ActivityRegistry, now?: () => number, setTimer?: Function, clearTimer?: Function,
   *           save?: (schedule: object|null) => Promise<void>,
   *           onState?: (schedule: object|null, event: object) => void,
   *           fire?: (schedule: object) => Promise<unknown>, ask?: (schedule: object, unsaved: object[]) => void }} options
   */
  constructor({ registry, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, save = async () => {}, onState = () => {}, fire = async () => {}, ask = () => {}, preFireMs = PRE_FIRE_MS, settleMs = SETTLE_MS } = {}) {
    this.registry = registry;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.save = save;
    this.onState = onState;
    this.fire = fire;
    this.ask = ask;
    this.preFireMs = preFireMs;
    this.settleMs = settleMs;
    this.schedule = null;
    this.timer = null;
    registry.onChange((event) => this._activityChanged(event));
  }

  current() { return this.schedule ? structuredClone(this.schedule) : null; }

  /** Schedules `action` after every listed activity (default: all registered now, except open
   * documents: those do not finish by themselves, the person is asked when the time comes). */
  async set(action, { waitFor = null, deadlineAt = null, deadlineMs = null, origin = "desktop" } = {}) {
    const normalized = normalizeAction(action);
    if (!normalized) throw invalid(`The action is one of ${ACTIONS.join(", ")}.`);
    const ids = (Array.isArray(waitFor) ? waitFor.map(String) : this.registry.list().filter((a) => !a.review && !a.openWindow).map((a) => a.id)).filter((id) => this.registry.has(id));
    let deadline = null;
    if (deadlineMs !== null && deadlineMs !== undefined) deadline = this.now() + Math.max(60_000, Math.min(MAX_DEADLINE_MS, Number(deadlineMs) || 0));
    else if (deadlineAt) {
      const at = typeof deadlineAt === "number" ? deadlineAt : Date.parse(deadlineAt);
      if (!Number.isFinite(at)) throw invalid("The deadline is not a time.");
      deadline = Math.max(this.now() + 60_000, Math.min(this.now() + MAX_DEADLINE_MS, at));
    }
    this._clearTimer();
    this.schedule = {
      id: `end-${this.now().toString(36)}`,
      action: normalized,
      origin: String(origin || "desktop").slice(0, 40),
      createdAt: this.now(),
      deadlineAt: deadline,
      waitFor: ids.map((id) => { const a = this.registry.get(id); return { id, app: a.app, label: a.label }; }),
      failed: [],
      state: "waiting",
      fireAt: null,
      settleUntil: null,
    };
    await this._persist({ type: "scheduled" });
    await this._evaluate();
    return this.current();
  }

  /** Cancels it (the person's Cancel, or the Assistant's). */
  async cancel(reason = "cancelled") {
    if (!this.schedule) return false;
    const previous = this.schedule;
    this._clearTimer();
    this.schedule = null;
    await this._persist({ type: "cancelled", reason, previous });
    return true;
  }

  /** After a restart: picks up a stored schedule; missing activities get SETTLE_MS to come back. */
  async restore(stored) {
    if (!stored || !normalizeAction(stored.action) || !Array.isArray(stored.waitFor)) return null;
    this.schedule = { ...stored, failed: Array.isArray(stored.failed) ? stored.failed : [] };
    // A countdown or a question cut off by the restart starts over from waiting.
    if (this.schedule.state !== "waiting") { this.schedule.state = "waiting"; this.schedule.fireAt = null; }
    this.schedule.settleUntil = this.now() + this.settleMs;
    await this._persist({ type: "restored" });
    this._arm(this.schedule.settleUntil);
    return this.current();
  }

  /** What is still being waited for. */
  remaining() {
    if (!this.schedule) return [];
    return this.schedule.waitFor.filter((w) => this.registry.has(w.id));
  }

  _activityChanged(event) {
    if (!this.schedule) return;
    if (event.type === "released" && event.outcome === "failed" && this.schedule.waitFor.some((w) => w.id === event.activity.id)) {
      this.schedule.failed.push({ id: event.activity.id, app: event.activity.app, label: event.activity.label });
    }
    if (event.type === "released" || (event.type === "registered" && event.activity.kind === "unsaved")) {
      this._evaluate().catch(() => {});
    }
  }

  async _evaluate() {
    const s = this.schedule;
    if (!s || s.state === "asking") return;
    const now = this.now();
    if (s.state === "notice") {
      // Unsaved work that turned up during the countdown stops it.
      if (this._unsaved().length) await this._ask();
      return;
    }
    if (s.settleUntil && now < s.settleUntil) { this._arm(s.settleUntil); return; }
    const deadlinePassed = s.deadlineAt !== null && now >= s.deadlineAt;
    if (this.remaining().length && !deadlinePassed) {
      this._arm(s.deadlineAt);
      await this._persist({ type: "progress" });
      return;
    }
    if (this._unsaved().length) { await this._ask(); return; }
    s.state = "notice";
    s.fireAt = now + this.preFireMs;
    s.deadlineReached = deadlinePassed && this.remaining().length > 0;
    await this._persist({ type: "notice" });
    this._arm(s.fireAt, () => this._fire());
  }

  async _ask() {
    const s = this.schedule;
    this._clearTimer();
    s.state = "asking";
    s.fireAt = null;
    await this._persist({ type: "asking" });
    try { this.ask(this.current(), this._unsaved()); } catch { /* the question is best effort; the schedule stays */ }
  }

  async _fire() {
    const s = this.schedule;
    if (!s || s.state !== "notice") return;
    if (this._unsaved().length) { await this._ask(); return; }
    this.schedule = null;
    this._clearTimer();
    await this._persist({ type: "fired", previous: s });
    await this.fire(s);
  }

  _unsaved() { return this.registry.list().filter((a) => a.kind === "unsaved"); }

  _arm(at, fn = () => this._evaluate()) {
    this._clearTimer();
    if (at === null || at === undefined) return;
    this.timer = this.setTimer(() => { this.timer = null; Promise.resolve(fn()).catch(() => {}); }, Math.max(0, Math.min(MAX_TIMER_MS, at - this.now())));
    this.timer?.unref?.();
  }

  _clearTimer() { if (this.timer) { this.clearTimer(this.timer); this.timer = null; } }

  async _persist(event) {
    try { await this.save(this.current()); } catch { /* the in-memory schedule still runs */ }
    try { this.onState(this.current(), event); } catch { /* a listener never breaks the schedule */ }
  }
}

/** The name on our own shutdown locks. A program can take a lock with any name: the holder's account decides too. */
const LOCK_WHO = "AppMageOS";

/**
 * Whether another person's session holds our lock against a shutdown (ShutdownInhibitor): something of theirs is
 * unsaved or still going on. `locks` is logind's ListInhibitors; a lock that can't be read counts as one. The lock
 * goes with the program that holds it, so a crashed session warns of nothing.
 */
export function othersHaveWork(locks, uid) {
  if (!Array.isArray(locks)) return true;
  return locks.some((lock) => {
    if (!Array.isArray(lock) || typeof lock[0] !== "string" || !Number.isInteger(Number(lock[4] ?? NaN))) return true;
    const [what, who, , , holder] = lock;
    return who === LOCK_WHO && what.split(":").includes("shutdown") && isPersonUid(holder) && Number(holder) !== uid;
  });
}

/**
 * A logind "delay" inhibitor for shutdowns that do not come from our UI (power button,
 * `systemctl poweroff`, another tool): held only while activities exist, so logind waits at
 * most InhibitDelayMaxSec (15 s here) for us to save and notify. Never a "block" lock.
 * `spawn` starts `systemd-inhibit --mode=delay ... -- <waits on stdin>`; the lock is held as long
 * as that child lives, and the child exits on its own when this process dies (stdin closes).
 */
export class ShutdownInhibitor {
  constructor({ spawn, log = null } = {}) {
    this.spawn = spawn;
    this.log = log;
    this.child = null;
    this.failed = false;
  }

  held() { return Boolean(this.child); }

  /** The work that was refused a lock is over: the next one asks again, once. */
  allowRetry() { this.failed = false; }

  take(why = "Saving work before shutdown") {
    if (this.child || this.failed || typeof this.spawn !== "function") return this.held();
    try {
      const child = this.spawn(["systemd-inhibit", "--no-ask-password", "--what=shutdown", "--mode=delay", `--who=${LOCK_WHO}`, `--why=${String(why).slice(0, 120)}`, "--", "sh", "-c", "read _"]);
      this.child = child;
      child?.on?.("exit", (code) => {
        if (this.child === child) this.child = null;
        // Refused (for example no polkit right in a remote session): don't retry in a loop.
        if (code && code !== 0 && code !== 143) { this.failed = true; this.log?.warn?.("SessionEnd: shutdown delay inhibitor refused", { code }); }
      });
      child?.on?.("error", (error) => { if (this.child === child) this.child = null; this.failed = true; this.log?.warn?.("SessionEnd: shutdown delay inhibitor failed", { error: error?.message }); });
    } catch (error) {
      this.failed = true;
      this.log?.warn?.("SessionEnd: shutdown delay inhibitor failed", { error: error?.message });
    }
    return this.held();
  }

  release() {
    const child = this.child;
    if (!child) return false;
    this.child = null;
    try { childInput(child)?.end?.(); } catch { /* already closed */ }
    try { child.kill?.("SIGTERM"); } catch { /* already gone */ }
    return true;
  }
}
