/**
 * Per-account retry pacing for background sync (Mail, Calendar).
 *
 * A failing account is tried again after 1, 2, 4 … minutes, at most once an hour, instead of on
 * every sync tick. A sign-in the provider refused (expired or revoked token) waits until the
 * account's credentials change, because retrying cannot fix it: the person has to sign in again.
 * The failure is logged once per new reason, not on every attempt (measured 2026-12-18: an
 * expired Google token logged twice a minute, the largest share of a session's journal).
 */
const MINUTE = 60_000;
const MAX_DELAY = 60 * MINUTE;
const AUTH_ERROR = /expired|revoked|invalid_grant|unauthori[sz]ed|\b401\b|sign in to it again|reauth/i;

export class AccountSyncBackoff {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.state = new Map();
  }

  static isAuthError(error) {
    return AUTH_ERROR.test(String(error?.message || error || ""));
  }

  /** True when this account may be synced now. `credentialsKey` changes when the person signs in again. */
  ready(accountId, credentialsKey = "") {
    const entry = this.state.get(String(accountId));
    if (!entry) return true;
    if (entry.auth) {
      if (entry.credentialsKey === String(credentialsKey)) return false;
      this.state.delete(String(accountId));
      return true;
    }
    return this.now() >= entry.nextAt;
  }

  /** Records a success: the next failure starts the pacing from the beginning. */
  succeeded(accountId) {
    this.state.delete(String(accountId));
  }

  /**
   * Records a failure. Returns true when it should be logged: the first failure, or a new reason.
   */
  failed(accountId, error, credentialsKey = "") {
    const id = String(accountId);
    const message = String(error?.message || error || "unknown error");
    const previous = this.state.get(id);
    const attempts = (previous?.attempts || 0) + 1;
    const delay = Math.min(MAX_DELAY, MINUTE * 2 ** (attempts - 1));
    this.state.set(id, {
      attempts,
      message,
      auth: AccountSyncBackoff.isAuthError(message),
      credentialsKey: String(credentialsKey),
      nextAt: this.now() + delay,
    });
    return !previous || previous.message !== message;
  }

  /** The current problem of an account, for status displays, or null. */
  problem(accountId) {
    const entry = this.state.get(String(accountId));
    return entry ? { message: entry.message, needsSignIn: entry.auth, attempts: entry.attempts } : null;
  }
}
