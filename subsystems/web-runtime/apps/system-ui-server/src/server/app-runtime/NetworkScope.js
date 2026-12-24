// App-spec §11.2 security 3: an installed app's backend reaches only the network
// its granted permission names.
//
// - A backend never has a network of its own (AppSandbox.js: PrivateNetwork=yes, AF_UNIX only).
// - "network:<host>", declared in app.json and allowed by the person: its fetch goes over the app
//   socket to the host, which fetches on its behalf here: https only,
//   port 443, the exact granted host (the same rule as the page's CSP connect-src), no IP
//   literals or credentials in the URL, each redirect hop checked again, and an address that
//   resolves to loopback, a private or link-local range refused (so a granted name cannot point
//   the app at the OS gateway or the LAN). The connection goes to the address that was checked,
//   never a second lookup (pinnedFetch), so DNS rebinding can't get past the check.
// - Anything else, a bare "network" included: nothing is fetched.
//
// Why not IPAddressAllow=/nftables: both need privileges (BPF, cgroup matching by root) that a
// user manager's transient unit does not have; PrivateNetwork works in user units.
// availability-single-source: resolves a granted host to refuse private addresses (SSRF and rebinding guard), not an online check
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { isInternalAddress, pinnedFetch } from "../helpers/vetted-fetch.js";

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
 * What the host may fetch for a backend: { mode: "none" | "domains", domains: [host] }. Only a
 * host that is both declared and granted counts; a bare "network" names no host.
 * @param {{ manifest?: { permissions?: string[] }, grants?: string[] }} app
 */
export function networkPolicy(app) {
  const declared = (Array.isArray(app?.manifest?.permissions) ? app.manifest.permissions : []).map(parts).filter(([name]) => name === "network");
  const granted = (Array.isArray(app?.grants) ? app.grants : []).map(parts).filter(([name]) => name === "network");
  if (!declared.length || !granted.length) return { mode: "none", domains: [] };
  const named = new Set(declaredHosts(app));
  const domains = [...new Set(granted.map(([, scope]) => normalizeHost(scope)).filter((host) => host && named.has(host)))].sort();
  return domains.length ? { mode: "domains", domains } : { mode: "none", domains: [] };
}

/** The sites the app's manifest names, whether or not the person allowed them. */
export function declaredHosts(app) {
  const names = (Array.isArray(app?.manifest?.permissions) ? app.manifest.permissions : []).map(parts).filter(([name]) => name === "network");
  return [...new Set(names.map(([, scope]) => normalizeHost(scope)).filter(Boolean))].sort();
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
const defaultFetch = (url, init, pin) => (pin ? pinnedFetch(url, init, pin) : globalThis.fetch(url, init));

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
      const url = checkUrl(current, policy.domains);
      const addresses = await lookup(url.hostname, { all: true, verbatim: true }).catch((error) => { throw problem("NETWORK_UNREACHABLE", `${url.hostname}: ${error.code || "could not be resolved"}`); });
      if (!addresses.length || addresses.some((a) => isInternalAddress(a.address))) {
        throw problem("NETWORK_NOT_ALLOWED", `${url.hostname} points at a local or private address; an app may reach only public sites.`);
      }
      // Connect to the address just checked, never a second lookup: a DNS answer that changes
      // in between (rebinding) can't send the request to a local or private address.
      const pin = { address: addresses[0].address, family: addresses[0].family || (net.isIPv6(addresses[0].address) ? 6 : 4) };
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

/** A response body of at most `limit` bytes, or RESULT_TOO_LARGE. */
export async function readLimited(response, limit) {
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
