// One classifier for AI failures (first-run-experience-and-connectivity.md §3, §4).
//
// A model call fails in a few ways a person must be told apart: the computer is offline or the
// service could not be reached (no HTTP answer at all), the service answered with an outage
// (5xx, a Cloudflare 52x, or an HTML page from a proxy or captive portal), or the account itself
// refused (billing, sign-in: model-account-health.js and the gateway's refusals). Providers raise
// coded errors from here; the turn turns the code into one plain, translated sentence. Response
// bodies never reach the person: they go to the log only.

/** Codes this module gives errors. PROVIDER_UNAVAILABLE is shared with the AppMage Cloud gateway's
 * own refusal (AppMageCloudProvider.gatewayRefusal) and model-account-health's SERVICE_BUSY. */
export const FAILURE = Object.freeze({
  NETWORK_UNREACHABLE: "NETWORK_UNREACHABLE",
  PROVIDER_UNAVAILABLE: "PROVIDER_UNAVAILABLE",
  BACKEND_UNREACHABLE: "BACKEND_UNREACHABLE",
  NO_AI_BACKEND: "NO_AI_BACKEND",
  LOCAL_MODEL_NOT_DOWNLOADED: "LOCAL_MODEL_NOT_DOWNLOADED",
  LOCAL_ONLY: "LOCAL_ONLY",
});

// Error codes a request raises when it never got an HTTP answer (Node's undici puts them on
// `cause`; Bun's fetch uses its own names).
const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket", "ConnectionTimeout",
]);
const NETWORK_TEXT = /socket connection was closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|getaddrinfo|fetch failed|network error|unable to connect|failed to open socket|connection refused|operation timed out|timed out/i;

/** True when the request never got an HTTP answer (no route, DNS, reset, timeout). A person's
 * Stop (AbortError) is not a network failure. */
export function isNetworkError(error, depth = 0) {
  if (!error || depth > 3) return false;
  if (error.code === FAILURE.NETWORK_UNREACHABLE) return true;
  if (error.name === "AbortError") return false;
  if (error.name === "TimeoutError") return true;
  if (typeof error.code === "string" && NETWORK_CODES.has(error.code)) return true;
  if (error.cause && isNetworkError(error.cause, depth + 1)) return true;
  return NETWORK_TEXT.test(String(error.message || (typeof error === "string" ? error : "")));
}

/** An HTML page (a proxy's, Cloudflare's or a captive portal's), never a model's answer. */
export function looksLikeHtml(body) {
  const text = String(body || "").slice(0, 2000);
  return /^\s*<(?:!doctype|html|head|body|\?xml)/i.test(text) || /<\/(?:html|body|title)>/i.test(text);
}

/** 5xx, including Cloudflare's 52x: the service is down or busy, not the person's account. */
export function isOutageStatus(status) {
  const n = Number(status);
  return Number.isInteger(n) && n >= 500 && n <= 599;
}

/** The provider could not be reached at all. The original error is kept as `cause` for the log. */
export function networkUnreachable(label, cause = null) {
  return Object.assign(new Error(`${label} could not be reached.`), { code: FAILURE.NETWORK_UNREACHABLE, provider: label, ...(cause ? { cause } : {}) });
}

/**
 * The error for an HTTP answer that was not ok. An outage (5xx/52x) or an HTML page becomes
 * PROVIDER_UNAVAILABLE with no body in it. Other refusals (4xx) keep the provider's detail on
 * the message (billing and context-limit checks read it) and on `body`; the person only ever sees
 * them through safeErrorText(), which drops it.
 */
export function providerHttpError(label, status, body = "", { stream = false } = {}) {
  if (isOutageStatus(status) || looksLikeHtml(body)) {
    // outage: a hiccup, skipped for a minute (model-account-health.accountCooldownMs), unlike the
    // AppMage Cloud gateway's own explicit "busy" refusal.
    return Object.assign(new Error(`${label} is unavailable right now (HTTP ${status}).`), { status, code: FAILURE.PROVIDER_UNAVAILABLE, provider: label, outage: true });
  }
  return Object.assign(new Error(`${label} ${stream ? "stream " : ""}API error: ${status} ${body}`), { status, body: String(body || "") });
}

/**
 * Text from an error that is safe to show: no HTML, no JSON or other bodies, no URLs or paths,
 * at most one short sentence. Used only for errors no code describes.
 */
export function safeErrorText(message) {
  let text = String(message || "");
  if (looksLikeHtml(text)) text = text.replace(/<[\s\S]*$/u, "");
  text = text
    .replace(/[{[][\s\S]*$/u, "") // a JSON body and everything after it
    .replace(/https?:\/\/\S+/giu, "")
    .replace(/(?:^|\s)\/(?:[\w.-]+\/)+[\w.-]*/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[:,;\s]+$/u, "");
  if (text.length > 160) text = `${text.slice(0, 157).replace(/\s+\S*$/u, "")}…`;
  return text;
}

/** The sentences, keyed by the English text (client/i18n dictionaries; serverText / t()). */
export const SENTENCES = Object.freeze({
  offline: "I can't reach the internet right now.",
  captivePortal: "This network needs you to sign in before I can reach the internet.",
  portalUnreachable: "I can't reach AppMage Cloud right now. Please try again in a moment.",
  providerUnreachable: "I can't reach your AI account right now. Please try again in a moment.",
  needsAccount: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.",
  localNotDownloaded: "The on-device model isn't downloaded yet. Download it in Settings › AI Models, or sign in to your AppMage Account.",
  localOnly: "Background work needs AppMage Cloud or your own AI account: the on-device model is too small for it. Sign in to your AppMage Account.",
  busy: "The AI service is busy right now. Please try again in a minute.",
  generic: "I ran into a problem completing that. You can try again, or rephrase your message.",
  genericWithDetail: "I ran into a problem completing that: {detail}. You can try again, or rephrase your message.",
});

/**
 * The sentence (English key + params) for a failure that is about reaching the service, or null
 * when the error is something else (billing and busy have their own sentences in the turn).
 * @param {any} error
 * @param {{ reason?: string }|null} readiness AssistantReadiness at the time (offline vs unreachable)
 * @returns {{ key: string, params?: object }|null}
 */
export function reachSentence(error, readiness = null) {
  const code = error?.code;
  const reason = readiness?.reason;
  const appMage = error?.provider === "AppMage Cloud" || /AppMage Cloud/u.test(String(error?.message || "")) || error?.providerId === "appmage-cloud";
  if (code === FAILURE.NO_AI_BACKEND) {
    if (reason === "offline") return { key: SENTENCES.offline };
    if (reason === "captive-portal") return { key: SENTENCES.captivePortal };
    if (reason === "portal-unreachable") return { key: SENTENCES.portalUnreachable };
    return { key: SENTENCES.needsAccount };
  }
  // A per-minute limit (ours or the provider's) that the one retry did not clear: never "API error: 429".
  // Allowance refusals (USAGE_LIMIT, POOL_EMPTY) have their own sentence and are answered before this.
  if (isBusy(error)) return { key: SENTENCES.busy };
  if (code === FAILURE.LOCAL_MODEL_NOT_DOWNLOADED) return { key: SENTENCES.localNotDownloaded };
  if (code === FAILURE.LOCAL_ONLY) return { key: SENTENCES.localOnly };
  if (code === FAILURE.BACKEND_UNREACHABLE || code === FAILURE.NETWORK_UNREACHABLE || isNetworkError(error)) {
    if (reason === "offline") return { key: SENTENCES.offline };
    if (reason === "captive-portal") return { key: SENTENCES.captivePortal };
    return { key: appMage ? SENTENCES.portalUnreachable : SENTENCES.providerUnreachable };
  }
  return null;
}

/** The sentence for any failure the turn has no more specific words for. */
export function genericSentence(error) {
  const detail = safeErrorText(error?.message);
  return detail ? { key: SENTENCES.genericWithDetail, params: { detail: detail.replace(/[.!?…]+$/u, "") } } : { key: SENTENCES.generic };
}

/** A 429 that is pacing, not an allowance refusal (RATE_LIMITED, PROVIDER_BUSY, or a bare 429). */
export function isBusy(error, depth = 0) {
  if (!error || depth > 4) return false;
  const body = String(error.body || "");
  if (Number(error.status) === 429 && !/USAGE_LIMIT|POOL_EMPTY/u.test(body) && !/USAGE_LIMIT|POOL_EMPTY/u.test(String(error.code || ""))) return true;
  return isBusy(error.cause, depth + 1);
}
