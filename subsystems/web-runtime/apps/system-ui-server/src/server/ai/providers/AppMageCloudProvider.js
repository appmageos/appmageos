// AppMage Cloud: AI through the person's AppMage Account instead of their own key.
// The portal's AI gateway takes the same Gemini-shaped request (tools, function calls, thinking
// config) at /public/ai/v1/gemini/models/<model>:<action>, checks the account's plan and pooled
// allowance, and answers the same way Gemini does. So this provider is GeminiProvider with a
// different address and sign-in: the account session's access token (AppMageAccountService), never
// an API key. Contract: OSPortal/docs/plans.md.
//
// What the gateway refuses, and what the person and the failover see:
//   401 -> the access token is refreshed once and the call retried; still 401 -> "sign in again".
//   402 POOL_EMPTY -> the month's allowance is used up (body: window "month", resetsAt or null); billing, so the turn moves to another
//        working account and this one is marked "AI allowance used up" (model-account-health.js).
//   429 USAGE_LIMIT -> a 5-hour or weekly window is used up (body: window, resetsAt; Retry-After too):
//        the same, with the reset time; with no other account the turn says when it's back
//        (aiAllowance.js), never the gateway's own words.
//   403 MODEL_NOT_IN_PLAN -> "<model> isn't in your <plan> plan..."; not billing, the turn fails
//        with that message (the plan's models are the backend's model list, so routing avoids it).
//   503 PROVIDER_UNAVAILABLE -> the gateway's own provider refused (its spending cap): "AppMage Cloud
//        is busy right now..."; marked "Busy right now" (never "out of credit") and the turn moves on.
//   429 RATE_LIMITED / PROVIDER_BUSY (gateway pacing, provider throttle) keep their status, body and
//        Retry-After, so GeminiProvider's own rate-limit handling applies unchanged.
//
// Voice (router, 2026-12-07): the same provider id answers live listening and speech for the
// router's voice models (appmage-nova-3, appmage-aura-2) through AppMageCloudVoice, a Deepgram
// client signed with the account; the Deepgram key stays on the portal.
// Transport: Bun's fetch keeps the TLS connection to the portal alive and reuses it; the first call
// after start opens it early (fetch.preconnect), so a turn never pays the TCP+TLS handshake.
import { GeminiProvider } from "./GeminiProvider.js";
import { AppMageCloudVoice } from "./AppMageCloudVoice.js";
import { isNetworkError, isOutageStatus, networkUnreachable } from "../providerFailure.js";

export const APPMAGE_CLOUD_PROVIDER = "appmage-cloud";

const preconnected = new Set();
/** Open the connection to the portal before the first call needs it (Bun; a no-op elsewhere). */
export function preconnect(url, fetchImpl = globalThis.fetch) {
  try {
    const origin = new URL(url).origin;
    if (preconnected.has(origin) || typeof fetchImpl?.preconnect !== "function") return false;
    preconnected.add(origin);
    fetchImpl.preconnect(origin);
    return true;
  } catch {
    return false;
  }
}

/** When a refused window opens again: the body's resetsAt, else the Retry-After header (seconds or a date). */
function refusalResetsAt(body, headers, now = Date.now()) {
  if (typeof body?.resetsAt === "string" && Number.isFinite(Date.parse(body.resetsAt))) return new Date(Date.parse(body.resetsAt)).toISOString();
  const retry = typeof headers?.get === "function" ? headers.get("retry-after") : null;
  if (retry && /^\d+$/u.test(retry.trim())) return new Date(now + Number(retry) * 1000).toISOString();
  if (retry && Number.isFinite(Date.parse(retry))) return new Date(Date.parse(retry)).toISOString();
  return null;
}

/** A gateway refusal as an Error the person can read and the failover can classify. */
export function gatewayRefusal(status, body = {}, headers = null) {
  const message = String(body?.message || body?.error?.message || "").trim();
  if (status === 429 && body?.code === "USAGE_LIMIT") {
    // A 5-hour or weekly window of the plan is used up (aiAllowance.js says it to the person):
    // billing-like, so the turn moves to another account; never retried as a per-minute limit.
    return Object.assign(new Error("AppMage Cloud: this period's AI allowance is used up."), {
      status: 429, code: "USAGE_LIMIT", window: typeof body?.window === "string" ? body.window : null, resetsAt: refusalResetsAt(body, headers), provider: "AppMage Cloud",
    });
  }
  if (status === 402) {
    // The month's pool is used up. No "payment required" here: the person reads aiAllowance's words.
    return Object.assign(new Error(`AppMage Cloud: ${message || "Your AI allowance is used up. Upgrade or add credit."}`), { status: 402, code: body?.code || "POOL_EMPTY", provider: "AppMage Cloud",
      ...(typeof body?.window === "string" ? { window: body.window } : {}), ...(refusalResetsAt(body, null) ? { resetsAt: refusalResetsAt(body, null) } : {}) });
  }
  if (status === 403) {
    return Object.assign(new Error(`AppMage Cloud: ${message || "That model isn't in your plan."}`), { status: 403, code: body?.code || "MODEL_NOT_IN_PLAN", models: body?.models || [] });
  }
  if (status === 503 && body?.code === "PROVIDER_UNAVAILABLE") {
    // The gateway's own model provider is unavailable (its spending cap, say): not the person's
    // plan or credit. The code moves the turn to another account (model-account-health.js).
    return Object.assign(new Error(message || "AppMage Cloud is busy right now. Please try again later."), { status: 503, code: "PROVIDER_UNAVAILABLE" });
  }
  if (status === 401) {
    return Object.assign(new Error("AppMage Cloud: your AppMage Account sign-in ended. Add the account again in Settings › Online Accounts."), { status: 401, code: "ACCOUNT_SIGN_IN_ENDED" });
  }
  return null;
}

export class AppMageCloudProvider extends GeminiProvider {
  async initialize(config) {
    // No API key: the account session signs each call (AIInferenceManager.registerLocalProvider).
    this.apiConfig = config;
    this.modelSettings = config.modelSettings || {};
    this.providerSettings = config.providerSettings || {};
    this.account = this.providerSettings.account || null;
    if (!this.account) throw new Error("AppMage Cloud: no AppMage Account service.");
    this.baseUrl = `${String(await this.account.portalUrl()).replace(/\/+$/u, "")}/public/ai/v1/gemini`;
    preconnect(this.baseUrl);
  }

  /** The Deepgram-through-the-router client for this model (voice models only). */
  async _voice() {
    if (!this.voice) this.voice = new AppMageCloudVoice(this.appServer, this.manager);
    await this.voice.initialize(this.apiConfig);
    return this.voice;
  }

  async startLiveTranscription(options) { return (await this._voice()).startLiveTranscription(options); }

  async* streamSpeech(textStreamIterator, options) { yield* (await this._voice()).streamSpeech(textStreamIterator, options); }

  async transcribeAudio(options) { return (await this._voice()).transcribeAudio(options); }

  async synthesizeSpeech(options) { return (await this._voice()).synthesizeSpeech(options); }

  async destroy() { await this.voice?.destroy?.(); }

  get errorLabel() { return "AppMage Cloud"; }

  get thinkingFamily() { return APPMAGE_CLOUD_PROVIDER; }

  _callUrl(action) {
    return `${this.baseUrl}/models/${encodeURIComponent(this.apiConfig.model)}:${action}${action === "streamGenerateContent" ? "?alt=sse" : ""}`;
  }

  /** Signed with the account's access token; a 401 refreshes it once; 402/403/401 become readable errors. */
  async fetchWithRetry(url, init, options) {
    let refreshed = false;
    for (;;) {
      // A sign-in refresh that could not reach the portal is "can't reach AppMage
      // Cloud", never the network library's own words as the reply.
      const token = await (refreshed ? this.account.refreshAccessToken() : this.account.accessToken()).catch((error) => {
        throw isNetworkError(error) || isOutageStatus(error?.status) ? networkUnreachable(this.errorLabel, error) : error;
      });
      if (!token) throw gatewayRefusal(401);
      const response = await super.fetchWithRetry(url, { ...init, headers: { ...(init?.headers || {}), Authorization: `Bearer ${token}` } }, options);
      if (response.status === 401 && !refreshed) {
        await response.body?.cancel?.().catch(() => {});
        refreshed = true;
        continue;
      }
      if ([401, 402, 403, 429, 503].includes(response.status)) {
        const body = await response.clone().json().catch(() => ({}));
        const refusal = gatewayRefusal(response.status, body, response.headers);
        if (refusal) throw refusal;
      }
      return response;
    }
  }

  /** The models this account's plan allows here (the gateway's usage answer). */
  async listModels() {
    const usage = await this.account.aiUsage();
    return (usage?.models || []).map((m) => m.id);
  }

  async verifyKey() {
    await this.account.aiUsage();
    return true;
  }

  async generateMusic() { throw new Error("AppMage Cloud does not offer music yet."); }
  async generateSoundEffect() { throw new Error("AppMage Cloud does not offer sound effects yet."); }
}
