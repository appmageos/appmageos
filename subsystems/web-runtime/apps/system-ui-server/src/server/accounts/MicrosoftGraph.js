import { accountHttp } from "./accountHttp.js";

/** Longer than this nobody waits here: the caller gets `.retryAfterMs` and tries again later. */
const LONGEST_WAIT_MS = 4000;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Requests to Microsoft Graph for one account, for Mail, Calendar and Contacts alike. It renews the sign-in when it has to and
 * waits when Microsoft asks for a moment. A POST is never repeated when its answer is missing or a server error: it may have worked.
 */
export class MicrosoftGraph {
  /**
   * @param {object} deps
   * @param {import("./providers/MicrosoftProvider.js").default} deps.provider renews the sign-in
   * @param {object} deps.credentials { accessToken, refreshToken, expiresAt }
   * @param {(renewed: object) => Promise<void>} [deps.onTokenRefreshed] keeps the renewed sign-in
   * @param {string} [deps.baseUrl] the Graph service, with its version; tests use their own
   */
  constructor({ provider, credentials, onTokenRefreshed = null, baseUrl = provider.graphUrl }) {
    Object.assign(this, { provider, credentials: credentials || {}, onTokenRefreshed, baseUrl });
  }

  /** The address of a path, or of a next/delta link; the sign-in goes to no other server than Graph. */
  _address(place) {
    const base = new URL(this.baseUrl);
    const url = /^https?:/iu.test(place) ? new URL(place) : new URL(`${base.pathname.replace(/\/$/u, "")}/${place.replace(/^\//u, "")}`, base);
    if (url.origin !== base.origin || url.username || url.password) throw Object.assign(new Error("Microsoft's answer names another server"), { code: "FOREIGN_LINK" });
    return url.href;
  }

  async _renew() {
    this._renewing ||= (async () => {
      const renewed = await this.provider.refreshToken(null, this.credentials);
      this.credentials = { ...this.credentials, ...renewed };
      await this.onTokenRefreshed?.(renewed);
    })().finally(() => { this._renewing = null; });
    return this._renewing;
  }

  /**
   * @param {string} method GET, POST, PATCH, PUT or DELETE
   * @param {string} place a path below the base ("me/messages?$top=10"), or a link from an answer
   * @param {{ body?: any, headers?: object, timeoutMs?: number, bytes?: boolean }} [options] body: an object goes as JSON, a string or
   *   Buffer as it is; bytes: the answer is a Buffer (the content of a file)
   * @returns the JSON of the answer, {} when it is empty
   */
  async request(method, place, { body = null, headers = {}, timeoutMs = 20_000, bytes = false } = {}) {
    const address = this._address(place), asIs = body === null || typeof body === "string" || Buffer.isBuffer(body);
    if (!this.credentials.accessToken || (this.credentials.expiresAt && this.credentials.expiresAt < Date.now() + 30_000 && this.credentials.refreshToken)) await this._renew();
    for (let tries = 1, renewed = false; ; tries += 1) {
      const token = this.credentials.accessToken;
      try {
        const answer = await accountHttp(address, {
          method, timeoutMs, maxBytes: 160 * 1024 * 1024, body: asIs ? body : JSON.stringify(body),
          headers: { Accept: "application/json", ...(asIs ? {} : { "Content-Type": "application/json" }), ...headers, Authorization: `Bearer ${token}` }
        });
        if (bytes) return answer.body;
        return answer.body.length ? JSON.parse(answer.text) : {};
      } catch (error) {
        if (error instanceof SyntaxError) throw Object.assign(new Error("Microsoft's answer could not be read"), { code: "BAD_ANSWER", cause: error });
        if (error.status === 401 && !renewed) {
          renewed = true;
          if (this.credentials.accessToken === token) await this._renew(); // else another request has renewed it already
          continue;
        }
        // "Too many requests" was not carried out; a 503 or 504 may have been.
        const again = error.status === 429 || (method !== "POST" && (error.status === 503 || error.status === 504));
        const wait = error.retryAfterMs ?? 500 * tries;
        if (!again || tries >= 3 || wait > LONGEST_WAIT_MS) throw error;
        await pause(wait);
      }
    }
  }
}
