import { test, expect, describe } from "bun:test";
import crypto from "node:crypto";
import {
  EnvironmentSchema,
  WorkloadSchema,
  ComponentSchema,
  ResourceSchema,
  BlueprintSchema,
  MachinesEventSchema,
  HardwareSpecsSchema,
  ComponentSourceSchema
} from "../src/server/services/machines/types/MachinesTypes.js";

describe("Machines Domain Schemas & Invariants (MachinesTypes.js)", () => {
  test("1. Intent-Only Persistence: Runtime status is NOT permitted in metadata schemas", () => {
    const rawComponent = {
      id: crypto.randomUUID(),
      environmentId: crypto.randomUUID(),
      workloadId: crypto.randomUUID(),
      name: "test-component",
      runtimeType: "incus-vm",
      source: {
        type: "incus-remote",
        reference: "ubuntu/24.04",
        remote: "images",
        vm: true
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // Attempting to store runtime status
      status: "running"
    };

    const parsed = ComponentSchema.parse(rawComponent);
    // In Zod default strip mode, status must not be part of parsed schema
    expect(parsed.status).toBeUndefined();
  });

  test("2. EnvironmentSchema parses valid intent and generates defaults", () => {
    const env = {
      id: crypto.randomUUID(),
      name: "Production Env",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const parsed = EnvironmentSchema.parse(env);
    expect(parsed.name).toBe("Production Env");
    expect(parsed.scope).toBe("user");
    expect(parsed.isDefault).toBe(false);
    expect(parsed.workloadIds).toEqual([]);
    expect(parsed.ownedResourceIds).toEqual([]);
  });

  test("3. WorkloadSchema references components and resources by ID", () => {
    const compId1 = crypto.randomUUID();
    const compId2 = crypto.randomUUID();
    const resId = crypto.randomUUID();

    const workload = {
      id: crypto.randomUUID(),
      environmentId: crypto.randomUUID(),
      name: "Web Stack",
      componentIds: [compId1, compId2],
      resourceIds: [resId],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const parsed = WorkloadSchema.parse(workload);
    expect(parsed.componentIds).toHaveLength(2);
    expect(parsed.resourceIds).toHaveLength(1);
    expect(parsed.lifecyclePolicy.autoStart).toBe(false);
  });

  test("4. HardwareSpecsSchema enforces memory floor and default GPU virgl", () => {
    const hw = HardwareSpecsSchema.parse({});
    expect(hw.cpu.cores).toBe(2);
    expect(hw.memory.sizeBytes).toBe(2147483648); // 2 GiB
    expect(hw.gpu.type).toBe("virgl");
  });

  test("5. BlueprintSchema validates declarative template specifications", () => {
    const bp = {
      id: "redis-cluster",
      metadata: {
        name: "Redis Standalone",
        description: "In-memory database"
      },
      components: [
        {
          name: "redis",
          runtimeType: "podman-container",
          source: {
            type: "oci",
            reference: "docker.io/library/redis:alpine"
          }
        }
      ]
    };

    const parsed = BlueprintSchema.parse(bp);
    expect(parsed.metadata.name).toBe("Redis Standalone");
    expect(parsed.components).toHaveLength(1);
  });

  test("6. MachinesEventSchema validates canonical event envelopes", () => {
    const event = {
      sequence: 42,
      timestamp: new Date().toISOString(),
      type: "component.state.changed",
      source: "incus",
      payload: { health: "running" }
    };

    const parsed = MachinesEventSchema.parse(event);
    expect(parsed.sequence).toBe(42);
    expect(parsed.source).toBe("incus");
  });
});
