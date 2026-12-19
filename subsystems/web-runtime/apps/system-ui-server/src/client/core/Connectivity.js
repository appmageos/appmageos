// The one connectivity signal on the client (First-Run Experience spec §2).
//
// Every OS surface reads "can this machine reach the internet?" from here, fed by the session's
// "connectivity-changed" event and PlatformRpc.getConnectivity, never from navigator.onLine, a DNS
// lookup or the Wi-Fi link. DesktopComponentBase exposes it as this.connectivity() and
// this.onConnectivity(cb); the app SDK raises appmage.on("network") from the same state.
//
// State: { state: available|degraded|blocked|unavailable|unknown, reason, captivePortalUrl,
// clockSuspect, since, generation }. "unknown" is never offline.

export const CONNECTIVITY_EVENT = "connectivity-changed";
export const UNKNOWN_CONNECTIVITY = Object.freeze({ state: "unknown", reason: "not-known", captivePortalUrl: null, clockSuspect: false, since: 0, generation: 0 });
const STATES = new Set(["available", "degraded", "blocked", "unavailable", "unknown"]);

/** True only for a definite "no internet" or "sign in to this network". */
export function isOffline(connectivity) {
  return connectivity?.state === "unavailable" || connectivity?.state === "blocked";
}

const same = (a, b) => a.state === b.state && a.reason === b.reason && a.captivePortalUrl === b.captivePortalUrl &&
  a.clockSuspect === b.clockSuspect && a.generation === b.generation;

/** One per socket: a single event subscription and one initial fetch, shared by every component. */
export class ConnectivityStore {
  static #stores = new WeakMap();

  /** The store of this socket (created on first use). `rpc(method, params)` fetches the first state. */
  static for(socket, rpc) {
    const key = socket || ConnectivityStore;
    let store = ConnectivityStore.#stores.get(key);
    if (!store) {
      store = new ConnectivityStore(socket, rpc);
      ConnectivityStore.#stores.set(key, store);
    }
    return store;
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  constructor(socket, rpc) {
    this.socket = socket || null;
    this.rpc = rpc;
    this.state = null;
    this.listeners = new Set();
    this.loading = null;
    this.onEvent = (value) => this.accept(value, "event");
    this.socket?.on?.(CONNECTIVITY_EVENT, this.onEvent);
  }

  accept(value, source = "event") {
    if (!value || !STATES.has(value.state)) return false;
    const next = {
      state: value.state, reason: value.reason || "unknown", captivePortalUrl: value.state === "blocked" ? (value.captivePortalUrl || null) : null,
      clockSuspect: value.clockSuspect === true, since: Number(value.since) || 0, generation: Number(value.generation) || 0,
    };
    // A first fetch that answers after an event already arrived is older: keep the event's.
    if (source === "fetch" && this.state) return false;
    if (this.state && same(this.state, next)) return false;
    this.state = next;
    for (const listener of [...this.listeners]) {
      try { listener(next); } catch (error) { this.log.warn("Connectivity listener failed", error); }
    }
    return true;
  }

  /** The current state; fetched once when nothing has arrived yet. Never throws. */
  async current() {
    if (this.state) return this.state;
    this.loading ||= Promise.resolve()
      .then(() => this.rpc?.("PlatformRpc.getConnectivity", {}))
      .then((value) => this.accept(value, "fetch"))
      .catch((error) => this.log.warn("Could not read connectivity", error))
      .finally(() => { this.loading = null; });
    await this.loading;
    return this.state || { ...UNKNOWN_CONNECTIVITY };
  }

  /** Calls listener with the current state, then on every change. Returns the unsubscribe. */
  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    if (this.state) {
      try { listener(this.state); } catch (error) { this.log.warn("Connectivity listener failed", error); }
    } else {
      this.current();
    }
    return () => this.listeners.delete(listener);
  }
}
