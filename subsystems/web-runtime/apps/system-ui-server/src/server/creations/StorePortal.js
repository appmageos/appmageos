// The device's client for the AppMageOS store in OSPortal (the portal's store API).
//   rpc(method, params)  StoreRpc over the portal's HTTP RPC, as the signed-in person (their session
//                        token, kept in their keyring by StoreAccount); never the operator surface
//   feed(path)           the public, read-only feeds under /public/app-center/store/
//   blocks(url)          streamed package bytes, also used by bytes() for individual chunks
// The portal address comes from OSSupernet.getPortalUrl() (the caller passes it in); nothing here
// picks its own default. Errors carry a code and a message a person can act on.
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
const STORE_METHODS = /^StoreRpc\.[A-Za-z]+$/u;
const FEED_PATH = /^[A-Za-z0-9._/-]{1,300}$/u;
const MAX_JSON = 16 * 1024 * 1024;

export class StorePortal {
  /**
   * @param {{ baseUrl: () => Promise<string>, token?: () => Promise<string|null>, fetchImpl?: typeof fetch, timeoutMs?: number }} options
   */
  constructor({ baseUrl, token = async () => null, fetchImpl = fetch, timeoutMs = 20_000 }) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async base() {
    const value = String(await this.baseUrl() || "").replace(/\/+$/u, "");
    if (!/^https?:\/\/[^/]+/u.test(value)) throw problem("STORE_UNAVAILABLE", "The AppMageOS store's address is not set on this computer.");
    // Listings, packages and the sign-in all come from here: only over a connection that proves who answers.
    const { protocol, hostname } = new URL(value);
    if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
      throw problem("STORE_INSECURE", "The AppMageOS store's address on this computer does not start with https, so nothing is loaded from it.");
    }
    return value;
  }

  async request(url, init = {}, { timeoutMs = this.timeoutMs } = {}) {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw problem("STORE_UNREACHABLE", `The AppMageOS store could not be reached (${error.name === "TimeoutError" ? "timed out" : error.message}). Check the network and try again.`);
    }
  }

  /** A StoreRpc method as the signed-in person. `auth: false` for AuthRpc.login only. */
  async rpc(method, params = {}, { auth = true, timeoutMs } = {}) {
    if (!STORE_METHODS.test(method) && method !== "AuthRpc.login" && method !== "AuthRpc.logout") throw problem("INVALID_COMMAND_INPUT", `Not a store method: ${method}`);
    const token = auth ? await this.token() : null;
    if (auth && !token) throw problem("STORE_SIGN_IN_REQUIRED", "Sign in to your AppMage Account first (App Center › My creations).");
    const response = await this.request(`${await this.base()}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-session-token": token } : {}) },
      body: JSON.stringify({ id: `d${Date.now().toString(36)}`, method, params }),
    }, { timeoutMs });
    const body = await response.json().catch(() => null);
    if (!body) throw problem("STORE_UNAVAILABLE", `The store answered ${response.status} without a result.`);
    if (body.error) {
      const message = String(body.error.message || body.error || "The store refused the request.");
      const code = body.error.code || body.error.data?.code
        || (/not (logged|signed) in|unauthori[sz]ed|session|authentication/iu.test(message) || response.status === 401 ? "STORE_SIGN_IN_REQUIRED" : "STORE_REFUSED");
      throw problem(code === "UNAUTHORIZED" ? "STORE_SIGN_IN_REQUIRED" : code, code === "STORE_SIGN_IN_REQUIRED" || code === "UNAUTHORIZED"
        ? "Your AppMageOS store sign-in has ended. Sign in again (App Center › My creations)." : message, { status: response.status });
    }
    return method === "AuthRpc.login" ? { ...body.result, sessionToken: body.sessionToken || body.result?.sessionToken || body.result?.token } : body.result;
  }

  /** A public feed (catalog.json, kill-list.json, apps/<id>/reviews.json, repo/...). */
  async feed(relPath) {
    if (!FEED_PATH.test(relPath) || relPath.includes("..")) throw problem("INVALID_COMMAND_INPUT", "Not a store feed path.");
    const response = await this.request(`${await this.base()}/public/app-center/store/${relPath}`);
    if (response.status === 404) throw problem("NOT_FOUND", "The store doesn't have that.");
    if (!response.ok) throw problem("STORE_UNAVAILABLE", `The store answered ${response.status}.`);
    const text = await response.text();
    if (text.length > MAX_JSON) throw problem("STORE_UNAVAILABLE", "The store's answer is too large.");
    try { return JSON.parse(text); } catch { throw problem("STORE_UNAVAILABLE", "The store's answer is not valid JSON."); }
  }

  /**
   * Bytes from the store itself (a package or a chunk). Only the path of `url` is used, always
   * against this computer's portal address, and only under the store's feeds: the store can't
   * point a download at another host.
   */
  async *blocks(url, { maxBytes, report } = {}) {
    const base = await this.base();
    const { pathname } = new URL(url, `${base}/`);
    if (!pathname.startsWith("/public/app-center/store/") || pathname.includes("/../")) {
      throw problem("BAD_PACKAGE", "The store pointed to a download outside the store; nothing was fetched.");
    }
    const response = await this.request(`${base}${pathname}`, { redirect: "error" }, { timeoutMs: 300_000 });
    if (response.status === 404) throw problem("NOT_FOUND", "The store no longer serves that file (it may have been pulled).");
    if (!response.ok) throw problem("STORE_UNAVAILABLE", `The store answered ${response.status}.`);
    if (!response.body) throw problem("BAD_PACKAGE", "The store returned an empty download.");
    // Catalogue size is the installed image. Only an unencoded response
    // length includes the signed envelope and is a reliable transfer total.
    const length = response.headers.has("content-encoding") ? null : Number(response.headers.get("content-length"));
    const total = Number.isSafeInteger(length) && length > 0 ? length : null;
    const tooLarge = () => problem("BAD_PACKAGE", "The download is larger than expected; nothing was installed.");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || total > maxBytes) {
      await response.body.cancel().catch(() => {});
      throw tooLarge();
    }
    let received = 0;
    report?.("download", 0, total);
    for await (const block of response.body) {
      received += block.byteLength;
      if (received > maxBytes || (total && received > total)) throw tooLarge();
      yield block;
      report?.("download", received, total);
    }
    if (!received || (total && received !== total)) throw problem("BAD_PACKAGE", "The Store download was incomplete.");
    if (!total) report?.("download", received, received);
  }

  async bytes(url, { maxBytes = 2 * 1024 * 1024 * 1024 } = {}) {
    const chunks = [];
    for await (const block of this.blocks(url, { maxBytes })) chunks.push(block);
    return Buffer.concat(chunks);
  }
}
