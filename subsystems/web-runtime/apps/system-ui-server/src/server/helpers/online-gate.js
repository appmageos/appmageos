// One gate for every background poller (First-Run Experience and Connectivity spec §2,
// rules 2-3). A poller asks the gate before each tick and skips it while the machine is offline
// ("unavailable" or "blocked"); when the one connectivity signal changes back to reachable the gate
// calls onOnline once, at once, so the poller runs now and resets any backoff. "unknown" is never
// offline: a machine whose state is not known yet keeps polling as before.
//
// Fed by PlatformCapabilityService (the in-process "connectivity-changed" event and one initial
// getConnectivity()). Without that service (the machine agent's own small app server, tests) the
// state stays unknown and the gate never pauses anything.
import { CONNECTIVITY_EVENT, isOffline } from "../services/PlatformCapabilityService.js";

export { isOffline };

/** A network error from fetch/undici/ws (no answer at all), as opposed to an answer we rejected. */
export function isNetworkError(error) {
  if (!error) return false;
  const name = String(error.name || "");
  if (name === "AbortError" || name === "TimeoutError") return true;
  const code = String(error.code || error.cause?.code || "");
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_\w+|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)$/u.test(code)) return true;
  return /fetch failed|network|socket hang up|Unable to connect/iu.test(String(error.message || ""));
}

/** Exponential backoff with a ceiling: base * 2^attempt, at most maxMs. */
export function backoffMs(attempt, { baseMs = 3000, maxMs = 5 * 60_000 } = {}) {
  const n = Math.max(0, Math.min(30, Number(attempt) || 0));
  return Math.min(maxMs, baseMs * 2 ** n);
}

/** Rejects with a TimeoutError when the promise has not settled within ms (rule 3: every request has a deadline). */
export function withDeadline(promise, ms, what = "request") {
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out`), { name: "TimeoutError", code: "TIMEOUT" })), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export class OnlineGate {
  /**
   * @param {object} appServer the session app server (getEventManager, getService)
   * @param {{ onOnline?: Function, onOffline?: Function, log?: object }} handlers
   */
  constructor(appServer, { onOnline = null, onOffline = null, log = null } = {}) {
    this.appServer = appServer;
    this.onOnline = onOnline;
    this.onOffline = onOffline;
    this.log = log;
    this.state = null;
    this._listener = (connectivity) => this.accept(connectivity);
    this._local = null;
  }

  /** Subscribes and reads the current state once; returns this. Never throws. */
  start() {
    if (this._local) return this;
    try {
      const local = this.appServer?.getEventManager?.()?.local;
      if (local?.on) { local.on(CONNECTIVITY_EVENT, this._listener); this._local = local; }
    } catch {}
    Promise.resolve()
      .then(() => this.appServer?.getService?.("PlatformCapabilityService"))
      .then((platform) => platform?.getConnectivity?.())
      .then((connectivity) => { if (!this.state) this.accept(connectivity); })
      .catch(() => {});
    return this;
  }

  stop() {
    this._local?.off?.(CONNECTIVITY_EVENT, this._listener);
    this._local = null;
  }

  /** True only while the signal says "no internet" or "sign in to this network". */
  get offline() { return isOffline(this.state); }

  /** The state for reports: available | degraded | blocked | unavailable | unknown. */
  get stateName() { return this.state?.state || "unknown"; }

  accept(connectivity) {
    if (!connectivity || typeof connectivity.state !== "string") return;
    const previous = this.state;
    this.state = connectivity;
    const wasReachable = previous && (previous.state === "available" || previous.state === "degraded");
    if (isOffline(connectivity)) {
      if (!isOffline(previous)) this._call(this.onOffline, connectivity);
      return;
    }
    // Wake once on the change to reachable: from offline, or from a first "unknown" (a boot whose
    // first attempts failed before the probe answered). Not on degraded <-> available flips.
    if (previous && !wasReachable && connectivity.state !== "unknown") this._call(this.onOnline, connectivity);
  }

  _call(fn, connectivity) {
    if (typeof fn !== "function") return;
    try {
      const result = fn(connectivity);
      result?.catch?.((error) => this.log?.debug?.("Connectivity handler failed", { error: error?.message }));
    } catch (error) {
      this.log?.debug?.("Connectivity handler failed", { error: error?.message });
    }
  }
}
