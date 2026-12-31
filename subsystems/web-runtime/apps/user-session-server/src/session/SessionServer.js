import { mkdir, chmod, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { EventEmitter } from "node:events";
import { EventTransport } from "./EventTransport.js";
import { RequestContext } from "./RequestContext.js";
import { RpcRouter, personsQuestion } from "./RpcRouter.js";
import { SocketIoCompatibility } from "./SocketIoCompatibility.js";
import { ServiceRegistry } from "./ServiceRegistry.js";
import { DEFAULT_LIMITS, MessageType, errorEnvelope, parseClientMessage, resultEnvelope, protocolError } from "../shared/protocol.js";
import { assertPermission } from "../shared/permissions.js";
import { INSTALLED_APP, LOGIN_SCREEN, PERSON, mayUse } from "../shared/audience.js";
import { validate } from "../runtime-kit/Validation.js";
import { HEALTH_ENDPOINT_PATH, READY_ENDPOINT_PATH, RPC_ENDPOINT_PATH, SESSION_ENDPOINT_PATH } from "../shared/constants.js";
import { grantGatewayAccess } from "./AccessControl.js";
import { OwnFiles } from "./OwnFiles.js";
import { OWN_FILES_PATH } from "../shared/own-files.js";
import { JobGrants } from "./JobGrants.js";
import { ACCESS, BYTES, headOf, makeInert, mediaTypeOf } from "../shared/inert-files.js";

// Direct, real-time evidence of event-loop stalls -- every other measurement
// this session (RPC timeouts firing late, ac-layoutEngine taking 3-79s with
// no matching cost in any instrumented code path) was *inferred* after the
// fact from timestamps, never observed directly. A setInterval(EXPECTED_MS)
// that actually fires MUCH later than expected proves the loop was blocked
// during that window, independent of which service/RPC/component was
// responsible -- and the "EVENT-LOOP-LAG:" tag makes it trivially
// correlatable against SERVICE-FAILURE and boot-timing lines in the same
// journal window.
const LAG_CHECK_MS = 200;
const LAG_LOG_THRESHOLD_MS = 150; // only log real stalls, not GC/scheduler jitter
// cpuMs: the process's own CPU time over the stalled interval. Close to the interval:
// our code was running (a real block). Far below it: the process was not running at all -- a
// loaded machine not scheduling it, or a sync wait in the kernel -- so look outside our code.
export function lagReport(intervalMs, cpuMicros, checkMs = LAG_CHECK_MS) {
  const lagMs = Math.round(intervalMs - checkMs);
  const cpuMs = Math.round(cpuMicros / 1000);
  return { lagMs, cpuMs, busy: cpuMs >= intervalMs * 0.6 };
}

function startEventLoopLagMonitor(logger) {
  let last = performance.now();
  let lastCpu = process.cpuUsage?.() || null;
  const timer = setInterval(() => {
    const now = performance.now();
    const interval = now - last;
    const lag = interval - LAG_CHECK_MS;
    last = now;
    const cpu = lastCpu ? process.cpuUsage(lastCpu) : null;
    lastCpu = process.cpuUsage?.() || null;
    if (lag >= LAG_LOG_THRESHOLD_MS) {
      const report = lagReport(interval, cpu ? cpu.user + cpu.system : 0);
      logger?.warn?.(`EVENT-LOOP-LAG: blocked for ~${report.lagMs}ms (${report.busy ? "running" : "not running"}, cpu ${report.cpuMs}ms)`, report);
    }
  }, LAG_CHECK_MS);
  timer.unref?.();
  return timer;
}

/** Session-socket endpoints only local session daemons may call (spec: desktop-shell-integration-architecture.md). */
export const DAEMON_ONLY_PATHS = Object.freeze(["/api/shortcut", "/api/notification", "/api/notification/close", "/api/tray"]);
export const DAEMON_ONLY_PREFIXES = Object.freeze(["/api/keyring/", "/api/boxes/"]);
export function isDaemonOnlyPath(pathname) {
  const path = String(pathname || "").replace(/\/+$/u, "") || "/";
  return DAEMON_ONLY_PATHS.includes(path) || DAEMON_ONLY_PREFIXES.some(prefix => `${path}/`.startsWith(prefix));
}

/** Who each `access` of a route (inert-files.js) stands for. */
const ROUTE_AUDIENCE = Object.freeze({ session: [PERSON], login: [PERSON, LOGIN_SCREEN], link: [PERSON, LOGIN_SCREEN, INSTALLED_APP] });

/** How long the services nobody waits for wait for a desktop and a panel to be drawn. */
export const LATER_SERVICES_MS = 12_000;
/** From a stick the desktop itself can take longer than that, and these services would slow it down further. */
export const LATER_SERVICES_LIVE_MS = 20_000;

export class SessionServer {
  constructor({ socketPath, authenticate, registry = new ServiceRegistry(), limits = {}, logger = console, inboundEvents = {}, gatewayUser = process.env.APPMAGE_GATEWAY_USER, ownerIdentity = null, ownFiles = null, isLive = async () => false } = {}) {
    if (typeof authenticate !== "function") throw new TypeError("SessionServer requires an authenticate(request) function");
    this.socketPath = socketPath;
    this.authenticate = authenticate;
    this.registry = registry;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.logger = logger;
    this.inboundEvents = new Map(Object.entries(inboundEvents));
    this.gatewayUser = gatewayUser;
    this.ownFiles = ownFiles;
    this.isLive = isLive;
    this.context = new RequestContext();
    // Jobs keep a scoped right to act after the window that started them closes.
    this.jobGrants = new JobGrants({ context: this.context, ownerIdentity });
    this.transport = new EventTransport({ limits: this.limits, logger });
    this.io = new SocketIoCompatibility(this.transport);
    this.ready = false;
    this.server = null;
    this.idleTimeout = null;
    this.httpHandlers = [];
    this.localEmitter = new EventEmitter();
    this.appServer = this.#createAppServerFacade();
    this.rpcRouter = new RpcRouter({
      registry, context: this.context, transport: this.transport, appServer: this.appServer,
      limits: this.limits, logger,
    });
    this.websocket = this.#createWebSocketHandlers();
    this.heartbeatTimer = null;
  }

  #startHeartbeat() {
    // Send application-level ping to all connected clients every 25 seconds.
    // The NativeTransport client responds with a pong frame, keeping the
    // gateway→session Unix socket alive and confirming the round-trip is intact.
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.transport.connectionCount === 0) return;
      const pingId = Date.now();
      for (const state of this.transport.connections()) {
        this.transport.send(state, { v: 1, type: "ping", id: pingId });
      }
    }, 25_000);
    this.heartbeatTimer.unref?.(); // don't prevent process exit
  }

  #stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  #checkIdle() {
    // The production runtime is owned by user-session-server@.service and is
    // stopped with user@UID. It must remain available while that user manager
    // exists; otherwise a quiet desktop loses its RPC socket after the grace
    // period and the next shell/app window can only render an error page.
    if (process.env.NODE_ENV === "production") return;
    if (this.transport.connectionCount === 0) {
      if (!this.idleTimeout) {
        const gracePeriod = 30000;
        this.idleTimeout = setTimeout(() => {
          this.logger.info("SessionServer: Idle timeout expired with 0 connections. Exiting...");
          this.stop().then(() => process.exit(0));
        }, gracePeriod);
      }
    } else {
      if (this.idleTimeout) {
        clearTimeout(this.idleTimeout);
        this.idleTimeout = null;
      }
    }
  }

  async initialize() {
    await this.registry.initialize(this.appServer);
    this.ready = true;
    this.appServer.eventManager.fireLocal("APP_INITIALIZED");
  }

  async listen() {
    if (!this.ready) await this.initialize();
    if (!this.socketPath) throw new Error("A Unix socket path is required");
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await chmod(dirname(this.socketPath), 0o700);
    // Unlink any stale socket from a previous run before binding.
    // Without this, Bun throws EADDRINUSE if the process exited without cleanup,
    // which causes Restart=on-failure to spin up a second instance whose
    // RuntimeDirectory cleanup can then wipe the first instance's sockets.
    await unlink(this.socketPath).catch(() => {});
    this.server = Bun.serve({
      unix: this.socketPath,
      fetch: this.fetch.bind(this),
      websocket: this.websocket,
      maxRequestBodySize: this.limits.maxMessageBytes,
    });
    await chmod(this.socketPath, 0o600);
    await grantGatewayAccess({ directory: dirname(this.socketPath), sockets: [this.socketPath], gatewayUser: this.gatewayUser });
    this.#startHeartbeat();
    this.#checkIdle();
    startEventLoopLagMonitor(this.logger);
    // The socket is now listening -- the desktop shell can connect and
    // paint. Deferred (non-boot-critical) services start AFTER the shell has
    // hydrated (OSDesktopInitService calls startDeferredServices() on the
    // panel's first paint, in a live session also the desktop's), so their synchronous init work can't starve the
    // shell's own hydration RPCs. Fallback timer covers headless / no-shell.
    this.startLaterServicesAnyway();
    return this;
  }

  /** On an installed system calls and messages can come in: these services don't wait longer there than they must. */
  startLaterServicesAnyway({ installedMs = LATER_SERVICES_MS, liveMs = LATER_SERVICES_LIVE_MS } = {}) {
    const start = () => this.registry.startDeferred?.().catch(err => {
      this.logger?.error?.("Deferred service startup failed", { error: err?.message });
    });
    const after = (ms, then) => { this._deferredFallback = setTimeout(then, ms); this._deferredFallback?.unref?.(); };
    after(installedMs, async () => {
      if (await this.isLive().catch(() => false)) after(liveMs - installedMs, start);
      else start();
    });
  }

  async fetch(request, server = this.server) {
    const { pathname } = new URL(request.url);
    if (pathname === HEALTH_ENDPOINT_PATH) return Response.json({ status: "ok" });
    if (pathname === READY_ENDPOINT_PATH) return Response.json({ status: this.ready ? "ready" : "starting" }, { status: this.ready ? 200 : 503 });

    // Keyring spec §7.1: daemon-only endpoints answer only local session daemons on this
    // socket (Wayfire key bindings, appmage-dbus-daemon.py), never a request the gateway proxied from
    // a web page (those always carry x-appmage-uid). One list, checked before any handler runs.
    if (isDaemonOnlyPath(pathname) && (request.headers.has("x-appmage-uid") || request.headers.has("x-appmage-gateway"))) {
      return Response.json({ success: false, error: "Forbidden" }, { status: 403 });
    }

    // The account's own files, for the gateway only (session/OwnFiles.js).
    if (pathname.startsWith(`${OWN_FILES_PATH}/`)) return (this.ownFiles ||= new OwnFiles()).handle(request);

    // Check custom HTTP route handlers registered via getFileServer()
    for (const { pattern, record, handler } of this.httpHandlers) {
      const params = matchPattern(pattern, pathname);
      if (params) {
        const refused = await this.#refuseRoute(request, record);
        if (refused) return refused;
        let responseResolve;
        const responsePromise = new Promise(resolve => { responseResolve = resolve; });
        const headers = new Headers();
        let statusCode = 200;
        let nextCalled = false;

        const res = {
          set(name, value) {
            if (typeof name === "object") {
              for (const [k, v] of Object.entries(name)) headers.set(k, v);
            } else {
              headers.set(name, value);
            }
            return this;
          },
          status(code) {
            statusCode = code;
            return this;
          },
          send(body) {
            if (record.bytes !== "system") makeInert(headers);
            responseResolve(new Response(body, { status: statusCode, headers }));
          },
          // Bytes the system did not write are sent inert, with the type their route declares or their
          // first bytes show, never the one their name suggests (shared/inert-files.js).
          sendFile(filePath) {
            return deliver(filePath).catch((error) => responseResolve(new Response(error.message, { status: 500 })));
          }
        };
        const deliver = async (filePath) => {
          headers.set("X-Content-Type-Options", "nosniff");
          if (record.bytes !== "system") {
            makeInert(headers);
            if (!headers.has("Content-Type")) headers.set("Content-Type", record.type || mediaTypeOf(await headOf(filePath)) || "application/octet-stream");
          }
          const file = Bun.file(filePath);
          const size = file.size;
          const rangeHeader = request.headers.get("range");

          if (rangeHeader && rangeHeader.startsWith("bytes=")) {
            const parts = rangeHeader.substring(6).split("-");
            let start = 0;
            let end = size - 1;

            if (parts[0] === "") {
              const num = parseInt(parts[1], 10);
              if (!isNaN(num)) {
                start = size - num;
              }
            } else {
              const parsedStart = parseInt(parts[0], 10);
              if (!isNaN(parsedStart)) {
                start = parsedStart;
              }
              const parsedEnd = parseInt(parts[1], 10);
              if (!isNaN(parsedEnd)) {
                end = parsedEnd;
              }
            }

            if (start < 0) start = 0;
            if (end >= size) end = size - 1;

            if (start > end) {
              headers.set("Content-Range", `bytes */${size}`);
              responseResolve(new Response("Range Not Satisfiable", { status: 416, headers }));
              return;
            }

            headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
            headers.set("Content-Length", String(end - start + 1));
            responseResolve(new Response(file.slice(start, end + 1), { status: 206, headers }));
          } else {
            headers.set("Content-Length", String(size));
            responseResolve(new Response(file, { status: statusCode, headers }));
          }
        };

        const req = {
          url: request.url,
          method: request.method,
          query: Object.fromEntries(new URL(request.url).searchParams),
          params,
          headers: Object.fromEntries(request.headers),
        };

        const next = () => {
          nextCalled = true;
          responseResolve(null);
        };

        try {
          await handler(req, res, next);
        } catch (e) {
          responseResolve(new Response(e.message, { status: 500 }));
        }

        const response = await responsePromise;
        if (response) return response;
      }
    }

    if (pathname === "/api/shortcut" && request.method === "POST") {
      try {
        const body = await request.text();
        let data = {};
        if (body.trim().startsWith("{")) {
          data = JSON.parse(body);
        } else {
          const params = new URLSearchParams(body);
          data = { action: params.get("action") };
        }
        const action = data.action;
        if (action) {
          this.logger.info(`SessionServer: triggering desktop shortcut: ${action}`);
          try {
            const shortcuts = await this.registry.getService("DesktopShortcutService");
            const result = await shortcuts.execute(action);
            return Response.json({ success: true, ...(result || {}) });
          } catch (error) {
            if (error?.code !== "SERVICE_NOT_FOUND") throw error;
            // Compatibility for consumers of the generic session runtime which
            // do not install the desktop service set.
            this.io.emit("trigger-desktop-shortcut", { action });
            return Response.json({ success: true, compatibilityFallback: true });
          }
        }
      } catch (err) {
        this.logger.error("Shortcut parse error:", err.message);
      }
      return Response.json({ error: "Invalid request" }, { status: 400 });
    }

    // A D-Bus Notify (appmage-dbus-daemon.py). It becomes a notification-centre record, so clicking
    // it, its buttons and dismissing it reach the sender (ActionInvoked / NotificationClosed). Only the
    // generic session runtime without the desktop services still just shows it.
    if (pathname === "/api/notification" && request.method === "POST") {
      try {
        const notifData = await request.json();
        this.logger.info("SessionServer: dispatching notification event");
        try {
          const notifications = await this.registry.getService("OSNotificationService");
          const record = await notifications.addDbusNotification(notifData);
          return Response.json({ success: true, id: record.id });
        } catch (error) {
          if (error?.code !== "SERVICE_NOT_FOUND") throw error;
          this.io.emit("notification-received", notifData);
          return Response.json({ success: true, compatibilityFallback: true });
        }
      } catch (err) {
        return new Response(err.message, { status: 400 });
      }
    }

    if (pathname === "/api/notification/close" && request.method === "POST") {
      try {
        const { id } = await request.json();
        const notifications = await this.registry.getService("OSNotificationService");
        return Response.json(notifications.closeDbusNotification(id));
      } catch (err) {
        return Response.json({ success: false, error: err.message }, { status: 400 });
      }
    }

    if (pathname === "/api/tray" && request.method === "POST") {
      try {
        const trayData = await request.json();
        this.logger.debug?.("SessionServer: updating tray items");
        this.io.emit("tray-items-changed", { items: trayData.items });
        return Response.json({ success: true });
      } catch (err) {
        return new Response(err.message, { status: 400 });
      }
    }

    if (pathname === "/api/keyring/sync" && request.method === "POST") {
      try {
        const service = await this.appServer.getService("KeyringService");
        const res = await service.syncSecrets();
        return Response.json(res);
      } catch (err) {
        return Response.json({ success: false, error: err.message }, { status: 500 });
      }
    }

    if (pathname === "/api/boxes/media-request" && request.method === "POST") {
      // From a Box's own desktop service (box_audio.py): an app asked for a device that is off.
      try {
        const { boxId, device } = await request.json();
        // Machines' own services register under its app id.
        const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
        return Response.json(await machines.boxManager.mediaRequest(boxId, device));
      } catch (err) {
        return Response.json({ success: false, error: err.message }, { status: 400 });
      }
    }

    if (pathname === "/api/keyring/dbus" && request.method === "POST") {
      try {
        const payload = await request.json();
        const service = await this.appServer.getService("KeyringService");
        const res = Object.hasOwn(payload, "boxId")
          ? await service.boxSecrets(payload.boxId, payload)
          : await service.handleDbusAction(payload);
        return Response.json(res);
      } catch (err) {
        return Response.json({ success: false, error: err.message }, { status: 500 });
      }
    }

    if (pathname === RPC_ENDPOINT_PATH) return this.#handleHttpRpc(request);
    if (pathname !== SESSION_ENDPOINT_PATH) return new Response("Not found", { status: 404 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket upgrade required", { status: 426 });
    try {
      const identity = await this.authenticate(request);
      if (!identity?.userId || !identity?.appId) return new Response("Unauthorized", { status: 401 });
      const upgraded = server.upgrade(request, { data: { identity } });
      return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    } catch (error) {
      this.logger.warn?.("Session authentication failed", error?.message);
      return new Response("Unauthorized", { status: 401 });
    }
  }

  /** Refuses a page the route is not declared for. A local program on this private socket carries no gateway identity. */
  async #refuseRoute(request, record) {
    if (!request.headers.has("x-appmage-uid") && !request.headers.has("x-appmage-gateway")) return null;
    let identity = null;
    try { identity = await this.authenticate(request); } catch { return new Response("Unauthorized", { status: 401 }); }
    return mayUse(identity, ROUTE_AUDIENCE[record.access]) ? null : new Response("Forbidden", { status: 403 });
  }

  #createWebSocketHandlers() {
    return {
      open: async (ws) => {
        ws.data.state = await this.openConnection(ws, ws.data.identity);
      },
      message: async (ws, raw) => this.handleMessage(ws.data.state, raw),
      close: async (ws) => this.closeConnection(ws.data.state),
      drain: () => {},
    };
  }

  async openConnection(ws, identity) {
    const state = this.transport.attach(ws, identity);
    state._connectedAt = Date.now();
    this.logger.debug?.(`[Session] Connection opened uid=${identity.uid} appId=${identity.appId} total=${this.transport.connectionCount}`);
    this.#checkIdle();
    if (identity?.userId) {
      this.transport.join(state, `userId:${identity.userId}`);
    }
    await this.io.connect(this.transport.createSocketFacade(state));
    return state;
  }

  async handleMessage(state, raw) {
        let message;
        try {
          message = parseClientMessage(raw, this.limits);
          if (message.type === MessageType.SUBSCRIBE) {
            const subscribed = this.transport.subscribe(state, message.topic);
            if (!subscribed && message.id !== undefined) throw protocolError("EVENT_NOT_ALLOWED", `This event is not for this page: ${message.topic}`);
            if (message.id !== undefined) this.transport.send(state, resultEnvelope(message.id, { subscribed: message.topic }));
          } else if (message.type === MessageType.UNSUBSCRIBE) {
            this.transport.unsubscribe(state, message.topic);
            if (message.id !== undefined) this.transport.send(state, resultEnvelope(message.id, { unsubscribed: message.topic }));
          } else if (message.type === MessageType.PING) {
            this.transport.send(state, { v: 1, type: MessageType.PONG, id: message.id });
          } else if (message.type === MessageType.PONG) {
            // Client is responding to our server-side heartbeat ping — no-op, keeps connection alive.
          } else if (message.type === MessageType.EVENT) {
            await this.#handleInboundEvent(state, message);
          } else {
            await this.#dispatchRpc(state, message);
          }
        } catch (error) {
          this.transport.send(state, errorEnvelope(message?.id, error));
          if (error.code === "PAYLOAD_TOO_LARGE") state.ws.close(1009, "Message too large");
        }
  }

  /**
   * RPC requests on one connection run concurrently. The transport reads a
   * connection's frames one after another and awaits each; awaiting a whole RPC there meant one
   * long call (an Assistant turn: tens of seconds) held every later request on that window --
   * Stop, steering, Interrupt, status -- until it ended. Only the start is ordered now; events
   * and subscriptions above stay strictly in order. At most `maxConcurrentRpc` per connection:
   * beyond that the reader waits for one to finish (backpressure, as before).
   */
  async #dispatchRpc(state, message) {
    if (!state.rpcInFlight) state.rpcInFlight = new Set();
    const max = this.limits.maxConcurrentRpc || 32;
    while (state.rpcInFlight.size >= max) await Promise.race(state.rpcInFlight);
    const running = Promise.resolve()
      .then(() => this.rpcRouter.handle(state, message))
      .catch((error) => {
        this.transport.send(state, errorEnvelope(message?.id, error));
        if (error?.code === "PAYLOAD_TOO_LARGE") state.ws?.close?.(1009, "Message too large");
      })
      .finally(() => state.rpcInFlight.delete(running));
    state.rpcInFlight.add(running);
  }

  async closeConnection(state) {
    if (!state || state.closed) return;
    const durationMs = state._connectedAt ? Date.now() - state._connectedAt : -1;
    this.logger.debug?.(`[Session] Connection closed uid=${state.identity?.uid} duration=${durationMs}ms remaining=${this.transport.connectionCount - 1}`);
    await this.transport.dispatchInbound(state, "disconnect");
    this.transport.detach(state);
    this.#checkIdle();
  }

  async #handleInboundEvent(state, message) {
    const policy = this.inboundEvents.get(message.topic);
    if (!policy) throw protocolError("EVENT_NOT_ALLOWED", `Inbound event is not allowed: ${message.topic}`);
    if (!mayUse(state.identity, policy.audience)) throw protocolError("EVENT_NOT_ALLOWED", `Inbound event is not allowed: ${message.topic}`);
    assertPermission(state.identity, policy.permission);
    const data = validate(policy.schema, message.data);
    let acknowledgement;
    const handled = await this.transport.dispatchInbound(state, message.topic, data, (value) => { acknowledgement = value; });
    if (!handled) {
      // A service still starting may attach its handler later.
      if (message.id === undefined) this.transport.holdUnhandled(state, message.topic, data);
      throw protocolError("EVENT_UNHANDLED", `No handler is registered for: ${message.topic}`);
    }
    if (message.id !== undefined) this.transport.send(state, resultEnvelope(message.id, acknowledgement ?? { accepted: true }));
  }

  async #handleHttpRpc(request) {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    let identity;
    try { identity = await this.authenticate(request); }
    catch { return new Response("Unauthorized", { status: 401 }); }
    if (!identity?.userId || !identity?.appId) return new Response("Unauthorized", { status: 401 });
    let message;
    try { message = parseClientMessage(await request.text(), this.limits); }
    catch (error) { return Response.json(errorEnvelope(null, error), { status: error.code === "PAYLOAD_TOO_LARGE" ? 413 : 400 }); }
    const responses = [];
    const ws = { bufferedAmount: 0, send: (payload) => { responses.push(JSON.parse(payload)); return payload.length; }, close() {} };
    const state = this.transport.attach(ws, identity);
    try {
      await this.rpcRouter.handle(state, message);
      // The answer to this request, not the socket's first frame: the 25 s heartbeat pings every
      // attached socket, this one too, so a call that waits for the person (a permission prompt,
      // the file picker) used to return the ping instead of its result.
      const answer = (frame) => frame?.id === message.id && (frame.type === MessageType.RESULT || frame.type === MessageType.ERROR);
      const response = responses.find(answer) || errorEnvelope(message.id, protocolError("EMPTY_RESPONSE", "RPC produced no response"));
      return Response.json(response, { status: response.type === MessageType.ERROR ? statusForError(response.error?.code) : 200 });
    } finally {
      this.transport.detach(state);
    }
  }

  #createAppServerFacade() {
    return {
      io: this.io,
      eventManager: {
        emit: (topic, data) => {
          this.transport.emit(topic, data);
          this.localEmitter.emit(topic, data);
        },
        fireLocal: (topic, data) => {
          this.localEmitter.emit(topic, data);
        }
      },
      getContextManager: () => this.context,
      // Always async now -- getService() (single-flight, memoized, see
      // ServiceRegistry) is the only readiness signal there is; there is no
      // separate whenServiceReady() to remember to call.
      getService: (name) => this.registry.getService(name),
      invokeRpc: (method, params = {}, rpcContext = {}) => {
        // Inside a job, the job's grant (not the window's connection) carries the call.
        const jobId = this.context.get("jobGrant");
        const grant = jobId ? this.jobGrants.get(jobId) : null;
        if (grant) return this.rpcRouter.invokeNested(grant.state, method, params, rpcContext, grant.controller.signal);
        if (jobId && this.jobGrants.stoppedReason(jobId)) throw protocolError("JOB_STOPPED", "This job was stopped");
        const state = this.context.get("rpcState");
        if (!state || state.closed) throw protocolError("RPC_CONTEXT_UNAVAILABLE", "Authenticated RPC context is no longer available");
        return this.rpcRouter.invokeNested(state, method, params, rpcContext, this.context.get("signal"));
      },
      // An installed app's sandboxed backend calls the OS as that app. A
      // connection-less state carries its identity (app id and installed trust, no wildcard), so
      // the router's gate decides exactly as for the app's own front end. Never a system identity.
      invokeRpcAs: (identity, method, params = {}) => {
        if (!identity?.appId || !["local", "store", "side-loaded"].includes(identity.trust)) throw protocolError("RPC_CONTEXT_UNAVAILABLE", "invokeRpcAs is only for installed apps");
        const appIdentity = { ...identity, permissions: [] };
        const state = { id: `app-backend:${identity.appId}`, ws: { bufferedAmount: 0, send: () => 0, close: () => {} }, identity: appIdentity,
          subscriptions: new Set(), rooms: new Set(), handlers: new Map(), pending: new Map(), closed: false };
        return this.rpcRouter.invokeNested(state, method, params, {}, undefined);
      },
      // What the card says before the Assistant or an automation calls this method with these inputs (RpcRouter.js).
      personsQuestion: async (method, params = {}) => {
        const { metadata } = await this.registry.resolveRpcMethod(method);
        return personsQuestion({ metadata, params, appServer: this.appServer, log: this.logger });
      },
      // An RPC's own zod parameter schema (or null), for checking a workflow's steps
      // before they are stored. Read-only: it loads the RPC class's metadata, it calls nothing.
      getRpcSchema: async (method) => {
        try { return (await this.registry.resolveRpcMethod(method))?.metadata?.schema || null; } catch { return null; }
      },
      jobGrants: {
        open: (jobId, options) => this.jobGrants.open(jobId, options) && true,
        close: (jobId, reason) => this.jobGrants.close(jobId, reason),
        run: (jobId, fn, options) => this.jobGrants.run(jobId, fn, options),
        scoped: (jobId, fn, options) => this.jobGrants.scoped(jobId, fn, options),
        active: (jobId) => this.jobGrants.active(jobId),
        current: () => this.context.get("jobGrant") || null,
        list: () => this.jobGrants.list(),
        // The requester's scope, stored with a job that may resume after a restart.
        scope: () => this.jobGrants.scope(),
      },
      startDeferredServices: () => this.registry.startDeferred?.(),
      getEventManager: () => ({
        local: this.localEmitter,
        emit: (topic, data) => {
          this.transport.emit(topic, data);
          this.localEmitter.emit(topic, data);
        },
        fireLocal: (topic, data) => {
          this.localEmitter.emit(topic, data);
        }
      }),
      getCommandManager: () => ({
        registerCommand: (commandName, handler, description, schema) => {},
        unregisterCommand: (commandName, handler, description, schema) => {}
      }),
      isProduction: () => process.env.NODE_ENV === "production",
      isDevelopment: () => process.env.NODE_ENV !== "production",
      getFileServer: () => ({
        // Every route says who may call it (`access`), who controls its bytes (`bytes`: "system" for
        // files of the image, "user", "remote") and, when it has one, its fixed `type`.
        registerHandler: (pattern, record, handler) => {
          if (typeof handler !== "function" || !ACCESS.includes(record?.access) || !BYTES.includes(record.bytes)) {
            throw new TypeError(`Route ${pattern} needs a record: { access: ${ACCESS.join(" | ")}, bytes: ${BYTES.join(" | ")}, type? }`);
          }
          this.httpHandlers.push({ pattern, record: Object.freeze({ ...record }), handler });
        }
      }),
      getFrameworkCodeRoot: () => "/usr/share/appmage/web-runtime/apps/user-session-server/framework/src",
      getAppCodeRoot: () => "/usr/share/appmage/web-runtime/apps/system-ui-server/src",
      config: {},
    };
  }

  async stop() {
    this.ready = false;
    this.#stopHeartbeat();
    this.server?.stop?.(true);
    this.server = null;
    await this.registry.destroy();
  }
}

function statusForError(code) {
  if (code === "PERMISSION_DENIED") return 403;
  if (["INVALID_PARAMS", "INVALID_METHOD", "METHOD_NOT_FOUND"].includes(code)) return 400;
  return 500;
}

function matchPattern(pattern, pathname) {
  const keys = [];
  const regexPath = pattern.replace(/:([a-zA-Z0-9_]+)(\(\*\))?/g, (_, key, wildcard) => {
    keys.push(key);
    return wildcard ? "(.+)" : "([^/]+)";
  });
  const regex = new RegExp(`^${regexPath}$`);
  const match = regex.exec(pathname);
  if (!match) return null;
  const params = {};
  keys.forEach((key, index) => {
    params[key] = match[index + 1];
  });
  return params;
}
