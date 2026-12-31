// One gate for every background poller (First-Run Experience and Connectivity spec §2,
// rules 2-3). A poller asks the gate before each tick and skips it while the machine is offline
// ("unavailable" or "blocked"); when the one connectivity signal changes back to reachable the gate
// calls onOnline once, at once, so the poller runs now and resets any backoff. "unknown" is never
// offline: a machine whose state is not known yet keeps polling as before.
//
// Fed by PlatformCapabilityService (the in-process "connectivity-changed" event and one initial
// getConnectivity()). Without that service the state stays unknown and the gate never pauses anything.
//
// "Offline" is never final. While the gate holds an offline state, or still owes its poller the
// wake after one, it asks the signal itself for the real state about every 45 s
// (PlatformCapabilityService.recheckConnectivity: Root1 looks at link, route and DNS first, then
// probes). A missed event, a silent watcher or a stale state is therefore corrected within about a
// minute, for every user of the gate, with no timer or online check in the pollers themselves.
import { CONNECTIVITY_EVENT, NETWORK_CHANGED_EVENT, isOffline } from "../services/PlatformCapabilityService.js";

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

/**
 * A fault of our own code while a request was made or its answer read (a value that isn't there), not an answer and not a lost connection.
 * The same request fails the same way each time: a queue gives such an entry back to the person and goes on with the next one.
 */
export function isOwnFault(error) {
  return (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) && !Number.isInteger(Number(error.status ?? NaN)) && !isNetworkError(error);
}

/** An answer that isn't the account's: a Wi-Fi sign-in page or error page instead of data, or a certificate that isn't its own. Every other request would get the same. */
export function isForeignAnswer(error) {
  return error instanceof SyntaxError || error?.cause instanceof SyntaxError || /^(CERT_|ERR_TLS|ERR_SSL|DEPTH_ZERO_|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH)/u.test(String(error?.code || error?.cause?.code || ""));
}

/** So often a fault nobody knows is tried again, each time after a longer pause; then the person is told. */
export const UNKNOWN_FAULT_TRIES = 8;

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

/** How often a gate that says offline asks for the real state (jittered 85-115%). */
export const OFFLINE_RECHECK_MS = 45_000;
const RECHECK_DEADLINE_MS = 40_000;

export class OnlineGate {
  /**
   * @param {object} appServer the session app server (getEventManager, getService)
   * @param {{ onOnline?: Function, onOffline?: Function, onImproved?: Function, onNetworkChange?: Function, log?: object }} handlers
   *   onImproved: degraded -> available (our portal answers again), where onOnline does not run;
   *   onNetworkChange: another network or address while not offline. For a long-lived connection
   *   whose backoff grew on the state before.
   */
  constructor(appServer, { onOnline = null, onOffline = null, onImproved = null, onNetworkChange = null, log = null, recheckMs = OFFLINE_RECHECK_MS } = {}) {
    this.appServer = appServer;
    this.onOnline = onOnline;
    this.onOffline = onOffline;
    this.onImproved = onImproved;
    this.onNetworkChange = onNetworkChange;
    this.log = log;
    this.recheckMs = recheckMs;
    this.state = null;
    /** Settles when the first state is known (or can't be read); start() sets it. */
    this.ready = Promise.resolve();
    this._stopped = false;
    this._wakeOwed = false; // offline was seen and onOnline has not run since
    this._recheckTimer = null;
    this._listener = (connectivity) => this.accept(connectivity);
    this._networkListener = (change) => { if (!this.offline) this._call(this.onNetworkChange, change); };
    this._local = null;
  }

  /** Subscribes and reads the current state once; returns this. Never throws. */
  start() {
    if (this._local) return this;
    this._stopped = false;
    try {
      const local = this.appServer?.getEventManager?.()?.local;
      if (!local?.on) this.log?.error?.("OnlineGate: this host's app server has no event bus; connectivity changes are only seen by the re-check");
      else { local.on(CONNECTIVITY_EVENT, this._listener); local.on(NETWORK_CHANGED_EVENT, this._networkListener); this._local = local; }
    } catch {}
    this.ready = Promise.resolve()
      .then(() => this.appServer?.getService?.("PlatformCapabilityService"))
      .then((platform) => platform?.getConnectivity?.())
      .then((connectivity) => { if (!this.state && !this._stopped) this.accept(connectivity); })
      .catch(() => {});
    return this;
  }

  /**
   * Settles once the first real answer is in (anything but "unknown"), the signal can't be read, or
   * after ms. For a first attempt at boot, which would only fail on a resolver that isn't up yet.
   */
  async whenKnown(ms) {
    const known = new Promise((resolve) => { this._known = resolve; });
    if (this.state && this.state.state !== "unknown") return;
    const unreadable = this.ready.then(() => (this.state ? known : undefined));
    await withDeadline(Promise.race([known, unreadable]), ms, "first connectivity state").catch(() => {});
  }

  stop() {
    this._known?.();
    this._local?.off?.(CONNECTIVITY_EVENT, this._listener);
    this._local?.off?.(NETWORK_CHANGED_EVENT, this._networkListener);
    this._local = null;
    this._stopped = true;
    clearTimeout(this._recheckTimer);
    this._recheckTimer = null;
  }

  /**
   * Ask the signal for the real state now and take the answer, also when no event came with it.
   * Returns the state. Never throws and always ends (the read has a deadline).
   */
  async recheck() {
    const before = this.stateName;
    try {
      const platform = await this.appServer?.getService?.("PlatformCapabilityService");
      const read = platform?.recheckConnectivity ? platform.recheckConnectivity() : platform?.getConnectivity?.();
      const connectivity = await withDeadline(Promise.resolve(read), RECHECK_DEADLINE_MS, "connectivity recheck");
      if (this._stopped) return this.state;
      this.accept(connectivity);
      // Checked twice and still not known: unknown is not offline, so the poller goes on.
      if (this._wakeOwed && before === "unknown" && this.stateName === "unknown") this._wake(this.state);
    } catch (error) {
      this.log?.debug?.("Connectivity recheck failed", { error: error?.message });
    }
    return this.state;
  }

  _armRecheck() {
    if (this._stopped || !this._wakeOwed || this._recheckTimer) return;
    const timer = setTimeout(async () => {
      await this.recheck();
      if (this._recheckTimer === timer) this._recheckTimer = null;
      this._armRecheck();
    }, Math.round(this.recheckMs * (0.85 + Math.random() * 0.3)));
    timer.unref?.();
    this._recheckTimer = timer;
  }

  _wake(connectivity) {
    this._wakeOwed = false;
    clearTimeout(this._recheckTimer);
    this._recheckTimer = null;
    this._call(this.onOnline, connectivity);
  }

  /** True only while the signal says "no internet" or "sign in to this network". */
  get offline() { return isOffline(this.state); }

  /** The state for reports: available | degraded | blocked | unavailable | unknown. */
  get stateName() { return this.state?.state || "unknown"; }

  accept(connectivity) {
    if (!connectivity || typeof connectivity.state !== "string") return;
    const previous = this.state;
    this.state = connectivity;
    if (connectivity.state !== "unknown") this._known?.();
    const wasReachable = previous && (previous.state === "available" || previous.state === "degraded");
    if (isOffline(connectivity)) {
      this._wakeOwed = true;
      this._armRecheck();
      if (!isOffline(previous)) this._call(this.onOffline, connectivity);
      return;
    }
    // Wake once on the change to reachable: from offline, or from a first "unknown" (a boot whose
    // first attempts failed before the probe answered). Not on degraded <-> available flips.
    if (previous && !wasReachable && connectivity.state !== "unknown") this._wake(connectivity);
    else if (previous?.state === "degraded" && connectivity.state === "available") this._call(this.onImproved, connectivity);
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
