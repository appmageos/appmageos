import { test, expect, describe } from "bun:test";
import crypto from "node:crypto";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";

describe("MachinesStateStore (Dynamic In-Memory State & Health Aggregator)", () => {
  test("1. Stores intent and separates live dynamic updates", () => {
    const bus = new MachinesEventBus();
    const store = new MachinesStateStore(bus);

    const compId = crypto.randomUUID();
    const envId = crypto.randomUUID();
    const wlId = crypto.randomUUID();

    store.setEnvironmentIntent({ id: envId, name: "Test Env" });
    store.setWorkloadIntent({ id: wlId, environmentId: envId, name: "Web Stack" });
    store.setComponentIntent({
      id: compId,
      environmentId: envId,
      workloadId: wlId,
      name: "nginx",
      runtimeType: "podman-container"
    });

    const initial = store.getComponent(compId);
    expect(initial.intent.name).toBe("nginx");
    expect(initial.live.health).toBe("unknown");

    // Dynamic provider update
    store.updateComponentLive(compId, {
      health: "running",
      providerStatus: "running",
      ipv4: "10.0.3.15"
    });

    const updated = store.getComponent(compId);
    expect(updated.live.health).toBe("running");
    expect(updated.live.ipv4).toBe("10.0.3.15");

    // Check workload and environment health propagation
    const wl = store.getWorkload(wlId);
    expect(wl.live.health).toBe("running");

    const env = store.getEnvironment(envId);
    expect(env.live.health).toBe("running");
  });

  test("2. Recomputes aggregate health: Degraded if any component is in error", () => {
    const bus = new MachinesEventBus();
    const store = new MachinesStateStore(bus);

    const envId = crypto.randomUUID();
    const wlId = crypto.randomUUID();
    const comp1 = crypto.randomUUID();
    const comp2 = crypto.randomUUID();

    store.setEnvironmentIntent({ id: envId, name: "Test Env" });
    store.setWorkloadIntent({ id: wlId, environmentId: envId, name: "App Stack" });
    store.setComponentIntent({ id: comp1, environmentId: envId, workloadId: wlId, name: "api" });
    store.setComponentIntent({ id: comp2, environmentId: envId, workloadId: wlId, name: "db" });

    store.updateComponentLive(comp1, { health: "running" });
    store.updateComponentLive(comp2, { health: "error" });

    const wl = store.getWorkload(wlId);
    expect(wl.live.health).toBe("degraded");

    const env = store.getEnvironment(envId);
    expect(env.live.health).toBe("degraded"); // Refelects degraded workload
  });
});
