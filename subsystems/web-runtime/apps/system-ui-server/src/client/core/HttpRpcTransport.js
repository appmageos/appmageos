/** HTTP fallback for RPC-only surfaces. Bidirectional apps should use NativeTransport. */
export class HttpRpcTransport {
  constructor(options = {}) {
    this.url = options.url || "/rpc";
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.tokenProvider = options.tokenProvider || (() => null);
    this.listeners = new Map();
    this.controllers = new Map();
  }

  on(event, callback) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(callback);
    return this;
  }

  off(event, callback) {
    this.listeners.get(event)?.delete(callback);
    return this;
  }

  async sendRequest(request) {
    const controller = new AbortController();
    this.controllers.set(request.id, controller);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          ...(this.tokenProvider() ? { authorization: `Bearer ${this.tokenProvider()}` } : {}),
        },
        body: JSON.stringify({ v: 1, type: "request", ...request }),
        signal: controller.signal,
      });
      const frame = await response.json();
      if (!response.ok && frame.type !== "error") {
        frame.type = "error";
        frame.error ||= { code: `HTTP_${response.status}`, message: response.statusText };
      }
      this._dispatch("rpcResponse", {
        id: request.id,
        result: frame.result,
        error: frame.type === "error" ? frame.error : undefined,
      });
    } catch (error) {
      if (error.name !== "AbortError") {
        this._dispatch("rpcResponse", {
          id: request.id,
          error: { code: "TRANSPORT_ERROR", message: error.message, retryable: true },
        });
      }
    } finally {
      this.controllers.delete(request.id);
    }
  }

  cancelRequest(id) {
    this.controllers.get(id)?.abort();
  }

  _dispatch(event, payload) {
    for (const callback of this.listeners.get(event) || []) callback(payload);
  }
}

export default HttpRpcTransport;
