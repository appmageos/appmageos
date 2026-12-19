import { test, expect, describe } from "bun:test";
import crypto from "node:crypto";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";

describe("MachinesEventBus (Normalized Event Delivery Hub)", () => {
  test("1. Monotonic sequence counter increments with every published event", () => {
    const bus = new MachinesEventBus();
    expect(bus.currentSequence).toBe(0);

    const ev1 = bus.publish("component.created", { source: "machines" });
    expect(ev1.sequence).toBe(1);

    const ev2 = bus.publish("component.started", { source: "machines" });
    expect(ev2.sequence).toBe(2);
    expect(bus.currentSequence).toBe(2);
  });

  test("2. Topic & Category Filtering", () => {
    const bus = new MachinesEventBus();
    const envId = crypto.randomUUID();
    const receivedEnv = [];
    const receivedCategory = [];

    const unsubEnv = bus.subscribe(e => receivedEnv.push(e), { environmentId: envId });
    const unsubCat = bus.subscribe(e => receivedCategory.push(e), { category: "component" });

    // Publish matching events
    bus.publish("component.state.changed", {
      environmentId: envId,
      source: "incus",
      payload: { state: "running" }
    });

    // Publish non-matching event for envId
    bus.publish("workload.created", {
      environmentId: crypto.randomUUID(),
      source: "machines"
    });

    expect(receivedEnv).toHaveLength(1);
    expect(receivedCategory).toHaveLength(1);
    expect(receivedEnv[0].type).toBe("component.state.changed");

    unsubEnv();
    unsubCat();

    bus.publish("component.stopped", { environmentId: envId, source: "incus" });
    expect(receivedEnv).toHaveLength(1); // Unsubscribed, so not received
  });
});
