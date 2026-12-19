export class TransientSurfaceHandle {
  constructor(client, descriptor) {
    this.client = client;
    Object.assign(this, descriptor);
    this.closed = new Promise(resolve => { this._resolveClosed = resolve; });
    this._interactionListeners = new Set();
  }

  onInteraction(callback) {
    this._interactionListeners.add(callback);
    return () => this._interactionListeners.delete(callback);
  }

  _interact(event) {
    for (const callback of this._interactionListeners) callback(event);
  }

  update(patch) {
    return this._request("DesktopWindowRpc.updateTransientSurface", { patch });
  }

  close(reason = "programmatic") {
    return this._request("DesktopWindowRpc.closeTransientSurface", { reason });
  }

  /**
   * A close that was answered, or "stale", means the surface is gone. Its result goes only to the connection that opened it, so a
   * page that reconnected since (its network process or the server restarted) never got it, and
   * went on believing the surface was open (the Browser's Downloads list, 2026-12-17).
   */
  async _request(method, params) {
    const { requestId, generation } = this;
    const answer = await this.client.rpc(method, { requestId, generation, ...params });
    if (answer?.stale) this.client._onResult({ requestId, generation, reason: "stale" });
    else if (answer?.success && params.reason) this.client._onResult({ requestId, generation, reason: params.reason });
    return answer;
  }

  _finish(result) {
    this._resolveClosed?.(result);
    this._resolveClosed = null;
  }
}

export class TransientSurfaceClient {
  constructor(owner) {
    this.owner = owner;
    this.handles = new Map();
    this.socket = owner.appClient?.rpcClient?.socket || owner.appClient?.socket || owner.appClient;
    this._onResult = result => {
      const handle = this.handles.get(result?.requestId);
      if (!handle || handle.generation !== result.generation) return;
      this.handles.delete(result.requestId);
      if (handle._blocksSource) window.__appmageReleaseModalBlocker?.();
      handle._finish(result);
    };
    this._onInteraction = event => {
      const handle = this.handles.get(event?.requestId);
      if (!handle || handle.generation !== event.generation) return;
      handle._interact(event);
    };
    this.socket?.on?.("transient-surface-result", this._onResult);
    this.socket?.on?.("transient-surface-interaction", this._onInteraction);
  }

  rpc(method, payload) {
    return this.owner.rpc(method, payload);
  }

  /**
   * A window-relative anchor is in this page's CSS pixels, which are not the overlay's on a
   * fractionally scaled output; the server converts it with this page's devicePixelRatio
   * (system-ui-server desktop/TransientAnchorSpace.js).
   */
  static withSourceScale(options) {
    const dpr = Number(globalThis.window?.devicePixelRatio);
    if (options?.source?.coordinateSpace !== "window" || options.source.devicePixelRatio || !(dpr > 0)) return options;
    return { ...options, source: { ...options.source, devicePixelRatio: dpr } };
  }

  async open(options) {
    const blocksSource = options?.lane === "modal";
    if (blocksSource) window.__appmageAcquireModalBlocker?.(options?.props?.busyMessage || "Waiting for your response…");
    try {
      const response = await this.owner.rpc("DesktopWindowRpc.openTransientSurface", TransientSurfaceClient.withSourceScale(options));
      const handle = new TransientSurfaceHandle(this, response);
      handle._blocksSource = blocksSource;
      this.handles.set(handle.requestId, handle);
      return handle;
    } catch (error) {
      if (blocksSource) window.__appmageReleaseModalBlocker?.();
      throw error;
    }
  }

  closeAll(reason = "source-destroyed") {
    return Promise.all([...this.handles.values()].map(handle => handle.close(reason)));
  }

  destroy() {
    this.socket?.off?.("transient-surface-result", this._onResult);
    this.socket?.off?.("transient-surface-interaction", this._onInteraction);
    for (const handle of this.handles.values()) {
      if (handle._blocksSource) window.__appmageReleaseModalBlocker?.();
      handle._finish({ reason: "source-destroyed" });
    }
    this.handles.clear();
  }
}
