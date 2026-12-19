// Per-tab page-load progress, kept separate from the toolbar that paints it.
//
// The native side sends WebKit's `estimated-load-progress` as `tab:progress`
// and `is-loading` / load `Finished` as `tab:loading` (browser.rs). Neither
// carries a navigation id, and both are coalesced per (event, tab) every
// ~16 ms, so an event from the navigation being replaced can arrive after the
// chrome has already started the next one. This model gives each navigation
// a fresh state and keeps the bar monotonic within it:
// - A navigation starts from the chrome (`begin`, via the bus's
//   `tab:navigation-start`) or from the page (`is-loading` turning true, or
//   progress arriving while idle).
// - When the chrome starts a navigation while the previous one is still
//   loading, native events are unconfirmed until WebKit resets its estimate
//   (a value lower than the last one it sent). Until then, lower-or-equal
//   progress is the old load's, and a completion is held for a short grace
//   period: a newer event means it was stale, silence means the new load
//   really finished that fast.
// - Completion is WebKit's own load `Finished` (or a stop/failure), which
//   fires after the main document's load event: the honest "done" signal.
const START_VALUE = 0.08;
const TRICKLE_CEILING = 0.9;
const TRICKLE_STEP = 0.07;
const IDLE = Object.freeze({ navigation: 0, phase: "idle", value: 0 });

export class BrowserLoadProgress {
  constructor({ now = () => Date.now(), confirmWindowMs = 1000 } = {}) {
    this.now = now;
    this.confirmWindowMs = confirmWindowMs;
    this.tabs = new Map();
    this._sequence = 0;
  }

  get(tabId) {
    const state = this.tabs.get(tabId);
    return state ? { navigation: state.navigation, phase: state.phase, value: state.value } : IDLE;
  }

  _state(tabId) {
    let state = this.tabs.get(tabId);
    if (!state) {
      state = { navigation: 0, phase: "idle", value: 0, native: 0, unconfirmedUntil: 0, pendingFinish: false, heard: true, client: false };
      this.tabs.set(tabId, state);
    }
    return state;
  }

  _change(tabId, extra = {}) {
    return { tabId, state: this.get(tabId), reset: false, finished: false, pending: false, ...extra };
  }

  /** A navigation the chrome started (navigate/reload). */
  begin(tabId, { navigation } = {}) {
    const state = this._state(tabId);
    const wasLoading = state.phase === "loading";
    this._start(state, navigation);
    state.client = true;
    state.heard = false;
    state.unconfirmedUntil = wasLoading ? this.now() + this.confirmWindowMs : 0;
    return this._change(tabId, { reset: true, client: true });
  }

  _start(state, navigation) {
    state.navigation = Number.isFinite(navigation) && navigation > state.navigation ? navigation : Math.max(state.navigation, this._sequence) + 1;
    this._sequence = Math.max(this._sequence, state.navigation);
    state.phase = "loading";
    state.value = START_VALUE;
    state.pendingFinish = false;
    state.unconfirmedUntil = 0;
    state.client = false;
    state.heard = true;
  }

  _unconfirmed(state) {
    return state.unconfirmedUntil > 0 && this.now() < state.unconfirmedUntil;
  }

  _stale(state, navigation) {
    return Number.isFinite(navigation) && navigation < state.navigation;
  }

  /** WebKit's estimated-load-progress for this tab. */
  progress(tabId, value, navigation) {
    const progress = Number(value);
    if (!Number.isFinite(progress) || progress < 0) return null;
    const state = this._state(tabId);
    if (this._stale(state, navigation)) return null;
    const previousNative = state.native;
    state.native = progress;
    state.heard = true;
    if (state.phase !== "loading") {
      // A finished navigation's 1.0 repeats; anything lower is a page-started load.
      if (progress >= 1) return null;
      this._start(state);
      state.value = Math.max(state.value, progress);
      return this._change(tabId, { reset: true });
    }
    if (this._unconfirmed(state)) {
      if (progress < previousNative) {
        state.unconfirmedUntil = 0;
        state.pendingFinish = false;
      } else if (progress >= 1) {
        state.pendingFinish = true;
        return this._change(tabId, { pending: true });
      } else {
        return null;
      }
    }
    if (progress >= 1) return this._finish(tabId, state);
    if (progress <= state.value) return null;
    state.value = progress;
    return this._change(tabId);
  }

  /** WebKit's is-loading, or the load Finished/stopped. */
  loading(tabId, isLoading, navigation) {
    if (typeof isLoading !== "boolean") return null;
    const state = this._state(tabId);
    if (this._stale(state, navigation)) return null;
    if (isLoading) {
      if (state.phase === "loading") return null;
      this._start(state);
      return this._change(tabId, { reset: true });
    }
    if (state.phase !== "loading") return null;
    state.heard = true;
    if (this._unconfirmed(state)) {
      state.pendingFinish = true;
      return this._change(tabId, { pending: true });
    }
    return this._finish(tabId, state);
  }

  /** The grace period ran out with no newer event: the held completion was real. */
  resolvePending(tabId) {
    const state = this.tabs.get(tabId);
    if (!state || state.phase !== "loading" || !state.pendingFinish) return null;
    return this._finish(tabId, state);
  }

  /** A chrome navigation that WebKit never reported on (a same-document jump). */
  resolveSilent(tabId) {
    const state = this.tabs.get(tabId);
    if (!state || state.phase !== "loading" || !state.client || state.heard) return null;
    return this._finish(tabId, state);
  }

  _finish(tabId, state) {
    state.phase = "done";
    state.value = 1;
    state.pendingFinish = false;
    state.unconfirmedUntil = 0;
    return this._change(tabId, { finished: true });
  }

  /** Waiting: creep toward the ceiling so the bar never looks stuck. */
  tick(tabId) {
    const state = this.tabs.get(tabId);
    if (!state || state.phase !== "loading" || state.value >= TRICKLE_CEILING) return null;
    state.value = Math.min(TRICKLE_CEILING, state.value + (TRICKLE_CEILING - state.value) * TRICKLE_STEP);
    return this._change(tabId);
  }

  /** The finished bar has faded: back to idle at 0. */
  settle(tabId) {
    const state = this.tabs.get(tabId);
    if (!state || state.phase !== "done") return;
    state.phase = "idle";
    state.value = 0;
  }

  forget(tabId) {
    this.tabs.delete(tabId);
  }
}
