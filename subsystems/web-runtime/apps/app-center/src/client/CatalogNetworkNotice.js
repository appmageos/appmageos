// What App Center tells the person about the network, and when it refreshes by itself (
// First-Run Experience and Connectivity spec §2 and §4).
//
// Inputs are the one connectivity signal (this.onConnectivity on the window) and what the last
// catalog read answered (AppCenterRpc.browse: `problem` offline | network-sign-in |
// portal-unreachable, `savedCopy`) and the availability resolver's answer for network.internet.
// Output is one sentence (a translation key) with its next step, a note when the rows are a saved
// copy, the reason network actions are off, and the refresh schedule:
//   - offline or network sign-in: no retries; refresh once, at once, when the signal is back;
//   - the service not answering while online: retry with backoff (30 s doubling to 5 min);
//   - a good answer: nothing scheduled.
import { isOffline } from "@appmage/app-sdk/component";

export const CATALOG_NOTICE_WORDS = Object.freeze({
  offline: "You're offline. App Center will refresh when you're back online.",
  "network-sign-in": "This network needs you to sign in first. App Center will refresh once you're signed in.",
  "portal-unreachable": "App Center can't reach the AppMage service right now. It will try again by itself.",
  savedCopy: "Showing a saved copy. It may be out of date.",
});

// Offline and network sign-in take their next step from the availability resolver's answer for
// network.internet (AvailabilityRpc.check: Open Wi-Fi settings, or Sign in to this network); a
// service that did not answer offers Try again.
export const RETRY_ACTION = Object.freeze({ kind: "retry", label: "Try again" });

const offlineKind = (connectivity) => (connectivity?.state === "blocked" ? "network-sign-in" : "offline");

/**
 * The notice for this moment, or null when there is nothing to say.
 * @returns {{ kind: string, words: string, note: string|null, action: object|null } | null}
 */
export function catalogNotice({ connectivity = null, problem = null, savedCopy = false, networkAnswer = null } = {}) {
  const note = savedCopy ? CATALOG_NOTICE_WORDS.savedCopy : null;
  // The live signal wins over an older answer: a catalog read that failed while offline says
  // "offline" even when the server noticed it a moment earlier or later.
  // An "offline" answer while the signal already says reachable again is old: the refresh on
  // reconnect replaces it, so nothing is said meanwhile.
  const known = connectivity && connectivity.state !== "unknown";
  let kind = null;
  if (isOffline(connectivity)) kind = offlineKind(connectivity);
  else if (problem === "portal-unreachable") kind = problem;
  else if ((problem === "offline" || problem === "network-sign-in") && !known) kind = problem;
  if (kind) {
    const action = kind === "portal-unreachable" ? RETRY_ACTION : (networkAnswer?.available === false && networkAnswer.action) || null;
    return { kind, words: CATALOG_NOTICE_WORDS[kind], note, action };
  }
  return savedCopy ? { kind: "saved-copy", words: CATALOG_NOTICE_WORDS.savedCopy, note: null, action: null } : null;
}

/** Nothing could be listed and no network problem explains it: a plain sentence and Try again. */
export const SOURCES_FAILED = Object.freeze({ kind: "sources", words: "App Center couldn't load its app sources. Try again.", note: null, action: RETRY_ACTION });

/**
 * What to show when a catalog read failed or listed nothing: always a network notice or the plain
 * sources sentence, never the provider's raw message (that stays in the log).
 * `tone` is "notice" for a network condition (neutral, never red: it is not a fault of the app)
 * and "error" only for the plain sources failure.
 */
export function catalogFailure({ connectivity = null, problem = null, savedCopy = false, networkAnswer = null } = {}) {
  const notice = catalogNotice({ connectivity, problem, savedCopy, networkAnswer });
  if (notice && notice.kind !== "saved-copy") return { ...notice, tone: "notice" };
  return { ...SOURCES_FAILED, tone: "error" };
}

/**
 * The first connectivity answer, with a deadline (spec §2: every wait has one). App Center keeps its
 * neutral loading state until this resolves, so a failed read is never worded (or coloured as an
 * error) before the signal can say it is "offline". Resolves true when the signal arrived, false on
 * the deadline; never rejects.
 */
export class FirstSignal {
  constructor({ deadlineMs = 2_500, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) } = {}) {
    this.deadlineMs = deadlineMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.known = false;
    this.promise = new Promise((resolve) => { this.resolve = resolve; });
  }

  /** The signal (and the resolver's answer for it) arrived. */
  arrived() {
    if (this.known) return;
    this.known = true;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.resolve(true);
  }

  /** Waits for the first answer, at most deadlineMs from the first call. */
  wait() {
    if (this.known) return Promise.resolve(true);
    if (this.timer === undefined) this.timer = this.setTimer(() => { this.known = true; this.resolve(false); }, this.deadlineMs);
    return this.promise;
  }

  stop() { this.arrived(); }
}

/**
 * The problem code of a catalog read that failed with AppCenterService's CATALOG_UNREACHABLE (its
 * message is one of the sentences above), or null for any other error.
 */
export function problemFromError(error) {
  if (error?.code !== "CATALOG_UNREACHABLE") return null;
  const match = Object.entries(CATALOG_NOTICE_WORDS).find(([key, words]) => key !== "savedCopy" && words === error.message);
  return match ? match[0] : "portal-unreachable";
}

/**
 * Why Install and Update (they download) are off now, from the resolver's answer for
 * network.internet, or null when they may run. Remove and Open never need it.
 */
export function networkActionBlock(networkAnswer) {
  return networkAnswer && networkAnswer.available === false ? (networkAnswer.words || null) : null;
}

/** 30 s, 60 s, 120 s, 240 s, then 5 min: a service that is down is asked again, never in a tight loop. */
export function retryDelayMs(attempt, { baseMs = 30_000, maxMs = 5 * 60_000 } = {}) {
  const n = Math.max(0, Math.min(20, Number(attempt) || 0));
  return Math.min(maxMs, baseMs * 2 ** n);
}

/** Decides when App Center reads its catalog again by itself. */
export class CatalogRefreshSchedule {
  /**
   * @param {{ refresh: Function, setTimer?: Function, clearTimer?: Function }} options
   */
  constructor({ refresh, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) } = {}) {
    this.refresh = refresh;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.connectivity = null;
    this.problem = null;
    this.attempt = 0;
    this.timer = null;
    this.stopped = false;
  }

  get offline() { return isOffline(this.connectivity); }

  /** Every connectivity change. Back from offline or a sign-in page: refresh once, now. */
  connectivityChanged(connectivity) {
    const wasOffline = isOffline(this.connectivity);
    this.connectivity = connectivity || null;
    if (this.stopped) return;
    if (this.offline) { this._clear(); return; }
    if (connectivity?.state === "unknown") return;
    if (wasOffline || this.problem) {
      this.attempt = 0;
      this._clear();
      this._run();
    }
  }

  /** What the last catalog read answered. */
  catalogRead({ problem = null } = {}) {
    this.problem = problem || null;
    this._clear();
    if (this.stopped || !this.problem) { if (!this.problem) this.attempt = 0; return; }
    // Offline and sign-in wait for the signal; only a service that did not answer is retried.
    if (this.problem !== "portal-unreachable" || this.offline) return;
    const delay = retryDelayMs(this.attempt++);
    this.timer = this.setTimer(() => { this.timer = null; this._run(); }, delay);
  }

  stop() {
    this.stopped = true;
    this._clear();
  }

  _clear() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  _run() {
    if (this.stopped || this.offline) return;
    try {
      const result = this.refresh?.();
      result?.catch?.(() => {});
    } catch {}
  }
}
