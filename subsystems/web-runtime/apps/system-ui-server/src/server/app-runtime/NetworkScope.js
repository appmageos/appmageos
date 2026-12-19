// App-spec §11.2 security 3: an installed app's backend reaches only the network
// its granted permission names.
//
// - "network" (unscoped, declared and granted): the backend gets the network directly.
// - "network:<host>" grants: the backend has no network at all (PrivateNetwork=yes, AF_UNIX only).
//   Its fetch goes over the app socket to the host, which fetches on its behalf here: https only,
//   port 443, the exact granted host (the same rule as the page's CSP connect-src), no IP
//   literals or credentials in the URL, each redirect hop checked again, and an address that
//   resolves to loopback, a private or link-local range refused (so a granted name cannot point
//   the app at the OS gateway or the LAN). The connection goes to the address that was checked,
//   never a second lookup (pinnedHttpsFetch), so DNS rebinding can't get past the check.
// - Neither: no network.
//
// Why not IPAddressAllow=/nftables: both need privileges (BPF, cgroup matching by root) that a
// user manager's transient unit does not have; PrivateNetwork works in user units.
// availability-single-source: resolves a granted host to refuse private addresses (SSRF and rebinding guard), not an online check
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import https from "node:https";
import { Readable } from "node:stream";

export const NET_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const NET_MAX_REQUEST_BYTES = 1024 * 1024;
export const NET_MAX_REDIRECTS = 5;
export const NET_TIMEOUT_MS = 30_000;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
// Headers an app may not set: they name the connection, not the request.
const DROPPED_HEADERS = new Set(["host", "connection", "proxy-authorization", "proxy-connection", "transfer-encoding", "upgrade", "te", "keep-alive", "content-length"]);
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;

const problem = (code, message) => Object.assign(new Error(message), { code });

const parts = (value) => { const s = String(value); const i = s.indexOf(":"); return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)]; };

/** A grant/manifest host in the one form URLs are compared in (lower case, punycode, no dot at the end). */
export function normalizeHost(host) {
  const raw = String(host || "").trim().replace(/\.$/u, "");
  if (!raw || /[/:@?#\s*]/u.test(raw)) return null;
  let ascii;
  try { ascii = new URL(`https://${raw}/`).hostname; } catch { return null; }
  if (net.isIP(ascii.replace(/^\[|\]$/gu, ""))) return null;
  return HOST.test(ascii) ? ascii : null;
}

/**
 * The backend's network: { mode: "none" | "domains" | "all", domains: [host] }.
 * @param {{ manifest?: { permissions?: string[] }, grants?: string[] }} app
 */
export function networkPolicy(app) {
  const declared = (Array.isArray(app?.manifest?.permissions) ? app.manifest.permissions : []).map(parts).filter(([name]) => name === "network");
  const granted = (Array.isArray(app?.grants) ? app.grants : []).map(parts).filter(([name]) => name === "network");
  if (!declared.length || !granted.length) return { mode: "none", domains: [] };
  const declaredAll = declared.some(([, scope]) => scope === null);
  if (declaredAll && granted.some(([, scope]) => scope === null)) return { mode: "all", domains: [] };
  const declaredHosts = new Set(declared.map(([, scope]) => normalizeHost(scope)).filter(Boolean));
  const domains = [...new Set(granted.map(([, scope]) => normalizeHost(scope)).filter((host) => host && (declaredAll || declaredHosts.has(host))))].sort();
  return domains.length ? { mode: "domains", domains } : { mode: "none", domains: [] };
}

/**
 * Checks one URL against the granted hosts. Returns the parsed URL or throws NETWORK_NOT_ALLOWED.
 * @param {string} value
 * @param {string[]} domains normalized hosts
 */
export function checkUrl(value, domains) {
  let url;
  try { url = new URL(String(value)); } catch { throw problem("INVALID_URL", `Not a URL: ${String(value).slice(0, 200)}`); }
  const refuse = (why) => { throw problem("NETWORK_NOT_ALLOWED", `${url.protocol}//${url.host}: ${why}`); };
  if (url.protocol !== "https:") refuse("only https is allowed");
  if (url.username || url.password) refuse("no credentials in the URL");
  if (url.port && url.port !== "443") refuse("only port 443 is allowed");
  const host = url.hostname.replace(/\.$/u, "");
  if (net.isIP(host.replace(/^\[|\]$/gu, ""))) refuse("an address, not a name; the app may reach only the sites it was granted");
  if (!domains.includes(host)) refuse(`not a site this app was granted (granted: ${domains.join(", ") || "none"})`);
  return url;
}

/** True for addresses an app must never reach through a granted name: loopback, private, link-local, CGNAT, multicast, unspecified. */
export function isInternalAddress(address) {
  const ip = String(address || "").replace(/^\[|\]$/gu, "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(ip);
  if (mapped) return isInternalAddress(mapped[1]);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    return ip === "::" || ip === "::1" || /^f[cd]/u.test(ip) || /^fe[89ab]/u.test(ip) || /^ff/u.test(ip) || /^64:ff9b:1:/u.test(ip) || /^2001:db8:/u.test(ip);
  }
  return true;
}

function cleanHeaders(headers) {
  const out = {};
  const entries = Array.isArray(headers) ? headers : Object.entries(headers && typeof headers === "object" ? headers : {});
  for (const [name, value] of entries.slice(0, 64)) {
    const key = String(name).toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/u.test(key) || DROPPED_HEADERS.has(key)) continue;
    out[key] = String(value).slice(0, 8192).replace(/[\r\n]/gu, " ");
  }
  return out;
}

/**
 * Fetches for an app backend that holds "network:<host>" grants (the "net.fetch" request).
 * args: { url, method, headers, body (string), bodyBase64, responseType: "text" | "base64" }.
 * Returns { ok, status, statusText, url, headers, body | bodyBase64, redirected }.
 */
/**
 * An https request that connects to `pin.address` (the address the broker already checked)
 * instead of resolving the name again, while TLS still verifies the certificate against the
 * host name (SNI and identity check). Returns a fetch Response.
 */
export function pinnedHttpsFetch(url, init = {}, pin, { requestImpl = https.request } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = requestImpl({
      protocol: "https:", host: u.hostname, servername: u.hostname, port: Number(u.port) || 443, path: `${u.pathname}${u.search}`,
      method: init.method || "GET", headers: { ...(init.headers || {}), host: u.host }, signal: init.signal,
      lookup: (_hostname, options, callback) => {
        const cb = typeof options === "function" ? options : callback;
        if (options && typeof options === "object" && options.all) return cb(null, [{ address: pin.address, family: pin.family }]);
        return cb(null, pin.address, pin.family);
      },
    }, (res) => {
      const headers = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const noBody = [101, 204, 205, 304].includes(res.statusCode) || init.method === "HEAD";
      if (noBody) res.resume();
      try {
        resolve(new Response(noBody ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage || "", headers }));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(init.body || undefined);
  });
}

const defaultFetch = (url, init, pin) => (pin ? pinnedHttpsFetch(url, init, pin) : globalThis.fetch(url, init));

export async function brokerFetch(app, args = {}, { fetchImpl = defaultFetch, lookup = dnsLookup, timeoutMs = NET_TIMEOUT_MS, log = null } = {}) {
  const policy = networkPolicy(app);
  if (policy.mode === "none") throw problem("PERMISSION_DENIED", `"${app?.manifest?.name || app?.id}" has no network permission.`);
  const method = String(args.method || "GET").toUpperCase();
  if (!METHODS.has(method)) throw problem("INVALID_COMMAND_INPUT", `net.fetch: method ${method.slice(0, 16)} is not allowed.`);
  let body;
  if (typeof args.bodyBase64 === "string") body = Buffer.from(args.bodyBase64, "base64");
  else if (args.body !== undefined && args.body !== null) body = Buffer.from(String(args.body), "utf8");
  if (body && body.length > NET_MAX_REQUEST_BYTES) throw problem("PAYLOAD_TOO_LARGE", `net.fetch: a request body of at most ${NET_MAX_REQUEST_BYTES} bytes.`);
  if (body && (method === "GET" || method === "HEAD")) throw problem("INVALID_COMMAND_INPUT", `net.fetch: ${method} takes no body.`);
  const headers = cleanHeaders(args.headers);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = String(args.url || "");
    let currentMethod = method;
    let currentBody = body;
    for (let hop = 0; hop <= NET_MAX_REDIRECTS; hop += 1) {
      const url = policy.mode === "all" ? new URL(current) : checkUrl(current, policy.domains);
      let pin;
      if (policy.mode === "domains") {
        const addresses = await lookup(url.hostname, { all: true, verbatim: true }).catch((error) => { throw problem("NETWORK_UNREACHABLE", `${url.hostname}: ${error.code || "could not be resolved"}`); });
        if (!addresses.length || addresses.some((a) => isInternalAddress(a.address))) {
          throw problem("NETWORK_NOT_ALLOWED", `${url.hostname} points at a local or private address; an app may reach only public sites.`);
        }
        // Connect to the address just checked, never a second lookup: a DNS answer that changes
        // in between (rebinding) can't send the request to a local or private address.
        pin = { address: addresses[0].address, family: addresses[0].family || (net.isIPv6(addresses[0].address) ? 6 : 4) };
      }
      const response = await fetchImpl(url.href, { method: currentMethod, headers, body: currentBody, redirect: "manual", signal: controller.signal }, pin);
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location")) {
        if (hop === NET_MAX_REDIRECTS) throw problem("TOO_MANY_REDIRECTS", `More than ${NET_MAX_REDIRECTS} redirects from ${String(args.url).slice(0, 200)}.`);
        current = new URL(response.headers.get("location"), url).href;
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) { currentMethod = "GET"; currentBody = undefined; }
        await response.body?.cancel?.().catch?.(() => {});
        continue;
      }
      const buffer = await readLimited(response, NET_MAX_BODY_BYTES);
      log?.info?.("AppBackend net.fetch", { app: app.id, host: url.hostname, method: currentMethod, status: response.status, bytes: buffer.length, hops: hop });
      const out = { ok: response.ok, status: response.status, statusText: response.statusText || "", url: url.href, redirected: hop > 0,
        headers: Object.fromEntries([...response.headers.entries()].filter(([k]) => k !== "set-cookie").slice(0, 64)) };
      if (args.responseType === "base64") out.bodyBase64 = buffer.toString("base64");
      else out.body = buffer.toString("utf8");
      return out;
    }
    throw problem("TOO_MANY_REDIRECTS", "Too many redirects.");
  } catch (error) {
    if (error.name === "AbortError") throw problem("REQUEST_TIMEOUT", `net.fetch: no answer within ${timeoutMs} ms.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readLimited(response, limit) {
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw problem("RESULT_TOO_LARGE", `The answer is over ${limit} bytes.`);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw problem("RESULT_TOO_LARGE", `The answer is over ${limit} bytes.`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
