// Framework-compatible RPC client for both the legacy Socket.IO transport and
// the AppMageOS native transport. Transport-specific behavior stays out of app
// components so existing `appClient.rpc(...)` call sites remain unchanged.
import { pageActor } from "./PageActor.js";

export class RpcError extends Error {
  constructor(error = {}) {
    super(error.message || "RPC request failed");
    this.name = error.name || "RpcError";
    this.code = error.code || "RPC_ERROR";
    if (error.details !== undefined) this.details = error.details;
    this.type = error.type;
    this.data = error.data;
    this.retryable = Boolean(error.retryable);
    if (Number.isFinite(error.retryAfterSeconds)) this.retryAfterSeconds = error.retryAfterSeconds;
  }
}

export class RpcTimeoutError extends RpcError {
  constructor(method, timeoutMs) {
    super({
      name: "RpcTimeoutError",
      code: "RPC_TIMEOUT",
      message: `${method} timed out after ${timeoutMs} ms`,
      retryable: true,
    });
  }
}

export class RpcCancelledError extends RpcError {
  constructor(method, reason) {
    super({
      name: "AbortError",
      code: "RPC_CANCELLED",
      message: reason?.message || `${method} was cancelled`,
    });
  }
}

export class RpcClient {
  constructor(socket, appClient, config = {}) {
    this.log = appClient?.Logger ? new appClient.Logger("RpcClient") : ((typeof window !== "undefined" && window.Logger) ? new window.Logger("RpcClient") : console);
    this.socket = socket;
    this.rpcIdCounter = 0;
    this.callbacks = Object.create(null);
    this.appClient = appClient;
    const defaultErrorHandler = (error) => {
      this.log.error("RPC Error:", error);
      if (this.appClient?.notifier) {
        this.appClient.notifier.error(`An error occurred: ${error.message}`);
      }
    };
    this.config = {
      requestTimeoutMs: 60_000,
      ...config,
      errorHandler: {
        default: config.errorHandler?.default || defaultErrorHandler,
        middleware: config.errorHandler?.middleware || {},
      },
    };
    this._responseHandler = (response) => this.handleRpcResponse(response);
    this.socket.on("rpcResponse", this._responseHandler);
  }

  handleRpcResponse(response = {}) {
    const pending = this.callbacks[response.id];
    if (!pending) return;

    this._clearPending(response.id, pending);
    if (!response.error) {
      pending.resolve(response.result);
      return;
    }

    const error = response.error instanceof Error ? response.error : new RpcError(response.error);
    // ServiceRegistry's answer when a service needs longer than the wait: its message is a translation key, for every app.
    if (error.code === "SERVICE_STARTING") error.message = globalThis.translationManager?.t?.(error.message) || error.message;
    // WAITS_TO_OPEN (OsWaitingToOpen.js) is shown by the app itself for as long as it lasts, not as a notice at each call.
    if (!pending.silent && !["RPC_CANCELLED", "TRANSPORT_DISCONNECTED", "WAITS_TO_OPEN"].includes(error.code)) {
      const middlewareHandler =
        (error.type === "middleware" || error.type === "validation") &&
        this.config.errorHandler.middleware[error.name];
      (middlewareHandler || this.config.errorHandler.default)?.(error);
    }
    pending.reject(error);
  }

  call(rpcMethod, params = {}, context = {}, options = {}) {
    if (!rpcMethod || typeof rpcMethod !== "string") {
      return Promise.reject(new TypeError("rpcMethod must be a non-empty string"));
    }

    const rpcId = ++this.rpcIdCounter;
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(new RpcCancelledError(rpcMethod, signal.reason));
    }

    const finalContext = this._buildContext(context);
    const request = {
      id: rpcId,
      sessionToken: this.appClient?.sessionTokenHandler?.getToken?.() || null,
      method: rpcMethod,
      params,
      context: finalContext,
    };

    return new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        method: rpcMethod,
        silent: Boolean(options.silent),
        timeout: null,
        abortHandler: null,
        signal,
      };
      this.callbacks[rpcId] = pending;

      const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs;
      if (timeoutMs > 0) {
        pending.timeout = setTimeout(() => {
          this._cancel(rpcId, pending, new RpcTimeoutError(rpcMethod, timeoutMs));
        }, timeoutMs);
      }

      if (signal) {
        pending.abortHandler = () => {
          this._cancel(rpcId, pending, new RpcCancelledError(rpcMethod, signal.reason));
        };
        signal.addEventListener("abort", pending.abortHandler, { once: true });
      }

      try {
        if (typeof this.socket.sendRequest === "function") {
          this.socket.sendRequest(request);
        } else {
          this.socket.emit("rpc", request);
        }
      } catch (error) {
        this._clearPending(rpcId, pending);
        reject(error);
      }
    });
  }

  destroy(reason = new RpcError({ code: "RPC_CLIENT_DESTROYED", message: "RPC client stopped" })) {
    this.socket.off?.("rpcResponse", this._responseHandler);
    for (const [id, pending] of Object.entries(this.callbacks)) {
      this._clearPending(id, pending);
      pending.reject(reason);
    }
  }

  _buildContext(context) {
    const finalContext = { ...context, ...(pageActor.endedTurn ? { endedTurn: pageActor.endedTurn } : {}) };
    const clientConfig = this.appClient?.sessionTokenHandler?.getClientConfig?.() || this.appClient?.config;
    for (const key of clientConfig?.rpc?.autoContextKeys || []) {
      if (finalContext[key] !== undefined) continue;
      const sharedValue = this.appClient?.getSharedData?.(key);
      if (sharedValue !== undefined && sharedValue !== null) finalContext[key] = sharedValue;
    }
    return finalContext;
  }

  _cancel(id, pending, error) {
    if (this.callbacks[id] !== pending) return;
    this._clearPending(id, pending);
    try {
      this.socket.cancelRequest?.(id);
    } catch {
      // Cancellation is best effort; the local promise must still settle.
    }
    pending.reject(error);
  }

  _clearPending(id, pending) {
    delete this.callbacks[id];
    if (pending.timeout) clearTimeout(pending.timeout);
    if (pending.signal && pending.abortHandler) {
      pending.signal.removeEventListener("abort", pending.abortHandler);
    }
  }
}
