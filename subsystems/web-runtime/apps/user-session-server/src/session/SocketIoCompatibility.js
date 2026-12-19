import { BaseClass } from "../runtime-kit/index.js";

export class SocketIoCompatibility extends BaseClass {
  #connectionHandlers = new Set();
  #introduced = new WeakMap();
  #customEventHandlers = new Map();

  constructor(transport, appServer = null) {
    super(appServer);
    this.transport = transport;
    this.sockets = {
      sockets: {
        get: (socketId) => {
          for (const state of this.transport.connections()) {
            if (state.id === socketId) {
              return this.transport.createSocketFacade(state);
            }
          }
          return null;
        }
      }
    };
  }

  emit(topic, data) {
    const handlers = this.#customEventHandlers.get(topic);
    if (handlers) {
      for (const h of handlers) {
        try { h(data); } catch (err) { this.log.warn(`Error in event listener for ${topic}:`, err.message); }
      }
    }
    return this.transport.emit(topic, data);
  }

  /** Like emit, but only to sockets whose identity `predicate(identity)` accepts. */
  emitWhere(topic, data, predicate) {
    const handlers = this.#customEventHandlers.get(topic);
    if (handlers) {
      for (const h of handlers) {
        try { h(data); } catch (err) { this.log.warn(`Error in event listener for ${topic}:`, err.message); }
      }
    }
    return this.transport.emit(topic, data, predicate);
  }

  to(room) { return { emit: (event, data) => this.transport.emitToRoom(room, event, data) }; }

  on(event, handler) {
    if (event === "connection") {
      this.#connectionHandlers.add(handler);
      // Services start in phases, many after the first sockets are
      // already open. After a user-session-server restart every page
      // reconnects within a second or two, long before the deferred services
      // (UiControllerService, ...) register their connection handlers, so
      // those pages were never introduced to them. Introduce existing
      // connections to a late handler as well; each socket still meets each
      // handler exactly once.
      for (const state of this.transport.connections?.() || []) {
        if (state.closed) continue;
        Promise.resolve()
          .then(() => this.#introduce(handler, this.transport.createSocketFacade(state)))
          .catch(err => this.log.warn("Late connection handler failed:", err?.message));
      }
    } else {
      if (!this.#customEventHandlers.has(event)) {
        this.#customEventHandlers.set(event, new Set());
      }
      this.#customEventHandlers.get(event).add(handler);
    }
    return this;
  }

  off(event, handler) {
    if (event === "connection") {
      this.#connectionHandlers.delete(handler);
    } else {
      this.#customEventHandlers.get(event)?.delete(handler);
    }
    return this;
  }

  async connect(socket) {
    for (const handler of this.#connectionHandlers) await this.#introduce(handler, socket);
  }

  async #introduce(handler, socket) {
    let seen = this.#introduced.get(handler);
    if (!seen) this.#introduced.set(handler, seen = new Set());
    if (seen.has(socket.id) || !this.#connectionHandlers.has(handler)) return;
    seen.add(socket.id);
    // Forget sockets once they close, so the bookkeeping stays bounded.
    socket.on?.("disconnect", () => seen.delete(socket.id));
    await handler(socket);
  }
}
