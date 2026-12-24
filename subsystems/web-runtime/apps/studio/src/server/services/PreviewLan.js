// The LAN listener for shared preview links (Studio UI spec §6 step 3). Off by default: it runs only while the
// setting is on or a live link was made for the LAN, and it is bound to this machine's LAN address (never 0.0.0.0).
// It answers exactly one kind of request: GET/HEAD /p/<token>/<path>, where the token opens a live link and the
// path is a preview file of that link's document (PreviewLive.resolve). Everything else is 404, a bad, expired or
// revoked token is 404 too (no oracle), and repeated misses from one address are slowed down (429).
import http from "node:http";
import os from "node:os";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { contentType, CONTENT_TYPES, sseFrame } from "./PreviewLive.js";
import { refuseOtherHosts } from "../../../../user-session-server/src/shared/own-host.js";

const CSP = "default-src 'self' 'unsafe-inline' blob: data:; connect-src 'self' blob: data:; img-src 'self' blob: data:; media-src 'self' blob:; frame-src 'self'";
const MISSES_PER_MINUTE = 30;
const LINK_CACHE_MS = 30_000;          // a cached lookup is also renewed this often (a link expiring by time)
const COMPRESS_MIN = 1024, COMPRESS_MAX_FILE = 4 * 1024 * 1024;
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);

/** Text is compressed (html, js, css, json, svg, plain); media never is (already compressed, and ranges must stay byte ranges). */
export const compressible = type => /^(text\/|application\/json|image\/svg\+xml)/.test(String(type));

/** The encoding to answer with for an Accept-Encoding header: "br", "gzip" or null. */
export function pickEncoding(header) {
  const h = String(header ?? "").toLowerCase();
  const ok = name => new RegExp(`(^|[,\\s])${name}(;q=(?!0(\\.0*)?(,|$))[\\d.]+)?(\\s*(,|$))`).test(h);
  return ok("br") ? "br" : ok("gzip") ? "gzip" : null;
}

/** A text body compressed for the request (headers updated), or as it is. */
export async function encodeBody(req, headers, buf) {
  if (buf.length < COMPRESS_MIN || !compressible(headers["Content-Type"])) return buf;
  const enc = pickEncoding(req.headers["accept-encoding"]);
  headers.Vary = "Accept-Encoding";
  if (!enc) return buf;
  const out = enc === "br" ? await brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }) : await gzip(buf, { level: 6 });
  headers["Content-Encoding"] = enc;
  return out;
}

/** This machine's LAN addresses (private IPv4, not loopback), first one first. */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const list of Object.values(interfaces)) for (const a of list ?? []) {
    if (a.family !== "IPv4" && a.family !== 4) continue;
    if (a.internal) continue;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) out.push(a.address);
  }
  return out;
}

/** Split /p/<token>/<relative>, or null. Same path rules as the session route. */
export function parseLanPath(pathname) {
  const m = /^\/p\/([A-Za-z0-9_-]{32,64})\/(.+)$/.exec(pathname);
  if (!m) return null;
  const relative = m[2];
  if (relative.includes("\0") || relative.includes("\\") || relative.split("/").some(p => p === ".." || p === "." || p === "")) return null;
  return { token: m[1], relative };
}

/** Parse a single bytes range against a size: {start, end}, "invalid", or null (no range). */
export function byteRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start, end;
  if (m[1] === "") { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(size - 1, Number(m[2])); }
  return start > end || start >= size ? "invalid" : { start, end };
}

export const fileEtag = (size, mtimeMs) => `"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;

export class PreviewLan {
  /** @param {{links: import("./PreviewLinks.js").PreviewLinks, live: import("./PreviewLive.js").PreviewLive, log?: object}} options */
  constructor({ links, live, log }) {
    this.links = links;
    this.live = live;
    this.log = log;
    this.server = null;
    this.address = null;
    this.port = null;
    this.misses = new Map(); // remote address -> {count, since}
    this.linkCache = new Map(); // token -> {spec, at}: many requests at once (a page fetching in parallel) look up once
  }

  /**
   * The link a token opens (PreviewLinks.resolve and the LAN rule), looked up once per change of the links file:
   * many requests at once (a page fetching on several connections) share one lookup, and a revoke or a change of the
   * LAN setting (a write of the file) takes effect at the next request. Null when closed.
   */
  async linkFor(token) {
    const version = await stat(this.links.file).then(st => `${st.mtimeMs}:${st.size}`, () => "none");
    const hit = this.linkCache.get(token);
    if (hit && hit.version === version && Date.now() - hit.at < LINK_CACHE_MS) return hit.spec;
    const p = (async () => {
      const spec = await this.links.resolve(token);
      // a link not made for the LAN opens here only while the LAN setting is on
      return spec && (spec.lan || (await this.links.read()).settings.lan) ? spec : null;
    })();
    this.linkCache.set(token, { spec: p, at: Date.now(), version });
    if (this.linkCache.size > 256) this.linkCache.clear();
    try { return await p; } catch (err) { this.linkCache.delete(token); throw err; }
  }

  /** Start or stop to match the links and the setting. Returns where it listens (or null). */
  async reconcile({ addresses = lanAddresses() } = {}) {
    const { on, port } = await this.links.lanWanted();
    const address = addresses[0] ?? null;
    if (!on || !address) { await this.stop(); return null; }
    if (this.server && this.address === address && this.wanted === port) return this.where();
    await this.stop();
    await this.start(address, port);
    return this.where();
  }

  where() { return this.server ? { address: this.address, port: this.port, base: `http://${this.address}:${this.port}/p/` } : null; }

  start(address, port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => { if (refuseOtherHosts(req, res, [address])) return; this.handle(req, res).catch(err => { this.log?.warn?.("preview LAN request failed", { error: err.message }); if (!res.headersSent) res.writeHead(500).end(); else res.destroy(); }); });
      server.requestTimeout = 30_000;
      server.headersTimeout = 10_000;
      server.once("error", reject);
      server.listen(port, address, () => {
        server.off("error", reject);
        // port 0 asks the system for a free one (tests); `wanted` is the setting it was started for
        this.server = server; this.address = address; this.wanted = port; this.port = server.address().port;
        this.log?.info?.("preview LAN listener on", { address, port });
        resolve();
      });
    });
  }

  async stop() {
    const s = this.server;
    this.server = null; this.address = null; this.port = null;
    if (s) await new Promise(r => { s.close(() => r()); s.closeAllConnections?.(); });
  }

  miss(req, res, status = 404) {
    const who = req.socket.remoteAddress ?? "?";
    const now = Date.now();
    const m = this.misses.get(who);
    if (!m || now - m.since > 60_000) this.misses.set(who, { count: 1, since: now });
    else m.count++;
    if (this.misses.size > 1024) this.misses.clear();
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(status === 405 ? "" : "Not found");
  }

  throttled(req) {
    const m = this.misses.get(req.socket.remoteAddress ?? "?");
    return Boolean(m && Date.now() - m.since <= 60_000 && m.count >= MISSES_PER_MINUTE);
  }

  async handle(req, res) {
    if (this.throttled(req)) { res.writeHead(429, { "Retry-After": "60" }).end(); return; }
    if (req.method !== "GET" && req.method !== "HEAD") return this.miss(req, res, 405);
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, "http://lan").pathname); } catch { return this.miss(req, res); }
    const parts = parseLanPath(pathname);
    if (!parts) return this.miss(req, res);
    const spec = await this.linkFor(parts.token);
    if (!spec) return this.miss(req, res);
    const out = await this.live.resolve(spec, parts.relative);
    if (!out) return this.miss(req, res);
    const headers = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": "*", "Cache-Control": out.cache ?? "no-cache" };
    if (out.retryAfter) headers["Retry-After"] = String(out.retryAfter);
    if (out.json !== undefined) { const h = { ...headers, "Content-Type": CONTENT_TYPES[".json"] }; this.send(req, res, out.status ?? 200, h, await encodeBody(req, h, Buffer.from(JSON.stringify(out.json)))); return; }
    if (out.events) { this.events(req, res, spec, headers); return; }
    if (out.text !== undefined) {
      if (out.type.startsWith("text/html")) headers["Content-Security-Policy"] = CSP;
      const h = { ...headers, "Content-Type": out.type };
      this.send(req, res, out.status ?? 200, h, await encodeBody(req, h, Buffer.from(out.text)));
      return;
    }
    const { size, mtimeMs } = await stat(out.file);
    headers["Content-Type"] = contentType(out.file);
    headers["Accept-Ranges"] = "bytes";
    // a strong validator: browsers cache range responses (and reuse a prefetched whole file for them) only with one
    const etag = fileEtag(size, mtimeMs);
    headers.ETag = etag;
    headers["Last-Modified"] = new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers).end(); return; }
    if (req.headers["if-range"] && req.headers["if-range"] !== etag) delete req.headers.range;
    if (out.file.endsWith(".html")) headers["Content-Security-Policy"] = CSP;
    // a small text file (the player's modules, a page's data) goes compressed and whole; media keeps its byte ranges
    if (compressible(headers["Content-Type"]) && !req.headers.range && size <= COMPRESS_MAX_FILE && pickEncoding(req.headers["accept-encoding"])) {
      const enc = pickEncoding(req.headers["accept-encoding"]);
      headers.ETag = `${etag.slice(0, -1)}-${enc}"`;
      if (req.headers["if-none-match"] === headers.ETag) { res.writeHead(304, headers).end(); return; }
      this.send(req, res, 200, headers, await encodeBody(req, headers, await readFile(out.file)));
      return;
    }
    const range = byteRange(req.headers.range, size);
    if (range === "invalid") { res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end(); return; }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.writeHead(range ? 206 : 200, { ...headers, "Content-Length": String(size ? end - start + 1 : 0), ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
    if (req.method === "HEAD" || !size) { res.end(); return; }
    createReadStream(out.file, { start, end }).on("error", () => res.destroy()).pipe(res);
  }

  /** The push (PreviewLive.subscribe) as server-sent events, until the page goes away. */
  events(req, res, spec, headers) {
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    if (req.method === "HEAD") { res.end(); return; }
    req.socket.setTimeout?.(0);
    res.write("retry: 2000\n\n");
    const off = this.live.subscribe(spec, (event, data) => res.write(sseFrame(event, data)));
    const close = () => off();
    req.on("close", close);
    res.on("error", close);
  }

  send(req, res, status, headers, body) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    res.writeHead(status, { ...headers, "Content-Length": String(buf.length) });
    res.end(req.method === "HEAD" ? undefined : buf);
  }
}

export const LAN_PATH_PREFIX = "/p/";
export const lanUrl = (where, token) => (where ? `${where.base}${token}/index.html` : null);
