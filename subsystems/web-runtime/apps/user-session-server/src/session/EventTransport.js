import { randomUUID } from "node:crypto";
import { DEFAULT_LIMITS, eventEnvelope, encodedByteLength } from "../shared/protocol.js";
import { mayReceive } from "../shared/audience.js";
import { permissionGate } from "../../../system-ui-server/src/server/permissions/PermissionGate.js";

const holds = (identity, permission) => permissionGate.decide(identity, { metadata: { permission } }).ok;

const UNHANDLED_MAX_TOPICS = 32;
const UNHANDLED_MAX_AGE_MS = 60_000;

export class EventTransport {
  #connections = new Map();
  #topicSequence = new Map();

  constructor({ limits = DEFAULT_LIMITS, logger = console } = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.logger = logger;
  }

  attach(ws, identity = {}) {
    const state = {
      id: randomUUID(), ws, identity, subscriptions: new Set(), rooms: new Set(), handlers: new Map(), pending: new Map(), closed: false,
    };
    state.rooms.add(state.id);
    this.#connections.set(state.id, state);
    return state;
  }

  detach(state) {
    if (!state) return;
    state.closed = true;
    for (const controller of state.pending.values()) controller.abort("connection closed");
    state.pending.clear();
    state.subscriptions.clear();
    state.rooms.clear();
    state.handlers.clear();
    this.#connections.delete(state.id);
  }

  subscribe(state, topic) {
    if (typeof topic !== "string" || !topic || topic.length > 200) throw Object.assign(new Error("Invalid topic"), { code: "INVALID_TOPIC", expose: true });
    if (!mayReceive(state.identity, topic, { direct: true, holds })) return false;
    if (!state.subscriptions.has(topic) && state.subscriptions.size >= this.limits.maxSubscriptions) {
      throw Object.assign(new Error("Subscription limit reached"), { code: "SUBSCRIPTION_LIMIT", expose: true });
    }
    state.subscriptions.add(topic);
    return true;
  }

  /** The one way an event reaches a connection: only when its audience includes the caller (shared/audience.js). */
  #deliver(state, envelope, { direct = false } = {}) {
    if (!mayReceive(state.identity, envelope.topic, { direct, holds })) return false;
    return this.send(state, envelope);
  }

  unsubscribe(state, topic) { state.subscriptions.delete(topic); }

  join(state, room) { state.rooms.add(room); }
  leave(state, room) { state.rooms.delete(room); }

  emit(topic, data, predicate) {
    const sequence = (this.#topicSequence.get(topic) || 0) + 1;
    this.#topicSequence.set(topic, sequence);
    const envelope = eventEnvelope(topic, sequence, data);
    for (const state of this.#connections.values()) {
      if (state.subscriptions.has(topic) && (!predicate || predicate(state.identity))) this.#deliver(state, envelope);
    }
    return sequence;
  }

  emitToRoom(room, topic, data) {
    const sequence = (this.#topicSequence.get(topic) || 0) + 1;
    this.#topicSequence.set(topic, sequence);
    const envelope = eventEnvelope(topic, sequence, data);
    for (const state of this.#connections.values()) {
      if (state.rooms.has(room)) this.#deliver(state, envelope, { direct: room === state.id });
    }
    return sequence;
  }

  send(state, envelope) {
    if (!state || state.closed) return false;
    const payload = JSON.stringify(envelope);
    if (encodedByteLength(payload) > this.limits.maxMessageBytes) throw Object.assign(new Error("Outgoing message is too large"), { code: "PAYLOAD_TOO_LARGE" });
    if ((state.ws.bufferedAmount || 0) > this.limits.maxBufferedBytes) {
      state.ws.close?.(1013, "Backpressure limit exceeded");
      this.detach(state);
      return false;
    }
    let written = 0;
    try {
      written = state.ws.send(payload);
    } catch (err) {
      // The socket ended between the state.closed check and here (client
      // navigated away / heartbeat-dropped / reconnected). Bun throws
      // "write after end" -- swallow it and mark the connection dead. This
      // must NEVER propagate: an uncaught throw here crashes the whole
      // session server, which then crash-loops on every reconnect.
      state.closed = true;
      try { this.detach(state); } catch { /* ignore */ }
      return false;
    }
    return written !== 0;
  }

  createSocketFacade(state) {
    const socket = {
      id: state.id,
      session: state.identity.session || {},
      data: state.identity,
      emit: (topic, data) => {
        const sequence = (this.#topicSequence.get(topic) || 0) + 1;
        this.#topicSequence.set(topic, sequence);
        return this.#deliver(state, eventEnvelope(topic, sequence, data), { direct: true });
      },
      join: (room) => this.join(state, room),
      leave: (room) => this.leave(state, room),
      on: (event, handler) => {
        if (!state.handlers.has(event)) state.handlers.set(event, new Set());
        state.handlers.get(event).add(handler);
        this.#replayUnhandled(state, event, handler);
        return socket;
      },
      off: (event, handler) => {
        if (handler) state.handlers.get(event)?.delete(handler);
        else state.handlers.delete(event);
        return socket;
      },
      disconnect: () => state.ws.close?.(1000, "Disconnected"),
    };
    return socket;
  }

  /**
   * Keep the latest fire-and-forget event a page sent before any handler for
   * its topic existed (after a restart, pages re-register with
   * services that are still loading). The first handler attached for that
   * topic receives it. Bounded per connection and by age.
   */
  holdUnhandled(state, topic, data) {
    if (!state || state.closed || topic === "disconnect") return;
    state.unhandled ||= new Map();
    state.unhandled.delete(topic);
    state.unhandled.set(topic, { data, at: Date.now() });
    while (state.unhandled.size > UNHANDLED_MAX_TOPICS) state.unhandled.delete(state.unhandled.keys().next().value);
  }

  #replayUnhandled(state, topic, handler) {
    const held = state.unhandled?.get(topic);
    if (!held) return;
    state.unhandled.delete(topic);
    if (Date.now() - held.at > UNHANDLED_MAX_AGE_MS) return;
    queueMicrotask(() => {
      if (state.closed) return;
      Promise.resolve()
        .then(() => handler(held.data, () => {}))
        .catch(err => this.logger?.warn?.(`Replayed ${topic} handler failed: ${err?.message}`));
    });
  }

  async dispatchInbound(state, topic, data, acknowledgement) {
    const handlers = [...(state.handlers.get(topic) || [])];
    for (const handler of handlers) await handler(data, acknowledgement);
    return handlers.length > 0;
  }

  get connectionCount() { return this.#connections.size; }
  connections() { return this.#connections.values(); }
}
