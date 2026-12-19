// Explicit Gemini prompt cache (cachedContents) for the stable part of a request: the system
// instruction and the tool declarations.
//
// Why (measured on a test laptop, 2026-12-07): a voice turn's model call is ~3.2k input tokens, of
// which ~2.7k (system prompt + the os tool) is byte-identical on every call. Gemini's implicit
// cache needs at least 4,096 input tokens on Gemini 3 and 4 models, so these calls were never
// cached: 0 cached tokens on back-to-back calls with the same prefix, 21% cached over a day of
// voice turns. Explicit caches have no such floor on Flash models and cost 10% of the input price
// per cached token, plus storage ($1 / 1M tokens / hour on 3.5 Flash-Lite: ~$0.003 an hour for
// this prefix). Gemini 4 models have no explicit caches; they keep implicit caching.
//
// Rules:
//   - Never blocks a call. lookup() is synchronous; a cache is created in the background and used
//     by later calls once it exists.
//   - Only a prefix seen twice is cached (a one-off system prompt would pay creation and storage
//     for nothing).
//   - Created for TTL_SECONDS; recreated in the background once it is close to expiry, so a busy
//     prefix never falls back to uncached calls.
//   - A request using an explicit cache gets no implicit caching. Large requests (a long chat
//     history) cache far more implicitly, so the provider uses this cache only for requests
//     below EXPLICIT_MAX_REQUEST_TOKENS.
//   - Fails open: a failed create is remembered for a while (no retry storm) and the call goes
//     out normally; a call refused because of its cache invalidates it (the provider retries once
//     without it).
import { createHash } from "node:crypto";
import { Logger } from "../../../../../user-session-server/src/runtime-kit/index.js";

export const TTL_SECONDS = 3600;
/** Recreate this long before expiry, so calls in flight never reference an expired cache. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Below ~1k tokens a cache saves nothing worth its storage (and Flash's minimum is 1,024). */
export const MIN_PREFIX_CHARS = 4000;
/** Gemini's implicit cache starts at 4,096 tokens; past twice that it covers more than our prefix. */
export const EXPLICIT_MAX_REQUEST_TOKENS = 8192;
/** A prefix that could not be cached is not tried again for this long. */
export const FAILURE_BACKOFF_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 32;

/** AppMage Cloud router aliases that are not a plain "appmage-<gemini id>". */
const ROUTER_ALIASES = Object.freeze({ "appmage-basic": "gemini-3.5-flash-lite" });

/**
 * Models with explicit caches (Gemini 2.5 and 3.x on generateContent; not Gemini 4). AppMage
 * Cloud router ids ("appmage-gemini-3.5-flash-lite", "appmage-basic") name the same models.
 */
export function explicitCacheModel(model) {
  const id = String(model || "");
  const base = ROUTER_ALIASES[id] || id.replace(/^appmage-/u, "");
  return /^gemini-(2\.5|3(\.\d+)?)-/u.test(base);
}

/** Rough token count of a request body (4 chars a token), for choosing explicit vs implicit. */
export function approxTokens(value) {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

/**
 * Router hook: `new GeminiPromptCache({ fetchImpl })`. fetchImpl(url, init) is called for the
 * create, POST `${baseUrl}/cachedContents` with a JSON body; init.headers carries
 * "x-goog-api-key" only when the provider has an API key. A gateway that signs differently
 * (Authorization: Bearer <account token>) adds its own header in fetchImpl and returns the
 * Response. The provider uses `this.promptCache` when set, else the shared geminiPromptCache.
 */
export class GeminiPromptCache {
  constructor({ fetchImpl = (...args) => fetch(...args), now = () => Date.now() } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.entries = new Map();
    this.log = Logger.getLogger("ai-core", "GeminiPromptCache");
  }

  /** The cache key: account (hashed, never logged), model, and the exact prefix bytes. */
  static keyFor({ baseUrl, apiKey, model, systemInstruction, tools }) {
    return createHash("sha256").update(JSON.stringify([baseUrl, apiKey, model, systemInstruction ?? null, tools ?? null])).digest("hex");
  }

  /**
   * The cache name to use for this prefix now, or null. Starts a background create when the
   * prefix has been seen before and has no live cache.
   */
  lookup({ baseUrl, apiKey, model, systemInstruction, tools }) {
    if (!explicitCacheModel(model) || !systemInstruction) return null;
    if (JSON.stringify([systemInstruction, tools ?? null]).length < MIN_PREFIX_CHARS) return null;
    const key = GeminiPromptCache.keyFor({ baseUrl, apiKey, model, systemInstruction, tools });
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { seen: 0 };
      this._remember(key, entry);
    }
    entry.seen += 1;
    entry.lastUsed = now;
    const live = entry.name && entry.expiresAt - now > REFRESH_MARGIN_MS ? entry.name : null;
    const usable = entry.name && entry.expiresAt - now > 60_000 ? entry.name : null;
    if (!live && !entry.creating && entry.seen >= 2 && !(entry.failedUntil > now)) {
      entry.creating = this._create(key, entry, { baseUrl, apiKey, model, systemInstruction, tools })
        .finally(() => { entry.creating = null; });
    }
    return usable;
  }

  /** A call was refused because of this cache: drop it; the next lookup recreates it. */
  invalidate(name) {
    for (const entry of this.entries.values()) {
      if (entry.name === name) {
        entry.name = null;
        entry.expiresAt = 0;
      }
    }
  }

  /** Waits for creates in flight (tests, shutdown). */
  async settle() {
    await Promise.all([...this.entries.values()].map((e) => e.creating).filter(Boolean));
  }

  _remember(key, entry) {
    this.entries.set(key, entry);
    if (this.entries.size <= MAX_ENTRIES) return;
    const oldest = [...this.entries.entries()].sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0))[0];
    if (oldest) this.entries.delete(oldest[0]);
  }

  async _create(key, entry, { baseUrl, apiKey, model, systemInstruction, tools }) {
    const started = this.now();
    try {
      const body = { model: `models/${model}`, systemInstruction, ...(tools ? { tools } : {}), ttl: `${TTL_SECONDS}s` };
      const response = await this.fetchImpl(`${baseUrl}/cachedContents`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { "x-goog-api-key": apiKey } : {}) },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        entry.failedUntil = this.now() + FAILURE_BACKOFF_MS;
        this.log.warn("Gemini prompt cache not created; calls go out uncached", { model, status: response.status, detail: detail.slice(0, 300) });
        return;
      }
      const created = await response.json();
      const expiresAt = Date.parse(created?.expireTime) || started + TTL_SECONDS * 1000;
      if (!created?.name) {
        entry.failedUntil = this.now() + FAILURE_BACKOFF_MS;
        return;
      }
      entry.name = created.name;
      entry.expiresAt = expiresAt;
      this.log.info("Gemini prompt cache created", { model, tokens: created?.usageMetadata?.totalTokenCount ?? null, ms: this.now() - started, key: key.slice(0, 12) });
    } catch (error) {
      entry.failedUntil = this.now() + FAILURE_BACKOFF_MS;
      this.log.warn("Gemini prompt cache create failed; calls go out uncached", { model, error: error?.message });
    }
  }
}

/** One cache for the process: every provider instance for the same account shares it. */
export const geminiPromptCache = new GeminiPromptCache();
