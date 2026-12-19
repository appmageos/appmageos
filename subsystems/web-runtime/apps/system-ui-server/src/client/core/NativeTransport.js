const OPEN = 1;
const LOCAL_EVENTS = new Set([
  "connect", "disconnect", "connect_error", "rpcResponse", "transport:error",
  "transport:binary", "transport:frame", "transport:sequence-gap", "transport:resync-required",
  "session:refreshed", "session:refresh-error",
]);

/**
 * Small native WebSocket transport with a Socket.IO-compatible event surface.
 * It intentionally contains no framework imports and can be used during the
 * login/bootstrap phase.
 */
export class NativeTransport {
  constructor(options = {}) {
    this.url = options.url || this._defaultUrl(options.path || "/runtime");
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.reconnect = options.reconnect !== false;
    this.reconnectMinMs = options.reconnectMinMs ?? 100;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 5_000;
    this.maxBufferedAmount = options.maxBufferedAmount ?? 256 * 1024;
    this.maxQueueBytes = options.maxQueueBytes ?? 4 * 1024 * 1024;
    this.refreshSession = options.refreshSession !== false;
    this.refreshUrl = options.refreshUrl || "/api/session/refresh";
    this.customRefreshInterval = options.refreshIntervalMs;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 60 * 60 * 1000;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? 3_000;
    this.fetchImpl = options.fetchImpl || (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    this.tokenProvider = options.tokenProvider || (() => this._defaultSessionToken());
    this.listeners = new Map();
    this.subscriptions = new Map();
    this.sequences = new Map();
    this.queue = [];
    this.queueBytes = 0;
    this.inFlight = new Set();
    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.attempt = 0;
    this.timer = null;
    this.drainTimer = null;
    this.refreshTimer = null;
    this.refreshInFlight = null;
    if (options.autoConnect !== false) this.connect();
  }

  connect() {
    if (this.closed || this.socket || !this.WebSocketImpl) return;
    const token = this.tokenProvider?.();
    if (this.refreshSession && token && this.fetchImpl) {
      if (this.refreshInFlight) return;
      let sessionRejected = false;
      this.refreshInFlight = this._refreshSession(token)
        .catch((error) => {
          sessionRejected = error?.status === 401 || error?.status === 403;
          this._dispatch("session:refresh-error", error);
        })
        .finally(() => {
          this.refreshInFlight = null;
          // A 401/403 means the login itself is over, so stay down. A runtime
          // that is only restarting answers 503 (it used to answer
          // 401, which left a page loaded during a user-session-server
          // restart with no socket at all); open the socket anyway and let the
          // gateway relay wait for the runtime.
          if (!sessionRejected) this._openSocket();
        });
      return;
    }
    this._openSocket();
  }

  _openSocket() {
    if (this.closed || this.socket || !this.WebSocketImpl) return;
    const socket = new this.WebSocketImpl(this.url, ["appmage.rpc.v1"]);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => this._onOpen(socket));
    socket.addEventListener("message", (event) => this._onMessage(event.data));
    socket.addEventListener("error", (event) => this._dispatch("connect_error", event));
    socket.addEventListener("close", (event) => this._onClose(socket, event));
  }

  disconnect(code = 1000, reason = "client disconnect") {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.drainTimer);
    clearInterval(this.refreshTimer);
    this.timer = null;
    this.refreshTimer = null;
    this.socket?.close(code, reason);
    this.socket = null;
  }

  close(code, reason) {
    this.disconnect(code, reason);
  }

  on(event, callback) {
    if (typeof callback !== "function") return this;
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    const listeners = this.listeners.get(event);
    const wasEmpty = listeners.size === 0;
    listeners.add(callback);
    if (wasEmpty && !LOCAL_EVENTS.has(event)) {
      this.subscriptions.set(event, 1);
      if (this.connected) this.send({ v: 1, type: "subscribe", topic: event, sequence: this.sequences.get(event) || 0 });
    }
    return this;
  }

  once(event, callback) {
    const wrapper = (...args) => {
      this.off(event, wrapper);
      callback(...args);
    };
    return this.on(event, wrapper);
  }

  off(event, callback) {
    if (!callback) this.listeners.delete(event);
    else this.listeners.get(event)?.delete(callback);
    if (!LOCAL_EVENTS.has(event) && !this.listeners.get(event)?.size && this.subscriptions.delete(event) && this.connected) {
      this.send({ v: 1, type: "unsubscribe", topic: event });
    }
    return this;
  }

  emit(event, ...args) {
    if (event === "rpc") this.sendRequest(args[0]);
    else this.send({ v: 1, type: "event", topic: event, data: args.length <= 1 ? args[0] : args });
    return this;
  }

  sendRequest(request) {
    this.inFlight.add(request.id);
    this.send({ v: 1, type: "request", ...request });
  }

  cancelRequest(id) {
    this.inFlight.delete(id);
    this.queue = this.queue.filter((payload) => {
      try {
        const frame = JSON.parse(payload);
        if (frame.type === "request" && frame.id === id) {
          this.queueBytes -= payload.length;
          return false;
        }
        return true;
      } catch {
        return true;
      }
    });
    this.send({ v: 1, type: "cancel", id });
  }

  subscribe(topic, callback) {
    this.on(topic, callback);
    return () => this.unsubscribe(topic, callback);
  }

  unsubscribe(topic, callback) {
    this.off(topic, callback);
  }

  send(frame) {
    const payload = typeof frame === "string" ? frame : JSON.stringify(frame);
    if (
      this.socket?.readyState === OPEN &&
      this.queue.length === 0 &&
      (this.socket.bufferedAmount || 0) <= this.maxBufferedAmount
    ) {
      this.socket.send(payload);
      return;
    }
    if (this.queueBytes + payload.length > this.maxQueueBytes) {
      const error = new Error("Transport backpressure queue limit exceeded");
      error.code = "TRANSPORT_BACKPRESSURE";
      this._dispatch("transport:error", error);
      throw error;
    }
    this.queue.push(payload);
    this.queueBytes += payload.length;
    this._scheduleDrain();
  }

  _onOpen(socket) {
    if (socket !== this.socket) return;
    this.connected = true;
    this.attempt = 0;
    this.sequences.clear();
    for (const topic of this.subscriptions.keys()) {
      this._sendImmediate({ v: 1, type: "subscribe", topic, sequence: 0 });
    }
    this._flush();
    this._startSessionRefresh();
    this._dispatch("connect");
  }

  _onClose(socket, event) {
    if (socket !== this.socket) return;
    clearTimeout(this.drainTimer);
    clearInterval(this.refreshTimer);
    this.drainTimer = null;
    this.refreshTimer = null;
    this.socket = null;
    const wasConnected = this.connected;
    this.connected = false;
    this._failInFlight("Connection closed before the RPC response arrived");
    this._dispatch("disconnect", event.reason || "transport close");
    this._scheduleReconnect(wasConnected);
  }

  _scheduleReconnect(immediate) {
    if (this.closed || !this.reconnect || this.timer) return;
    const base = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** this.attempt++);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, immediate ? this.reconnectMinMs : delay);
  }

  _failInFlight(message) {
    for (const id of this.inFlight) {
      this._dispatch("rpcResponse", {
        id,
        error: { code: "TRANSPORT_DISCONNECTED", message, retryable: true },
      });
    }
    this.inFlight.clear();
  }

  /**
   * The session runtime behind the gateway relay was replaced
   * (user-session-server restart). The browser WebSocket stayed open, so
   * nothing else tells this transport that the server-side connection state
   * is new: its subscriptions are gone and its per-topic sequence counters
   * start again at 1. Without this, every event the new runtime sends is
   * dropped as a duplicate (sequence <= last seen) and topics are never
   * re-subscribed, so surfaces stay deaf until the page is reloaded.
   */
  _onUpstreamReplaced() {
    this.sequences.clear();
    if (this.socket?.readyState === OPEN) {
      for (const topic of this.subscriptions.keys()) {
        this.send({ v: 1, type: "subscribe", topic, sequence: 0 });
      }
    }
  }

  _onMessage(data) {
    if (typeof data !== "string") {
      this._dispatch("transport:binary", data);
      return;
    }
    let frame;
    try {
      frame = JSON.parse(data);
    } catch (error) {
      this._dispatch("transport:error", error);
      return;
    }
    if (frame.type === "result" || frame.type === "error") {
      this.inFlight.delete(frame.id);
      this._dispatch("rpcResponse", {
        id: frame.id,
        result: frame.result,
        error: frame.type === "error" ? frame.error : undefined,
      });
      return;
    }
    if (frame.type === "event") this._handleEvent(frame);
    else if (frame.type === "ping") this.send({ v: 1, type: "pong", id: frame.id });
    else if (frame.type === "gateway:upstream-lost") {
      // The relay lost the session runtime. Requests already handed to it
      // will never be answered by the replacement; fail them now (retryable)
      // instead of leaving each caller to its own timeout. Requests sent from
      // here on are queued by the relay and reach the new runtime.
      this._failInFlight("Session runtime restarted before the RPC response arrived");
      this._dispatch("disconnect", "session runtime restarting");
    }
    else if (frame.type === "gateway:upstream-reconnected") {
      // The browser-facing WebSocket to WebSocketRelay never actually
      // closed here (that's the whole point of the relay -- it absorbs a
      // backend restart transparently so in-flight frames aren't lost),
      // so this transport's own "connect" event never fires for that case
      // on its own. The relay sends this frame specifically to bridge that
      // gap; treat it exactly like a fresh connect so ApplicationClient's
      // SERVER_CONNECTED (and therefore every ComponentBase.onReconnect())
      // fires correctly after a user-session-server restart, not just
      // after a real network-level drop.
      this._onUpstreamReplaced();
      this._dispatch("connect");
    }
    else this._dispatch("transport:frame", frame);
  }

  _handleEvent(frame) {
    const previous = this.sequences.get(frame.topic) || 0;
    if (frame.sequence != null) {
      if (frame.sequence <= previous) return;
      if (previous && frame.sequence > previous + 1) {
        const gap = {
          topic: frame.topic,
          expected: previous + 1,
          received: frame.sequence,
        };
        this._dispatch("transport:sequence-gap", gap);
        this._dispatch("transport:resync-required", gap);
      }
      this.sequences.set(frame.topic, frame.sequence);
    }
    const args = Array.isArray(frame.data) && frame.multiple ? frame.data : [frame.data];
    this._dispatch(frame.topic, ...args);
  }

  _dispatch(event, ...args) {
    for (const callback of [...(this.listeners.get(event) || [])]) callback(...args);
  }

  _sendImmediate(frame) {
    this.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  _flush() {
    clearTimeout(this.drainTimer);
    this.drainTimer = null;
    while (
      this.queue.length &&
      this.socket?.readyState === OPEN &&
      (this.socket.bufferedAmount || 0) <= this.maxBufferedAmount
    ) {
      const payload = this.queue.shift();
      this.queueBytes -= payload.length;
      this.socket.send(payload);
    }
    if (this.queue.length && this.socket?.readyState === OPEN) this._scheduleDrain();
  }

  _scheduleDrain() {
    if (this._drainScheduled || this.socket?.readyState !== OPEN) return;
    this._drainScheduled = true;
    if (typeof queueMicrotask === "function") {
      queueMicrotask(() => {
        this._drainScheduled = false;
        this._flush();
      });
    } else {
      setTimeout(() => {
        this._drainScheduled = false;
        this._flush();
      }, 0);
    }
  }


  _startSessionRefresh(intervalMs) {
    clearInterval(this.refreshTimer);
    if (!this.refreshSession || !this.fetchImpl) return;
    const interval = intervalMs ?? this._computeRefreshInterval();
    if (interval <= 0) return;
    this.refreshTimer = setInterval(() => {
      const token = this.tokenProvider?.();
      if (!token || this.refreshInFlight) return;
      this.refreshInFlight = this._refreshSession(token)
        .catch((error) => this._dispatch("session:refresh-error", error))
        .finally(() => { this.refreshInFlight = null; });
    }, interval);
    this.refreshTimer.unref?.();
  }

  _computeRefreshInterval(expiresIn) {
    if (globalThis.APPMAGE_SESSION_REFRESH_INTERVAL_MS) {
      const envInterval = Number(globalThis.APPMAGE_SESSION_REFRESH_INTERVAL_MS);
      if (Number.isFinite(envInterval) && envInterval > 0) return envInterval;
    }
    if (this.customRefreshInterval) return this.customRefreshInterval;
    if (Number.isFinite(Number(expiresIn)) && Number(expiresIn) > 0) {
      return Math.max(1000, Math.min(this.refreshIntervalMs, Math.floor((Number(expiresIn) * 1000) / 2)));
    }
    return this.refreshIntervalMs;
  }

  async _refreshSession(token) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), this.refreshTimeoutMs) : null;
    const fetchFn = this.fetchImpl || (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    if (!fetchFn) throw new Error("No fetch implementation available for session refresh");
    try {
      const response = await fetchFn(this.refreshUrl, {
        method: "POST",
        credentials: "same-origin",
        headers: { authorization: `Bearer ${token}` },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        const error = new Error(`Session refresh failed with HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const result = await response.json();
      if (!result?.sessionToken) throw new Error("Session refresh response did not contain a token");
      this._storeSessionToken(result.sessionToken, result.expiresIn);
      this._dispatch("session:refreshed", { expiresIn: result.expiresIn });
      if (result.expiresIn) {
        this._startSessionRefresh(this._computeRefreshInterval(result.expiresIn));
      }
      return result.sessionToken;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  _defaultSessionToken() {
    try {
      if (globalThis.window?.AIOS_OS_TOKEN) return globalThis.window.AIOS_OS_TOKEN;
      const stored = globalThis.localStorage?.getItem("appmage.osSessionToken");
      if (stored) return stored;
      if (globalThis.document?.cookie) {
        for (const item of globalThis.document.cookie.split(";")) {
          const [name, ...value] = item.trim().split("=");
          if (name === "appmage_session") return decodeURIComponent(value.join("="));
        }
      }
      return null;
    } catch {
      return globalThis.window?.AIOS_OS_TOKEN || null;
    }
  }

  _storeSessionToken(token, expiresIn = 7200) {
    try {
      if (globalThis.window) globalThis.window.AIOS_OS_TOKEN = token;
      globalThis.localStorage?.setItem("appmage.osSessionToken", token);
      if (globalThis.document) {
        const maxAge = Number.isFinite(Number(expiresIn)) ? Math.max(1, Math.floor(Number(expiresIn))) : 7200;
        globalThis.document.cookie = `appmage_session=${encodeURIComponent(token)}; path=/; max-age=${maxAge}; SameSite=Lax`;
      }
    } catch {
      // The refreshed gateway cookie still authenticates the WebSocket when
      // storage is unavailable (for example in a restricted WebView).
    }
  }

  _defaultUrl(path) {
    const location = globalThis.location;
    if (!location) return `ws://localhost${path}`;
    const separator = path.includes("?") ? "&" : "?";
    const query = location.pathname ? `${separator}originPath=${encodeURIComponent(location.pathname)}` : "";
    return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}${query}`;
  }
}

export default NativeTransport;
