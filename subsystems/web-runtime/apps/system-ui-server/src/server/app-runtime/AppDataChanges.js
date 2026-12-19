// When an installed app's data changed (2026-12-09 store proof: the Assistant ran Habit Tracker's
// backend command and the open window kept its old list until it was reopened).
//
// Every state-changing backend command (declared risk other than "read"), whoever ran it (the
// window, the Assistant, another surface), moves the app's data version on. Open windows wait on
// it (AppBackendRpc.waitForChanges, a bounded long poll over the app origin's /rpc: the app host
// has no event channel) and the app SDK turns a newer version into its "data-changed" event; the
// app shell reloads and redraws on it, so every app on the shell refreshes with no code of its own.
//
// Versions are milliseconds-based and only grow (max(previous + 1, now)), so a version a window
// saw before a session-server restart is older than any change after it, never mistaken as newer.

const MAX_WAITERS_PER_APP = 32;
const MAX_WAIT_MS = 8000; // under the gateway's 10 s idle limit for HTTP requests (Bun.serve)

export class AppDataChanges {
  constructor({ now = () => Date.now(), maxWaitMs = MAX_WAIT_MS } = {}) {
    this.now = now;
    this.maxWaitMs = maxWaitMs;
    this.versions = new Map();
    this.waiters = new Map(); // appId -> Set<() => void>
  }

  /** The app's current data version (0 when nothing changed this session). */
  version(appId) {
    return this.versions.get(appId) || 0;
  }

  /** Records a change and wakes the windows waiting on this app. Returns the new version. */
  changed(appId) {
    const next = Math.max(this.version(appId) + 1, this.now());
    this.versions.set(appId, next);
    const waiting = this.waiters.get(appId);
    this.waiters.delete(appId);
    for (const wake of waiting || []) wake();
    return next;
  }

  /**
   * Resolves with the version once it is newer than `since`, or after `timeoutMs` (bounded) with
   * the current one. Without `since` it answers at once (a window's starting point).
   */
  wait(appId, since, { timeoutMs = this.maxWaitMs, signal } = {}) {
    const current = this.version(appId);
    if (!Number.isFinite(since) || current > since || signal?.aborted) return Promise.resolve(current);
    const set = this.waiters.get(appId) || new Set();
    if (set.size >= MAX_WAITERS_PER_APP) return Promise.resolve(current);
    this.waiters.set(appId, set);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size && this.waiters.get(appId) === set) this.waiters.delete(appId);
        signal?.removeEventListener?.("abort", done);
        resolve(this.version(appId));
      };
      const timer = setTimeout(done, Math.max(0, Math.min(Number(timeoutMs) || 0, this.maxWaitMs)));
      set.add(done);
      signal?.addEventListener?.("abort", done, { once: true });
    });
  }

  /** Uninstall: wake its waiters and forget it. */
  forget(appId) {
    const waiting = this.waiters.get(appId);
    this.waiters.delete(appId);
    for (const wake of waiting || []) wake();
    this.versions.delete(appId);
  }
}
