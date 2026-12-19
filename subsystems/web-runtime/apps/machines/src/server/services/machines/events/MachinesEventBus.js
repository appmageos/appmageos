import { EventEmitter } from "node:events";
import { Logger } from "@appmage/app-sdk/server";
import { MachinesEventSchema } from "../types/MachinesTypes.js";

/**
 * MachinesEventBus — Normalized, Filterable Event Hub for Machines Subsystem
 */
export class MachinesEventBus {
  constructor() {
    this._emitter = new EventEmitter();
    this._emitter.setMaxListeners(200);
    this._sequence = 0;
    this.log = Logger.getLogger("machines-event-bus");
  }

  get currentSequence() {
    return this._sequence;
  }

  /**
   * Publish an event onto the bus.
   * @param {string} type e.g. "component.state.changed"
   * @param {Object} details { environmentId, workloadId, componentId, source, payload }
   */
  publish(type, details = {}) {
    this._sequence += 1;
    const event = {
      sequence: this._sequence,
      timestamp: new Date().toISOString(),
      type,
      environmentId: details.environmentId,
      workloadId: details.workloadId,
      componentId: details.componentId,
      source: details.source || "machines",
      payload: details.payload || {}
    };

    try {
      MachinesEventSchema.parse(event);
    } catch (err) {
      this.log.warn("Invalid event envelope rejected", { error: err.message, type });
      return null;
    }

    this.log.debug(`Event #${event.sequence} [${event.type}] from ${event.source}`);
    this._emitter.emit("event", event);
    this._emitter.emit(`type:${type}`, event);

    if (event.environmentId) {
      this._emitter.emit(`env:${event.environmentId}`, event);
    }
    if (event.workloadId) {
      this._emitter.emit(`workload:${event.workloadId}`, event);
    }
    if (event.componentId) {
      this._emitter.emit(`component:${event.componentId}`, event);
    }

    return event;
  }

  /**
   * Subscribe to events matching filter options.
   * @param {Function} handler (event) => void
   * @param {Object} filter { environmentId, workloadId, componentId, type, category }
   * @returns {Function} Unsubscribe function
   */
  subscribe(handler, filter = {}) {
    const listener = (event) => {
      if (filter.environmentId && event.environmentId !== filter.environmentId) return;
      if (filter.workloadId && event.workloadId !== filter.workloadId) return;
      if (filter.componentId && event.componentId !== filter.componentId) return;
      if (filter.type && event.type !== filter.type) return;
      if (filter.category && !event.type.startsWith(`${filter.category}.`)) return;

      try {
        handler(event);
      } catch (err) {
        this.log.error("Subscriber error handling event", { error: err.message, eventType: event.type });
      }
    };

    this._emitter.on("event", listener);
    return () => {
      this._emitter.off("event", listener);
    };
  }

  clear() {
    this._emitter.removeAllListeners();
    this._sequence = 0;
  }
}
