// AgentNetworkProxy -- the only way out of the Assistant sandbox's network namespace
// (design §14).
//
// Listens on a unix socket that is bound into one sandbox. Inside, a bridge exposes it as
// 127.0.0.1:3128 (HTTP_PROXY / HTTPS_PROXY) and 127.0.0.1:1080 (ALL_PROXY, SOCKS5). It
// speaks HTTP CONNECT, plain absolute-URI HTTP and SOCKS5 CONNECT, and never terminates TLS.
// Each connection is checked against the sandbox's network mode:
//   allowlist -- the host must match the built-in registries or the profile's hosts;
//   all       -- any host;
// and in both, the resolved address must not be loopback, link-local or private unless the
// host is listed by its exact name (so "all" cannot reach the session's own local services).
// A refusal says which rule refused it, so the agent can tell the user.
import net from "node:net";
// availability-single-source: resolves a requested host to refuse private addresses (SSRF guard), not an online check
import dns from "node:dns/promises";
import { rm } from "node:fs/promises";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

/** Package registries and source hosts every allow-list includes (design §16). */
export const BUILT_IN_HOSTS = Object.freeze([
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org",
  "crates.io", "static.crates.io", "index.crates.io", "proxy.golang.org", "sum.golang.org",
  "github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com", "gitlab.com",
  "geo.mirror.pkgbuild.com", "archlinux.org", "*.archlinux.org", "appmage.online", "*.appmage.online",
]);

const HEAD_LIMIT = 16 * 1024;
const CONNECT_TIMEOUT_MS = 15000;

export function hostMatches(pattern, host) {
  const p = String(pattern).toLowerCase().replace(/:\d+$/u, "");
  const h = String(host).toLowerCase().replace(/\.$/u, "");
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export function isInternalAddress(address) {
  const a = String(address).toLowerCase();
  if (net.isIPv4(a)) {
    const [x, y] = a.split(".").map(Number);
    return x === 127 || x === 10 || x === 0 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127) || x >= 224;
  }
  if (net.isIPv6(a)) {
    if (a === "::1" || a === "::") return true;
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
    if (mapped) return isInternalAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/u.test(a);
  }
  return true;
}

export class AgentNetworkProxy extends BaseClass {
  /**
   * @param {{ socketPath: string, mode: "allowlist"|"all", hosts?: string[], threadId?: string, lookup?: Function }} options
   */
  constructor({ socketPath, mode, hosts = [], threadId = null, lookup = null, onRefused = null }, appServer = null) {
    super(appServer);
    this.onRefused = onRefused;
    this.socketPath = socketPath;
    this.mode = mode;
    this.hosts = [...BUILT_IN_HOSTS, ...hosts];
    this.exactHosts = new Set(hosts.filter((h) => !h.startsWith("*.")).map((h) => h.replace(/:\d+$/u, "")));
    this.threadId = threadId;
    this.lookup = lookup || ((host) => dns.lookup(host, { all: true }));
    this.server = null;
    this.sockets = new Set();
  }

  async start() {
    await rm(this.socketPath, { force: true });
    this.server = net.createServer((client) => this._accept(client));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => { this.server.off("error", reject); resolve(); });
    });
    return this;
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await rm(this.socketPath, { force: true }).catch(() => {});
  }

  /** @returns {Promise<{ok:true, address:string}|{ok:false, reason:string}>} */
  async check(host, port) {
    const name = String(host || "").toLowerCase().replace(/^\[|\]$/gu, "");
    if (!name || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "Malformed destination." };
    if (this.mode !== "all" && !this.hosts.some((p) => hostMatches(p, name))) {
      return { ok: false, reason: `${name} is not on this conversation's network allow-list (its permission profile decides which hosts are reachable).` };
    }
    let addresses;
    try {
      addresses = net.isIP(name) ? [{ address: name }] : await this.lookup(name);
    } catch (error) {
      return { ok: false, reason: `Could not resolve ${name}: ${error.code || error.message}` };
    }
    const usable = addresses.map((a) => a.address).filter((a) => this.exactHosts.has(name) || !isInternalAddress(a));
    if (!usable.length) return { ok: false, reason: `${name} resolves to a local or private address, which the sandbox never reaches unless the profile lists that exact host.` };
    return { ok: true, address: usable[0] };
  }

  _track(socket) {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
  }

  _accept(client) {
    this._track(client);
    let buffered = Buffer.alloc(0);
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered[0] === 0x05) {
        client.off("data", onData);
        this._socks(client, buffered).catch(() => client.destroy());
        return;
      }
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffered.length > HEAD_LIMIT) client.destroy();
        return;
      }
      client.off("data", onData);
      client.pause(); // held while the destination is checked; pipe() resumes it
      this._http(client, buffered.subarray(0, end + 4).toString("latin1"), buffered.subarray(end + 4)).catch(() => client.destroy());
    };
    client.on("data", onData);
  }

  _connect(address, port) {
    return new Promise((resolve, reject) => {
      const upstream = net.connect({ host: address, port, timeout: CONNECT_TIMEOUT_MS });
      upstream.once("connect", () => { upstream.setTimeout(0); resolve(upstream); });
      upstream.once("timeout", () => { upstream.destroy(); reject(new Error("timed out")); });
      upstream.once("error", reject);
    });
  }

  _log(host, port, allowed, reason) {
    this.log.info("Agent sandbox network", { threadId: this.threadId, host, port, allowed, ...(reason ? { reason } : {}) });
    if (!allowed) this.onRefused?.({ host, port, reason });
  }

  async _http(client, head, rest) {
    const [requestLine] = head.split("\r\n");
    const [method, target] = requestLine.split(" ");
    const refuse = (status, reason) => {
      const body = `Blocked by the Assistant sandbox: ${reason}\n`;
      client.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nX-AppMage-Sandbox: refused\r\nConnection: close\r\n\r\n${body}`);
    };
    let host;
    let port;
    let forwardHead = null;
    if (method === "CONNECT") {
      const m = String(target).match(/^\[?([^\]]+?)\]?:(\d+)$/u);
      if (!m) return refuse("400 Bad Request", "malformed CONNECT target");
      host = m[1]; port = Number(m[2]);
    } else {
      let url;
      try { url = new URL(target); } catch { return refuse("400 Bad Request", "only proxy requests with an absolute http:// URL are accepted"); }
      if (url.protocol !== "http:") return refuse("400 Bad Request", `${url.protocol} is not proxied this way; use HTTPS through CONNECT`);
      host = url.hostname; port = Number(url.port || 80);
      const lines = head.split("\r\n");
      lines[0] = `${method} ${url.pathname}${url.search} ${requestLine.split(" ")[2] || "HTTP/1.1"}`;
      forwardHead = lines.filter((line) => !/^proxy-/iu.test(line)).join("\r\n");
    }
    const verdict = await this.check(host, port);
    this._log(host, port, verdict.ok, verdict.ok ? null : verdict.reason);
    if (!verdict.ok) return refuse("403 Forbidden", verdict.reason);
    let upstream;
    try { upstream = await this._connect(verdict.address, port); } catch (error) { return refuse("502 Bad Gateway", `could not connect to ${host}:${port} (${error.message})`); }
    this._track(upstream);
    if (forwardHead) upstream.write(forwardHead);
    else client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length) upstream.write(rest);
    client.pipe(upstream).pipe(client);
  }

  async _socks(client, initial) {
    let buffer = initial;
    const waiters = [];
    const wake = () => waiters.splice(0).forEach((w) => w());
    const onData = (chunk) => { buffer = Buffer.concat([buffer, chunk]); wake(); };
    client.on("data", onData);
    client.on("close", wake);
    const need = async (n) => {
      while (buffer.length < n) {
        if (client.destroyed) throw new Error("closed");
        await new Promise((resolve) => waiters.push(resolve));
      }
    };
    await need(2);
    const methods = buffer[1];
    await need(2 + methods);
    buffer = buffer.subarray(2 + methods);
    client.write(Buffer.from([0x05, 0x00]));
    await need(5);
    const [, cmd, , atyp] = buffer;
    let host;
    let offset;
    if (atyp === 0x01) { await need(10); host = [...buffer.subarray(4, 8)].join("."); offset = 8; }
    else if (atyp === 0x03) { const len = buffer[4]; await need(5 + len + 2); host = buffer.subarray(5, 5 + len).toString("utf8"); offset = 5 + len; }
    else if (atyp === 0x04) { await need(22); host = buffer.subarray(4, 20).toString("hex").match(/.{4}/gu).join(":"); offset = 20; }
    else { client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); return; }
    const port = buffer.readUInt16BE(offset);
    client.off("data", onData);
    client.pause();
    const rest = buffer.subarray(offset + 2);
    const reply = (code) => Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
    if (cmd !== 0x01) { client.end(reply(0x07)); return; }
    const verdict = await this.check(host, port);
    this._log(host, port, verdict.ok, verdict.ok ? null : verdict.reason);
    if (!verdict.ok) { client.end(reply(0x02)); return; }
    let upstream;
    try { upstream = await this._connect(verdict.address, port); } catch { client.end(reply(0x05)); return; }
    this._track(upstream);
    client.write(reply(0x00));
    if (rest.length) upstream.write(rest);
    client.pipe(upstream).pipe(client);
  }
}
