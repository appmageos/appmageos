// Near-verbatim port of AppBuilder framework's EventManager.js `local` namespace
// (framework/src/server/core/EventManager.js) -- AppMageOS has no socket.io-based
// `server` namespace equivalent to port (that one talked to `appServer.io` directly,
// which doesn't exist here), so only `local` is ported. Used for: skills/background
// jobs notifying the agent asynchronously when they finish (see SkillJobRunner), rather
// than the agent (or a human) having to poll "is it done yet?".
//
// One instance per process (AIAgentService owns it), not per-thread/per-conversation --
// listeners are expected to filter on payload.threadId themselves if they only care
// about one conversation, same as AppBuilder's original did.
export class AgentEventBus {
  constructor(log = null) {
    this.log = log;
    this._listeners = new Map(); // eventName -> Array<callback>
  }

  on(eventName, callback) {
    if (!this._listeners.has(eventName)) this._listeners.set(eventName, []);
    this._listeners.get(eventName).push(callback);
    return () => this.off(eventName, callback); // convenience unsubscribe handle
  }

  off(eventName, callback) {
    const list = this._listeners.get(eventName);
    if (!list) return;
    const next = list.filter((cb) => cb !== callback);
    if (next.length) this._listeners.set(eventName, next);
    else this._listeners.delete(eventName);
  }

  once(eventName, callback) {
    const wrapper = (...args) => {
      this.off(eventName, wrapper);
      callback(...args);
    };
    this.on(eventName, wrapper);
    return () => this.off(eventName, wrapper);
  }

  /** Fires all listeners for eventName. A listener throwing never stops the others
   * from running or propagates to the emitter -- matches AppBuilder's fireLocal. */
  emit(eventName, ...args) {
    const list = this._listeners.get(eventName);
    if (!list || list.length === 0) return;
    // Snapshot before iterating: a listener unsubscribing itself (e.g. `once`) or
    // another listener mid-emit must not skip/duplicate callbacks in this same pass.
    for (const callback of [...list]) {
      try {
        callback(...args);
      } catch (error) {
        this.log?.warn?.("AgentEventBus: listener threw", { operation: "emit", eventName, error: error?.message });
      }
    }
  }

  listenerCount(eventName) {
    return this._listeners.get(eventName)?.length || 0;
  }
}
