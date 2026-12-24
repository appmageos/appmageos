// @appmage/app-sdk/server: the backend SDK of an installed (external) app.
//
// The app's backend runs in its own sandboxed user service (AppBackendHost in the session server
// starts it on first use through its socket, and it stops itself when idle). This module is what
// it imports; it is framework-free and has no dependencies. Any language can instead speak the
// socket protocol in ./protocol.js directly.
//
//   import { app } from "@appmage/app-sdk/server";
//   app.command("add-water", async ({ ml }, ctx) => { ...; return { total }; });
//   app.on("appearance", (settings) => { ... });         // needs "settings.read:appearance"
//   app.on("lifecycle", ({ phase }) => { ... });         // start | migrate-data | stop
//   await app.os.notify({ title: "Drink water" });       // needs the "notifications" permission
//   await app.secrets.set("api-key", value);             // this app's own keyring scope
//   const work = await app.session.busy({ label: "Saving the log" }); ... await work.release();
//   app.dataDir                                           // the only lasting writable folder ("/srv/data")
//   const res = await app.fetch("https://api.example.org/x"); // needs "network:api.example.org"
//
// The sandbox holds this app's package, its data folder, the SDK and the system libraries; the
// person's files, other programs and processes, devices and the network are not in it.
//
// Command input arrives already checked against the schema in app.json; the result must be
// JSON (at most 256 KB). Throw an Error with a `code` (e.g. "NOT_FOUND") for a clean failure.
import net from "node:net";
import { PROTOCOL_VERSION, FrameDecoder, encodeFrame, errorPayload } from "./protocol.js";

export const SDK_VERSION = 1;
const LIFECYCLE = "lifecycle";
const STOP_GRACE_MS = 2000;

function log(level, message, fields = {}) {
  process.stderr.write(`${JSON.stringify({ level, component: "app-sdk", message, ...fields })}\n`);
}

class Connection {
  constructor(backend, socket) {
    this.backend = backend;
    this.socket = socket;
    this.calls = new Map();
    this.decoder = new FrameDecoder((frame) => backend._onFrame(this, frame));
    socket.on("data", (chunk) => {
      try { this.decoder.push(chunk); } catch (error) { log("warn", "bad frame from host", { error: error.message }); socket.destroy(); }
    });
    socket.on("error", () => {});
    socket.on("close", () => backend._onClose(this));
  }

  send(frame) {
    if (!this.socket.destroyed) this.socket.write(encodeFrame(frame));
  }
}

export class AppBackend {
  constructor(env = process.env) {
    this.id = env.APPMAGE_APP_ID || null;
    this.version = env.APPMAGE_APP_VERSION || null;
    this.dataDir = env.APPMAGE_APP_DATA || env.HOME || null;
    this.idleMs = Math.max(1000, Number(env.APPMAGE_IDLE_MS) || 60_000);
    this.env = env;
    this._commands = new Map();
    this._listeners = new Map();
    this._connections = new Set();
    this._requests = new Map();
    this._nextRequest = 1;
    this._idleTimer = null;
    this._server = null;
    this._stopping = false;
    this.os = {
      /** Calls an OS RPC; the gate allows only what this app's granted permissions cover. */
      call: (method, params = {}) => this._request("os.call", { method, params }),
      /** Shows a notification as this app (permission "notifications"). */
      notify: ({ title, body = "", urgency } = {}) => this._request("notify", { title, body, urgency }),
    };
    this.secrets = {
      get: (name) => this._request("secrets.get", { name }),
      set: (name, value) => this._request("secrets.set", { name, value }),
      delete: (name) => this._request("secrets.delete", { name }),
      list: () => this._request("secrets.list", {}),
    };
    this.session = {
      /**
       * Tells the OS this backend is busy: a logout, restart or shutdown asks first and
       * can wait for it. kind "unsaved" | "interrupts" | "resumes". Released when the backend stops.
       */
      busy: async ({ label, kind = "interrupts", policy, ttlMs } = {}) => {
        const { id } = await this._request("session.busy", { label, kind, policy, ttlMs });
        return { id, release: () => this._request("session.release", { id }) };
      },
    };
  }

  /**
   * Fetches an https URL. A backend has no network of its own: the OS fetches for it, only from
   * the sites app.json names (permission "network:<host>", one per site), and asks the person the
   * first time. Throws with code PERMISSION_DENIED or NETWORK_NOT_ALLOWED otherwise. Returns a
   * standard Response. `fetch` itself is routed here when the app names a site.
   */
  async fetch(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const headers = init.headers instanceof Headers ? [...init.headers.entries()] : Array.isArray(init.headers) ? init.headers : Object.entries(init.headers || {});
    let body;
    let bodyBase64;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") body = init.body;
      else if (init.body instanceof URLSearchParams) body = init.body.toString();
      else bodyBase64 = Buffer.from(init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : init.body).toString("base64");
    }
    const answer = await this._request("net.fetch", { url, method: init.method || "GET", headers, body, bodyBase64, responseType: "base64" });
    const response = new Response(answer.status === 204 || answer.status === 304 || (init.method || "GET").toUpperCase() === "HEAD" ? null : Buffer.from(answer.bodyBase64 || "", "base64"),
      { status: answer.status, statusText: answer.statusText, headers: answer.headers });
    Object.defineProperty(response, "url", { value: answer.url });
    Object.defineProperty(response, "redirected", { value: Boolean(answer.redirected) });
    return response;
  }

  /** Registers the handler of a command declared in app.json with "handler": "backend". */
  command(name, handler) {
    if (typeof name !== "string" || typeof handler !== "function") throw new TypeError("app.command(name, async (input, ctx) => result)");
    this._commands.set(name, handler);
    return this;
  }

  /**
   * Subscribes to "lifecycle", or to changes of a settings group (appearance, locale, accessibility),
   * delivered while the person allows "settings.read:<group>".
   */
  on(topic, handler) {
    if (!this._listeners.has(topic)) this._listeners.set(topic, new Set());
    this._listeners.get(topic).add(handler);
    this._sendSubscriptions();
    return () => this.off(topic, handler);
  }

  off(topic, handler) {
    this._listeners.get(topic)?.delete(handler);
    if (!this._listeners.get(topic)?.size) this._listeners.delete(topic);
    this._sendSubscriptions();
  }

  /** Starts listening: on the socket systemd passed (fd 3), else on $APPMAGE_APP_SOCKET (tests, dev). */
  listen() {
    if (this._server) return this._server;
    this._server = net.createServer((socket) => this._accept(socket));
    this._server.on("error", (error) => { log("error", "listen failed", { error: error.message }); process.exitCode = 1; });
    const activated = Number(this.env.LISTEN_FDS) >= 1;
    if (activated) this._server.listen({ fd: 3 });
    else if (this.env.APPMAGE_APP_SOCKET) this._server.listen(this.env.APPMAGE_APP_SOCKET);
    else throw new Error("No socket: run under the AppMageOS app host (or set APPMAGE_APP_SOCKET)");
    process.once("SIGTERM", () => this.stop("terminated"));
    this._armIdle();
    this._emit(LIFECYCLE, { phase: "start" });
    return this._server;
  }

  /** Stops: tells "lifecycle" listeners (they get up to 2 s to save), closes and exits. */
  async stop(reason = "idle") {
    if (this._stopping) return;
    this._stopping = true;
    clearTimeout(this._idleTimer);
    await Promise.race([this._emit(LIFECYCLE, { phase: "stop", reason }), new Promise((r) => setTimeout(r, STOP_GRACE_MS))]);
    for (const connection of this._connections) connection.socket.destroy();
    this._server?.close();
    if (this.env.APPMAGE_APP_NO_EXIT !== "1") process.exit(0);
  }

  // ---- internals ---------------------------------------------------------------------------

  _accept(socket) {
    clearTimeout(this._idleTimer);
    this._connections.add(new Connection(this, socket));
  }

  _onClose(connection) {
    for (const call of connection.calls.values()) call.abort("connection closed");
    this._connections.delete(connection);
    for (const [id, pending] of this._requests) {
      if (pending.connection === connection) { this._requests.delete(id); pending.reject(Object.assign(new Error("The OS connection closed"), { code: "NOT_CONNECTED" })); }
    }
    this._armIdle();
  }

  _armIdle() {
    clearTimeout(this._idleTimer);
    if (this._connections.size) return;
    this._idleTimer = setTimeout(() => this.stop("idle"), this.idleMs);
    this._idleTimer.unref?.();
  }

  _topics() {
    return [...this._listeners.keys()].filter((t) => t !== LIFECYCLE);
  }

  _sendSubscriptions() {
    for (const connection of this._connections) if (connection.ready) connection.send({ t: "subscribe", topics: this._topics() });
  }

  async _emit(topic, data) {
    const handlers = [...(this._listeners.get(topic) || [])];
    await Promise.all(handlers.map(async (handler) => {
      try { await handler(data); } catch (error) { log("warn", "event handler failed", { topic, error: error.message }); }
    }));
  }

  _onFrame(connection, frame) {
    if (frame.t === "hello") {
      if (frame.v !== PROTOCOL_VERSION) { connection.send({ t: "reply", id: null, ok: false, error: { code: "PROTOCOL_VERSION", message: `Protocol ${PROTOCOL_VERSION} only` } }); return; }
      connection.ready = true;
      connection.send({ t: "ready", sdk: SDK_VERSION, commands: [...this._commands.keys()], topics: this._topics() });
      return;
    }
    if (frame.t === "call") { this._runCall(connection, frame); return; }
    if (frame.t === "cancel") { connection.calls.get(frame.id)?.abort("cancelled"); return; }
    if (frame.t === "event") { this._emit(frame.topic, frame.data); return; }
    if (frame.t === "reply") {
      const pending = this._requests.get(frame.id);
      if (!pending) return;
      this._requests.delete(frame.id);
      if (frame.ok) pending.resolve(frame.result);
      else pending.reject(Object.assign(new Error(frame.error?.message || "Refused"), { code: frame.error?.code || "REFUSED" }));
    }
  }

  async _runCall(connection, frame) {
    const handler = this._commands.get(frame.command);
    if (!handler) {
      connection.send({ t: "reply", id: frame.id, ok: false, error: { code: "UNKNOWN_COMMAND", message: `This backend has no handler for "${frame.command}".` } });
      return;
    }
    const controller = new AbortController();
    connection.calls.set(frame.id, controller);
    try {
      const result = await handler(frame.input ?? {}, { caller: frame.caller || null, signal: controller.signal });
      connection.send({ t: "reply", id: frame.id, ok: true, result: result === undefined ? null : result });
    } catch (error) {
      connection.send({ t: "reply", id: frame.id, ok: false, error: errorPayload(error) });
    } finally {
      connection.calls.delete(frame.id);
    }
  }

  _request(op, args) {
    const connection = [...this._connections].reverse().find((c) => c.ready && !c.socket.destroyed);
    if (!connection) return Promise.reject(Object.assign(new Error("Not connected to the OS (the backend is only reachable while it is in use)"), { code: "NOT_CONNECTED" }));
    const id = `a${this._nextRequest++}`;
    return new Promise((resolve, reject) => {
      this._requests.set(id, { resolve, reject, connection });
      connection.send({ t: "request", id, op, args });
    });
  }
}

export const app = new AppBackend();
// Granted sites only: the backend has no network; plain fetch() goes through the OS (app.fetch).
if (process.env.APPMAGE_NETWORK === "broker") globalThis.fetch = (input, init) => app.fetch(input, init);
// Listen once the importing module's top level has registered its commands.
if (process.env.APPMAGE_APP_NO_AUTOLISTEN !== "1") setTimeout(() => { try { app.listen(); } catch (error) { log("error", error.message); process.exitCode = 1; } }, 0);
