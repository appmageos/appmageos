import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import readline from "readline";

const run = promisify(execFile);
const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";

export function validPlatformState(value) {
  return value && value.schemaVersion === 1 && Number.isSafeInteger(value.generation) &&
    value.generation >= 0 && value.operational && typeof value.operational === "object";
}

// The one connectivity signal (First-Run Experience spec §2). Root1's probe owns it; this
// service relays it to the session as getConnectivity() and one "connectivity-changed" event, on
// the session socket for clients and on the in-process event bus for services. "unknown" is never
// offline: only "unavailable" (no internet) and "blocked" (a network sign-in page) are.
export const CONNECTIVITY_EVENT = "connectivity-changed";
// In-process only: this computer came onto another network (new Wi-Fi, new address), also when the
// connectivity state is the same before and after. OnlineGate's onNetworkChange carries it.
export const NETWORK_CHANGED_EVENT = "network-changed";
/** In-process: the state of a Root1 fact changed (a Wi-Fi adapter was plugged in). */
export const LEAVES_CHANGED_EVENT = "platform-leaves-changed";
const leafStates = (state) => JSON.stringify(Object.entries(state?.operational || {}).map(([id, leaf]) => [id, leaf?.state]).sort());
export const CONNECTIVITY_STATES = Object.freeze(["available", "degraded", "blocked", "unavailable", "unknown"]);
export const UNKNOWN_CONNECTIVITY = Object.freeze({ state: "unknown", reason: "not-known", captivePortalUrl: null, clockSuspect: false, since: 0, generation: 0 });
const WAIT_MAX_MS = 8000;
const WATCH_RESTART_MS = [2000, 5000, 15_000, 60_000];
// recheckConnectivity(): Root1 probes at most every 10 s, and one probe takes at most about 11 s.
const ROOT1_PROBE_MIN_AGE_MS = 10_000;
const RECHECK_WAIT_MS = 12_000;
const RECHECK_POLL_MS = 1000;

/** True only for a definite "no internet" or "sign in to this network". */
export function isOffline(connectivity) {
  return connectivity?.state === "unavailable" || connectivity?.state === "blocked";
}

/** The contract shape from Root1's payload, or null when it is not one. */
export function normalizeConnectivity(value) {
  if (!value || typeof value !== "object" || !CONNECTIVITY_STATES.includes(value.state)) return null;
  const url = typeof value.captivePortalUrl === "string" && /^https?:\/\//u.test(value.captivePortalUrl) ? value.captivePortalUrl.slice(0, 2048) : null;
  return {
    state: value.state,
    reason: typeof value.reason === "string" && value.reason ? value.reason : "unknown",
    captivePortalUrl: value.state === "blocked" ? url : null,
    clockSuspect: value.clockSuspect === true,
    since: Number.isFinite(value.since) ? value.since : 0,
    generation: Number.isSafeInteger(value.generation) && value.generation >= 0 ? value.generation : 0,
  };
}

const sameConnectivity = (a, b) => Boolean(a && b) && a.state === b.state && a.reason === b.reason &&
  a.captivePortalUrl === b.captivePortalUrl && a.clockSuspect === b.clockSuspect && a.generation === b.generation;

/**
 * The event bus of the host this runs in, the same one OnlineGate listens on, or null. Every host (a
 * session, the machine agent) has getEventManager(); `eventManager` and `io` exist only in a session,
 * so nothing here may send through those.
 */
export function connectivityBus(appServer) {
  const events = appServer?.getEventManager?.();
  return typeof events?.emit === "function" && typeof events.local?.on === "function" ? events : null;
}

export default class PlatformCapabilityService extends BaseService {
  async initialize() {
    // Without a bus every service here would keep its first connectivity state for good: say so at
    // start instead of leaving, for example, a control channel offline until the next reboot.
    if (!connectivityBus(this.appServer)) {
      const message = "PlatformCapabilityService: this host's app server has no event bus (getEventManager() with emit and local); connectivity changes would reach nobody";
      this.log.error(message);
      throw new Error(message);
    }
    this.lastState = null;
    this.connectivityState = null;
    this._restarts = 0;
    this._destroyed = false;
    this._watch();
  }

  _watch() {
    try {
      const watcher = spawn(ROOTCTL, ["platform-watch"], { stdio: ["ignore", "pipe", "ignore"] });
      this.watcher = watcher;
      // A watcher that could not start gives "error" and no "exit": start it again all the same.
      watcher.on("error", () => { if (this.watcher === watcher) this.watcher = null; this._scheduleRewatch(); });
      if (watcher.stdout) {
        this.lines = readline.createInterface({ input: watcher.stdout });
        // A watcher's first line is Root1's state now, whatever its generation or clock says: Root1
        // may have restarted (generations from 0) or the clock may have been set back since.
        let first = true;
        this.lines.on("line", line => {
          try { const state = JSON.parse(line); if (this._acceptState(state, { current: first })) first = false; } catch {}
        });
      }
      watcher.once("exit", () => {
        if (this.watcher === watcher) this.watcher = null;
        this._scheduleRewatch();
      });
    } catch {
      this.watcher = null;
      this._scheduleRewatch();
    }
  }

  // The watcher is the signal's only live path: if Root1 restarts or the watcher dies, start it
  // again (bounded backoff) instead of freezing the last answer.
  _scheduleRewatch() {
    if (this._destroyed || this._rewatchTimer) return;
    const delay = WATCH_RESTART_MS[Math.min(this._restarts++, WATCH_RESTART_MS.length - 1)];
    this._rewatchTimer = setTimeout(() => { this._rewatchTimer = null; if (!this._destroyed) this._watch(); }, delay);
    this._rewatchTimer.unref?.();
  }

  /** `current`: this is known to be Root1's state now (a new watcher's first line). True when taken. */
  _acceptState(state, { current = false } = {}) {
    if (!validPlatformState(state)) return false;
    const last = this.lastState;
    // A restarted Root1 counts generations from 0 again, and may already have reached the same
    // number; its newer observation still counts.
    const newer = !last || current || state.generation > last.generation || Number(state.observedAt) > Number(last.observedAt || 0);
    if (!newer) return false;
    this._restarts = 0;
    this.lastState = state;
    const connectivity = normalizeConnectivity(state.connectivity);
    const changed = !last || state.generation !== last.generation || (connectivity && !sameConnectivity(connectivity, this.connectivityState));
    if (changed) this.appServer?.io?.emit("platform-state-changed", state);
    this._publishConnectivity(state.connectivity);
    this._publishNetworkChange(state.networkChangedAt);
    if (last && leafStates(last) !== leafStates(state)) connectivityBus(this.appServer)?.local.emit(LEAVES_CHANGED_EVENT, {});
    return true;
  }

  _publishNetworkChange(at) {
    if (!Number.isFinite(at) || at <= 0 || at === this.networkChangedAt) return;
    const first = !this.networkChangedAt;
    this.networkChangedAt = at;
    if (!first) connectivityBus(this.appServer)?.local.emit(NETWORK_CHANGED_EVENT, { at });
  }

  _publishConnectivity(raw) {
    const next = normalizeConnectivity(raw);
    if (!next || sameConnectivity(next, this.connectivityState)) return false;
    this.connectivityState = next;
    // events: connectivity-changed
    connectivityBus(this.appServer)?.emit(CONNECTIVITY_EVENT, next);
    for (const waiter of [...(this._waiters || [])]) waiter(next);
    return true;
  }

  /** { state, reason, captivePortalUrl, clockSuspect, since, generation }; never throws. */
  async getConnectivity() {
    if (this.connectivityState) return this.connectivityState;
    try {
      const state = await this.getState();
      this._publishConnectivity(state?.connectivity);
    } catch {}
    return this.connectivityState || { ...UNKNOWN_CONNECTIVITY };
  }

  /** Probe again now (Root1 runs it at most every 10 s) and answer the state after the refresh. */
  async refreshConnectivity() {
    try {
      const state = await this.invoke("platform-refresh");
      if (validPlatformState(state)) this._acceptState(state);
    } catch {}
    return this.getConnectivity();
  }

  /**
   * The real state now, for whoever holds an "offline" that may be stale (OnlineGate) and for a
   * person's "Try again": Root1 checks link, route and DNS first, then probes, and this waits
   * (bounded) for that probe's answer instead of returning the one from before it. It reads the
   * answer itself, so a watcher that is alive but silent, or a missed event, is corrected too.
   * One check at a time however many ask; never throws.
   */
  recheckConnectivity({ waitMs = RECHECK_WAIT_MS } = {}) {
    this._recheck ||= this._recheckNow(waitMs).finally(() => { this._recheck = null; });
    return this._recheck;
  }

  async _recheckNow(waitMs) {
    const asked = Date.now();
    const started = performance.now();
    let command = "platform-refresh";
    for (;;) {
      let state = null;
      try { state = await this.invoke(command); } catch {}
      if (validPlatformState(state)) {
        this._acceptState(state);
        command = "platform-state";
        const checkedAt = Number(state.connectivityCheckedAt);
        // An older Root1 does not say when it probed: only a reachable answer is taken at once.
        const settled = Number.isFinite(checkedAt) ? checkedAt >= asked - ROOT1_PROBE_MIN_AGE_MS : !isOffline(state.connectivity);
        if (settled) break;
      }
      if (this._destroyed || performance.now() - started >= waitMs) break;
      await new Promise(resolve => setTimeout(resolve, this.recheckPollMs ?? RECHECK_POLL_MS));
    }
    return this.connectivityState || { ...UNKNOWN_CONNECTIVITY };
  }

  /** "Sign in to this network" (panel, notification, installer). Opens the Browser at the
   *  portal's own sign-in page, taken from the signal, never from the caller. When the network is
   *  not blocked (any more) nothing opens and the answer says why. */
  async openNetworkSignIn() {
    const connectivity = await this.getConnectivity();
    if (connectivity.state !== "blocked" || !connectivity.captivePortalUrl) {
      return { opened: false, state: connectivity.state, reason: connectivity.state === "blocked" ? "no-sign-in-page" : "not-blocked" };
    }
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    await registry.openUrl(connectivity.captivePortalUrl, {});
    return { opened: true, state: connectivity.state, url: connectivity.captivePortalUrl };
  }

  /** In-process subscription for services; returns the unsubscribe function. */
  onConnectivity(listener) {
    const local = this.appServer?.getEventManager?.()?.local;
    if (!local?.on || typeof listener !== "function") return () => {};
    local.on(CONNECTIVITY_EVENT, listener);
    return () => local.off?.(CONNECTIVITY_EVENT, listener);
  }

  /** Bounded long poll for clients without the event channel (the app SDK): answers at once when
   *  the generation differs from `since`, else on the next change or after timeoutMs (max 8 s). */
  async waitForConnectivity({ since, timeoutMs = WAIT_MAX_MS, signal } = {}) {
    const current = await this.getConnectivity();
    if (!Number.isSafeInteger(since) || since !== current.generation || signal?.aborted) return current;
    this._waiters ||= new Set();
    return new Promise(resolve => {
      let timer = null;
      const finish = value => {
        this._waiters.delete(finish);
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish(this.connectivityState || current);
      timer = setTimeout(() => finish(this.connectivityState || current), Math.max(0, Math.min(WAIT_MAX_MS, Number(timeoutMs) || 0)));
      signal?.addEventListener?.("abort", onAbort, { once: true });
      this._waiters.add(finish);
    });
  }

  async destroy() {
    this._destroyed = true;
    clearTimeout(this._rewatchTimer);
    this._rewatchTimer = null;
    for (const waiter of [...(this._waiters || [])]) waiter(this.connectivityState || { ...UNKNOWN_CONNECTIVITY });
    try { this.lines?.close(); } catch {}
    // See RootJobService.destroy() -- fire-and-forget SIGTERM didn't confirm
    // the python3 watcher exited or escalate, a real contributor to
    // orphaned watchers stalling every logout ~15s (confirmed live
    // 2026-09-02).
    if (this.watcher && this.watcher.exitCode === null && !this.watcher.killed) {
      const proc = this.watcher;
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; resolve(); };
        proc.once("exit", finish);
        try { proc.kill("SIGTERM"); } catch { finish(); return; }
        setTimeout(() => { if (!settled) { try { proc.kill("SIGKILL"); } catch {} finish(); } }, 1500);
      });
    }
    this.watcher = null;
  }
  async invoke(command) {
    const { stdout } = await run(ROOTCTL, [command], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async getState() {
    if (this.lastState) return this.lastState;
    const state=await this.invoke("platform-state");
    if (validPlatformState(state)) { this.lastState=state; this._publishConnectivity(state.connectivity); }
    return state;
  }
  refresh() { return this.invoke("platform-refresh"); }
  getDiskInventory() { return this.invoke("disk-inventory"); }
  refreshDiskInventory() { return this.invoke("disk-refresh"); }
}
