// ProviderModelList -- which models a connected AI account can use right now.
//
// The model picker offers a catalog model only when the provider's own model list for this
// key includes it. Each provider's list is fetched once and kept for a while; a slow or failed
// fetch never blocks the picker: until a list is known, `available()` returns null and the
// caller shows the catalog as before. Failures are retried after a shorter pause.

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_FAILURE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_WAIT_MS = 2500;

export class ProviderModelList {
  /**
   * @param {object} opts
   * @param {(providerId: string) => Promise<{listModels?: () => Promise<string[]>}>} opts.getProvider
   * @param {object} [opts.log]
   */
  constructor({ getProvider, log = null, ttlMs = DEFAULT_TTL_MS, failureTtlMs = DEFAULT_FAILURE_TTL_MS, waitMs = DEFAULT_WAIT_MS, now = () => Date.now() } = {}) {
    this.getProvider = getProvider;
    this.log = log;
    this.ttlMs = ttlMs;
    this.failureTtlMs = failureTtlMs;
    this.waitMs = waitMs;
    this.now = now;
    this._entries = new Map(); // providerId -> { ids: Set|null, until, pending }
  }

  /** The provider's model ids as a Set, or null when not known (yet). Waits at most waitMs. */
  async available(providerId) {
    if (!providerId) return null;
    const entry = this._entries.get(providerId);
    if (entry && !entry.pending && entry.until > this.now()) return entry.ids;
    const pending = entry?.pending || this._fetch(providerId);
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), this.waitMs); });
    const result = await Promise.race([pending, timeout]);
    clearTimeout(timer);
    // Timed out: keep the last known list while the fetch finishes in the background.
    return result === undefined ? (entry?.ids ?? null) : result;
  }

  _fetch(providerId) {
    const previous = this._entries.get(providerId);
    const pending = (async () => {
      try {
        const provider = await this.getProvider(providerId);
        if (typeof provider?.listModels !== "function") return this._store(providerId, null, this.ttlMs);
        const ids = await provider.listModels();
        if (!Array.isArray(ids) || !ids.length) return this._store(providerId, null, this.failureTtlMs);
        return this._store(providerId, new Set(ids), this.ttlMs);
      } catch (error) {
        this.log?.warn?.(`Could not list ${providerId} models; showing the catalog`, error?.message || error);
        return this._store(providerId, previous?.ids ?? null, this.failureTtlMs);
      }
    })();
    this._entries.set(providerId, { ids: previous?.ids ?? null, until: 0, pending });
    return pending;
  }

  _store(providerId, ids, ttl) {
    this._entries.set(providerId, { ids, until: this.now() + ttl, pending: null });
    return ids;
  }
}
