// One way for the session server to open an address somebody else supplied (a person, the Assistant, an
// app, a file): only http(s), never this machine or its local network, and always the address that was
// checked. A name is looked up once, the answer is judged, and the connection goes to that answer, so a name
// that resolves differently a moment later leads nowhere else. Each redirect starts again.
//
// `reach: "network"` also allows the person's own network (a media server at home), never this machine.
// scripts/check-server-fetches.mjs fails on a new server-side fetch of a supplied address that is not here.
// availability-single-source: resolves a requested host to refuse local addresses (SSRF guard), not an online check
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { Readable } from "node:stream";

const plain = (address) => String(address ?? "").trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/%.*$/u, "");

/** The 4 or 16 bytes of an address in any spelling, or null when it is none. */
export function addressBytes(address) {
  const text = plain(address);
  if (net.isIPv4(text)) return text.split(".").map(Number);
  if (!net.isIPv6(text)) return null;
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/u.exec(text);
  const [a, b, c, d] = tail ? tail[2].split(".").map(Number) : [];
  const groups = tail ? `${tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}` : text;
  const [head, rest] = groups.split("::");
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const all = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return all.flatMap((group) => { const n = Number.parseInt(group, 16); return [n >> 8, n & 255]; });
}

const starts = (bytes, prefix) => prefix.every((byte, i) => bytes[i] === byte);

/** "loopback" (this machine, or nowhere a request may go), "private" (its networks) or "public". */
export function addressKind(address) {
  const bytes = addressBytes(address);
  if (!bytes) return "loopback";
  if (bytes.length === 4) {
    const [a, b, c] = bytes;
    if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private";
    return (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113) ? "loopback" : "public";
  }
  // An IPv4 address inside an IPv6 one is judged as itself: mapped, compatible, translated (NAT64), 6to4.
  const zeros = (n) => bytes.slice(0, n).every((byte) => byte === 0);
  if (zeros(10) && bytes[10] === 255 && bytes[11] === 255) return addressKind(bytes.slice(12).join("."));
  if (zeros(8) && starts(bytes.slice(8), [255, 255, 0, 0])) return addressKind(bytes.slice(12).join("."));
  if (zeros(12)) return bytes.slice(12, 15).every((byte) => byte === 0) ? "loopback" : addressKind(bytes.slice(12).join("."));
  if (starts(bytes, [0, 0x64, 0xff, 0x9b])) return bytes.slice(4, 12).every((byte) => byte === 0) ? addressKind(bytes.slice(12).join(".")) : "loopback";
  if (starts(bytes, [0x20, 0x02])) return addressKind(bytes.slice(2, 6).join("."));
  if ((bytes[0] & 0xfe) === 0xfc) return "private";
  if (bytes[0] === 0xff || (bytes[0] === 0xfe && bytes[1] >= 0x80) || starts(bytes, [0x20, 0x01, 0x0d, 0xb8]) || starts(bytes, [0x20, 0x01, 0, 0])) return "loopback";
  return "public";
}

/** An address a device gives itself on its own cable or Wi-Fi (169.254.x.x, fe80::). */
const linkLocal = (address) => { const bytes = addressBytes(address) || []; return bytes.length === 4 ? starts(bytes, [169, 254]) : bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80; };

/** True for an address no request of a stranger's choosing may reach: this machine, its networks, nowhere. */
export const isInternalAddress = (address) => addressKind(address) !== "public";

/**
 * A request that connects to `pin.address` instead of looking the name up again; TLS still checks the
 * certificate against the name. Returns a fetch Response.
 */
export function pinnedFetch(url, init = {}, pin, { requestImpl = null } = {}) {
  const u = new URL(url);
  const secure = u.protocol === "https:";
  const host = u.hostname.replace(/^\[|\]$/gu, "");
  return new Promise((resolve, reject) => {
    const req = (requestImpl || (secure ? https : http).request)({
      protocol: u.protocol, host, ...(secure && !net.isIP(host) ? { servername: host } : {}), port: Number(u.port) || (secure ? 443 : 80), path: `${u.pathname}${u.search}`,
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
      const packed = { gzip: zlib.createGunzip, "x-gzip": zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }[String(headers.get("content-encoding") || "").toLowerCase()];
      let body = res;
      if (packed && !noBody) {
        body = res.pipe(packed());
        res.on("error", (error) => body.destroy(error));
        headers.delete("content-encoding"); headers.delete("content-length");
      }
      try {
        resolve(new Response(noBody ? null : Readable.toWeb(body), { status: res.statusCode, statusText: res.statusMessage || "", headers }));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(init.body || undefined);
  });
}

const refusal = (message) => Object.assign(new Error(message), { code: "ADDRESS_NOT_ALLOWED" });
export const lookUpAll = (host) => dns.lookup(host, { all: true });

/** Where one address leads: { url, pin }, or throws ADDRESS_NOT_ALLOWED / the lookup's own error. */
export async function vetAddress(address, { reach = "public", lookup = lookUpAll, allowHost = () => false } = {}) {
  let url;
  try { url = new URL(String(address)); } catch { throw refusal("Not a valid URL."); }
  if (!["http:", "https:"].includes(url.protocol)) throw refusal("Only http and https URLs can be fetched.");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  const found = net.isIP(host) ? [{ address: host }] : await lookup(host);
  const allowed = reach === "network" ? ["public", "private"] : ["public"];
  const fits = (entry) => allowHost(host) || allowed.includes(addressKind(entry.address));
  // One address that is not allowed refuses the name, whatever the others are. A device of the home network
  // (name.local) also announces a link-local address of its own: that one is passed over.
  const passedOver = (entry) => reach === "network" && host.endsWith(".local") && linkLocal(entry.address);
  const [use] = found.filter(fits);
  if (!use || !found.every((entry) => fits(entry) || passedOver(entry))) {
    throw Object.assign(refusal(`${host} is a local or private address.`), { host, internal: true });
  }
  return { url, pin: { address: use.address, family: net.isIPv6(plain(use.address)) ? 6 : 4 } };
}

/**
 * fetch() for a supplied address, with the checks above on every hop. The answer's `url` is the address that gave
 * it, after redirects, as fetch() has it. `ownOrigin`: a page on this machine the person installed as an app
 * ("http://localhost:3000"); that origin alone is reached there, a redirect to any other is judged as usual.
 * `httpsOnly`: every hop is https and carries no name or password.
 */
export async function vettedFetch(address, init = {}, { reach = "public", lookup, maxRedirects = 5, httpsOnly = false, fetchImpl = pinnedFetch, ownOrigin = null } = {}) {
  let current = String(address);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const { url, pin } = await vetAddress(current, { reach, ...(lookup ? { lookup } : {}), ...(ownOrigin && URL.canParse(current) && new URL(current).origin === ownOrigin ? { allowHost: () => true } : {}) });
    if (httpsOnly && (url.protocol !== "https:" || url.username || url.password)) throw refusal("Only plain https addresses can be fetched here.");
    const response = await fetchImpl(url.href, { ...init, redirect: "manual" }, pin);
    const next = [301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location");
    if (!next) return Object.defineProperties(response, { url: { value: url.href, configurable: true }, redirected: { value: hop > 0, configurable: true } });
    await response.body?.cancel?.().catch?.(() => {});
    current = new URL(next, url).href;
  }
  throw refusal(`More than ${maxRedirects} redirects.`);
}
