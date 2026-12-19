// AppMageOS port of AppBuilder framework/server/helpers/ai-inference/AIProvider.js
//
// This is the abstract base every concrete provider (OpenAI, Anthropic, DeepSeek, ...)
// subclasses. The full method surface is intentionally preserved even though AppMageOS's
// AIAgentService currently only drives chat()/streamChat() — per the porting brief, the
// provider abstraction itself must expose the complete API surface so future callers
// (image generation, TTS, transcription, embeddings, moderation, video/music) have a
// stable contract to implement against, one provider at a time.
//
// Ported near-verbatim from AppBuilder. Only the base class plumbing changed:
// AppBuilder's `BaseClass` (framework/app namespace detection, CommandHandler,
// FileChangeHandler) is replaced with a plain Logger, since AppMageOS providers are
// plain objects instantiated by AIInferenceManager, not services registered with
// appServer.getService().
import { Logger } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { retryAfterMs } from "../CallPacer.js";
import { isNetworkError, networkUnreachable } from "../providerFailure.js";

export class AIProviderBase {
  constructor(appServer, manager) {
    this.appServer = appServer;
    this.manager = manager; // The AIInferenceManager instance
    this.log = Logger.getLogger("ai-provider", this.constructor.name);
    this.apiConfig = null; // Set by initialize(): { apiKey, model, modelSettings, providerSettings }
    this.modelSettings = null;
    this.providerSettings = null;
    this.lastRequestTimes = new Map(); // For client-side rate limiting
  }

  /**
   * Initializes the provider with specific configuration for a model.
   * @param {object} config - Contains apiKey, model (ID), modelSettings, providerSettings.
   */
  async initialize(config) {
    this.apiConfig = config;
    this.modelSettings = config.modelSettings || {};
    this.providerSettings = config.providerSettings || {};
  }

  // --- Core Methods to be Implemented by Subclasses ---

  async chat(messages, options = {}) {
    throw new Error(`chat() must be implemented by ${this.constructor.name}`);
  }

  async* streamChat(messages, options = {}) {
    throw new Error(`streamChat() must be implemented by ${this.constructor.name}`);
  }

  async generateImage(options = {}) {
    throw new Error(`generateImage() must be implemented by ${this.constructor.name}`);
  }

  async synthesizeSpeech(options = {}) {
    throw new Error(`synthesizeSpeech() must be implemented by ${this.constructor.name}`);
  }

  /**
   * Generated music (common contract; providers implement what they support).
   * options: {
   *   prompt (required)   style/mood/instruments, in words
   *   durationSeconds     target length; providers without a length control steer by prompt
   *   instrumental        default true; false lets the model sing
   *   lyrics              exact lyrics to sing (implies vocals); [Verse]/[Chorus] tags allowed
   *   structure           section plan, e.g. "[0:00-0:08] intro, [0:08-0:40] build, …"
   *   format              "mp3" (default) | "wav" where the provider offers it
   *   images              [{ mimeType, dataBase64 }] for providers that take visual inspiration
   * }
   * Returns { audioBase64, mimeType, text (lyrics/structure the model reported, or null), model }.
   */
  async generateMusic(options = {}) {
    throw new Error(`generateMusic() is not yet implemented by ${this.constructor.name}`);
  }

  /**
   * Generated sound effect. options: { prompt (required), durationSeconds, format }.
   * Returns { audioBase64, mimeType, text, model }. Providers that only produce fixed-length
   * clips return the clip; callers trim (Studio trims trailing silence).
   */
  async generateSoundEffect(options = {}) {
    throw new Error(`generateSoundEffect() is not yet implemented by ${this.constructor.name}`);
  }

  async transcribeAudio(options = {}) {
    throw new Error(`transcribeAudio() must be implemented by ${this.constructor.name}`);
  }

  async generateVideo(options = {}) {
    throw new Error(`generateVideo() is not yet implemented by ${this.constructor.name}`);
  }

  async createEmbeddings(options = {}) {
    throw new Error(`createEmbeddings() must be implemented by ${this.constructor.name}`);
  }

  async moderateContent(options = {}) {
    throw new Error(`moderateContent() must be implemented by ${this.constructor.name}`);
  }

  // --- Rate limiting helpers (used by subclasses) ---
  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * A per-minute 429 (never a billing refusal; callers check isBillingRefusal first): hold this
   * model's queued calls for the wait the provider asked (Retry-After / RetryInfo, else 2 s), then
   * retry once. A wait longer than rateLimitMaxWaitMs (20 s) is not retried: the turn fails
   * quickly instead. Returns true when the caller should retry.
   */
  async waitForRateLimitRetry({ retryCount = 0, headers = null, body = "" } = {}) {
    if (retryCount >= 1) return false;
    const asked = retryAfterMs({ headers, body });
    const wait = asked ?? (this.providerSettings?.rateLimitDefaultWaitMs ?? 2000);
    if (wait > (this.providerSettings?.rateLimitMaxWaitMs ?? 20000)) return false;
    this.manager?.pacer?.pause?.(this.pacerKey, wait);
    this.log.warn(`Per-minute limit hit for model ${this.apiConfig?.model}. Retrying once in ${(wait / 1000).toFixed(1)}s.`);
    await this.delay(wait);
    return true;
  }

  /** A per-minute 429 on a streamed call: hold this model's other calls for the wait asked. */
  noteRateLimit({ headers = null, body = "" } = {}) {
    const wait = retryAfterMs({ headers, body }) ?? (this.providerSettings?.rateLimitDefaultWaitMs ?? 2000);
    this.manager?.pacer?.pause?.(this.pacerKey, wait);
  }

  async handleRateLimit(modelId, retryCount) {
    const baseDelay = this.providerSettings?.rateLimitBaseDelayMs || 1000;
    const maxRetries = this.providerSettings?.rateLimitMaxRetries || 5;
    if (retryCount >= maxRetries) {
      throw new Error(`Max retries (${maxRetries}) reached for rate limit on model ${modelId}.`);
    }
    const delayMs = baseDelay * Math.pow(2, retryCount);
    this.log.warn(`Rate limit hit for model ${modelId}. Retrying in ${delayMs / 1000}s (attempt ${retryCount + 1}/${maxRetries}).`);
    await this.delay(delayMs);
  }

  /** Matches the class of error a request can throw before ever getting a response at
   * all -- a dropped/reset TCP connection, not an HTTP-level error status (429 etc,
   * which handleRateLimit above already covers separately). Live-confirmed
   * (2026-08-28) as a recurring, genuinely transient failure mode for this dev VM's
   * outbound networking specifically: "The socket connection was closed unexpectedly"
   * from Bun's fetch() -- the backend process itself is NOT crashing/restarting when
   * this happens (confirmed via the service's own start/stop journal entries showing
   * no restart at the failure's timestamp); it's the underlying TCP connection to the
   * provider's API being dropped mid-request. A single request hitting this is not
   * informative about whether the SAME request would succeed moments later -- it
   * usually does -- so this is worth retrying automatically rather than surfacing
   * immediately, the same way a 429 already is. */
  isTransientNetworkError(err) {
    // The one classifier (providerFailure.isNetworkError), which also knows Bun's and
    // undici's error codes and timeouts that the message alone missed.
    return isNetworkError(err);
  }

  /**
   * fetch() wrapped with automatic retry-with-backoff for isTransientNetworkError
   * failures only -- an actual HTTP error response (4xx/5xx) is NOT retried here (that
   * still throws a resolved Response the caller checks .ok on, same as before); this
   * only covers the request never completing at the transport level in the first
   * place. Each concrete provider decides for itself whether a given call is safe to
   * retry (e.g. streamChat only wraps its initial connect, never a retry mid-stream
   * that would risk yielding duplicate content) by choosing where it calls this.
   */
  async fetchWithRetry(url, init, { maxRetries = 3, baseDelayMs = 400 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await fetch(url, init);
      } catch (err) {
        lastError = err;
        if (init?.signal?.aborted) throw err;
        // Never got an answer, retries spent: one coded error ("could not be reached"), the
        // library's own message kept only as its cause (for the log).
        if (this.isTransientNetworkError(err) && attempt === maxRetries) throw networkUnreachable(this.errorLabel || this.constructor.name, err);
        if (!this.isTransientNetworkError(err)) throw err;
        const delayMs = baseDelayMs * Math.pow(2, attempt);
        this.log.warn(`${this.constructor.name}: transient network error, retrying (attempt ${attempt + 1}/${maxRetries}) in ${delayMs}ms: ${err.message}`);
        await this.delay(delayMs);
      }
    }
    throw lastError;
  }

  async waitForRateLimit(modelId) {
    const rateLimitRpm = this.modelSettings?.rateLimits?.requestsPerMinute;
    if (!rateLimitRpm) return;

    const now = Date.now();
    const lastRequestTime = this.lastRequestTimes.get(modelId) || 0;
    const interval = 60000 / rateLimitRpm;
    const timeSinceLastRequest = now - lastRequestTime;

    if (timeSinceLastRequest < interval) {
      const waitTime = interval - timeSinceLastRequest;
      await this.delay(waitTime);
    }
    this.lastRequestTimes.set(modelId, Date.now());
  }
}
