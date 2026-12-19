import { protocolError } from "../shared/protocol.js";

/**
 * Work is owned by the session, not by a window.
 *
 * A job (a chat turn, a sub-agent, a workflow run, a watch firing) holds a grant: the identity
 * that asked for it and its own cancel signal. RPCs made inside `run(jobId, fn)` go through the
 * normal router path (permission and schema checks unchanged) on a connection-less state built
 * from that identity, so the job keeps working after the window that started it closes.
 *
 * Scope: a grant never widens what its requester could do. Its identity is the caller's (even
 * if that connection has closed), or the enclosing job's, and only with neither is it the
 * session owner's (a wake source such as a timer).
 * The greeter never gets one. Approvals stay in the Assistant's tool loop, unchanged. The grant
 * ends when the job finishes or is stopped: its signal aborts and later calls are refused.
 */
const NULL_WS = Object.freeze({ bufferedAmount: 0, send: () => 0, close: () => {} });

export class JobGrants {
  #grants = new Map();
  #stopped = new Map(); // jobId -> reason, bounded: a stopped job's late calls are refused

  constructor({ context, ownerIdentity = null, now = Date.now } = {}) {
    this.context = context;
    this.ownerIdentity = ownerIdentity;
    this.now = now;
  }

  get(jobId) { return this.#grants.get(jobId) || null; }
  stoppedReason(jobId) { return this.#stopped.get(jobId) || null; }
  active(jobId) { return this.#grants.has(jobId); }
  current() { const id = this.context.get("jobGrant"); return id ? this.get(id) : null; }

  /**
   * Opens (or returns the open) grant for `jobId`, scoped to whoever is asking now. `scope` is a
   * stored requester scope (from scope(), kept with a job that outlives this process): the grant
   * is narrowed to it, never widened, so a job resumed after a restart keeps its original rights.
   */
  open(jobId, { kind = "job", label = "", scope = null } = {}) {
    if (typeof jobId !== "string" || !jobId || jobId.length > 200) throw protocolError("INVALID_PARAMS", "A job grant needs a job id");
    const existing = this.#grants.get(jobId);
    if (existing) return existing;
    const identity = JobGrants.narrow(this.#requesterIdentity(), scope);
    this.#stopped.delete(jobId);
    const controller = new AbortController();
    const grant = {
      jobId, kind, label: String(label).slice(0, 200), openedAt: this.now(), identity, controller,
      state: {
        id: `job:${jobId}`, ws: NULL_WS, identity, subscriptions: new Set(), rooms: new Set(),
        handlers: new Map(), pending: new Map(), closed: false, job: jobId,
      },
    };
    this.#grants.set(jobId, grant);
    return grant;
  }

  /** Ends the grant and cancels its in-flight calls. "finished" is the job's own end (a late
   * continuation falls back to its live connection, as before grants); any other reason is a
   * stop, and the job's later calls are refused. Opening the job again clears the stop. */
  close(jobId, reason = "finished") {
    if (reason !== "finished") {
      this.#stopped.set(jobId, String(reason));
      while (this.#stopped.size > 500) this.#stopped.delete(this.#stopped.keys().next().value);
    }
    const grant = this.#grants.get(jobId);
    if (!grant) return false;
    this.#grants.delete(jobId);
    grant.state.closed = true;
    grant.controller.abort(reason);
    for (const controller of grant.state.pending.values()) controller.abort(reason);
    grant.state.pending.clear();
    return true;
  }

  /** Runs fn inside the job's grant (opening it if needed); the grant stays open after fn. */
  run(jobId, fn, options = {}) {
    this.open(jobId, options);
    return this.context.run({ ...(this.context.getStore() || {}), jobGrant: jobId }, fn);
  }

  /** Runs fn inside a grant that closes when fn settles. */
  async scoped(jobId, fn, options = {}) {
    try { return await this.run(jobId, fn, options); }
    finally { this.close(jobId, "finished"); }
  }

  /** The current requester's scope, to store with a job that may resume after a restart. */
  scope() {
    const identity = this.context.get("rpcState")?.identity || this.current()?.identity || null;
    if (!identity?.appId) return null;
    return { appId: String(identity.appId), permissions: Array.isArray(identity.permissions) ? [...identity.permissions] : [] };
  }

  /** `identity` limited to `scope`: the stored app id, and only permissions both allow. */
  static narrow(identity, scope) {
    if (!scope || typeof scope !== "object") return identity;
    const mine = Array.isArray(identity.permissions) ? identity.permissions : [];
    const theirs = Array.isArray(scope.permissions) ? scope.permissions.map(String) : mine;
    const permissions = mine.includes("*") ? [...theirs] : theirs.includes("*") ? [...mine] : mine.filter((p) => theirs.includes(p));
    return { ...identity, appId: typeof scope.appId === "string" && scope.appId ? scope.appId : identity.appId, permissions };
  }

  list() {
    return [...this.#grants.values()].map(({ jobId, kind, label, openedAt }) => ({ jobId, kind, label, openedAt }));
  }

  #requesterIdentity() {
    // The caller's own identity even when its connection has closed: a narrow app identity is
    // never swapped for the owner's.
    const identity = this.context.get("rpcState")?.identity || this.current()?.identity || this.ownerIdentity?.() || null;
    if (!identity?.userId || !identity?.appId) throw protocolError("JOB_GRANT_UNAVAILABLE", "No authenticated requester for this job");
    const roles = identity.osUser?.roles || identity.user?.roles || [];
    if (roles.includes("os:greeter")) throw protocolError("JOB_GRANT_UNAVAILABLE", "The login screen cannot start background jobs");
    return identity;
  }
}
