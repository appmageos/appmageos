// When an Online Accounts failure means the person has to sign in again (First-Run spec
// §2 rule 6: "A network failure is not an account failure").
//
// Only an explicit rejection from the provider does: an OAuth error answer (invalid_grant and its
// kin), an HTTP 401/403, a 400 that carries an OAuth error, or no refresh token to try with. A
// request that never got an answer (offline, DNS, timeout, reset), a server error (5xx) or a page
// that is not the provider's JSON (a Wi-Fi sign-in page) leaves the account as it is.

const OAUTH_REJECTIONS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "invalid_token", "access_denied", "invalid_scope", "consent_required", "interaction_required"]);

// Provider texts seen for those answers (Google: "Token has been expired or revoked."; Microsoft
// identity platform: AADSTS codes for an expired, revoked or consent-less grant).
const REJECTION_TEXT = /\b(invalid_grant|invalid_client|unauthorized_client|invalid_token)\b|expired or revoked|has been revoked|AADSTS(?:50173|50076|50078|65001|70000|70008|700082|700084|7000215)\b|No \w+ refresh token available|\bHTTP 40[13]\b/iu;

/** True only when the provider answered that these credentials are no longer accepted. */
export function isExplicitRejection(error) {
  if (!error) return false;
  const status = Number(error.status ?? error.statusCode ?? error.response?.status);
  const oauth = String(error.oauthError || error.error || "").toLowerCase();
  if (OAUTH_REJECTIONS.has(oauth)) return true;
  if (status === 401 || status === 403) return true;
  if (status === 400 && oauth) return true;
  if (Number.isFinite(status) && status >= 500) return false;
  return REJECTION_TEXT.test(String(error.message || ""));
}

/**
 * The error a provider's HTTP helper rejects with for an answer that is not 2xx: the status and the
 * OAuth error code ride along so isExplicitRejection does not have to guess from the text. With the answer's headers also
 * `.retryAfterMs`, when the server says how long to wait.
 */
export function providerAnswerError(statusCode, json, headers = null) {
  const message = json?.error_description || json?.error?.message || (typeof json?.error === "string" ? json.error : null) || `HTTP ${statusCode}`;
  const error = Object.assign(new Error(message), { status: statusCode, oauthError: typeof json?.error === "string" ? json.error : null, reason: json?.error?.status || null });
  if (typeof json?.error?.code === "string") error.code = json.error.code; // the service's own name for it (Microsoft Graph)
  const after = String(headers?.["retry-after"] ?? "").trim();
  const wait = /^\d+$/u.test(after) ? Number(after) * 1000 : after ? Date.parse(after) - Date.now() : NaN;
  if (Number.isFinite(wait)) error.retryAfterMs = Math.max(0, wait);
  return error;
}
