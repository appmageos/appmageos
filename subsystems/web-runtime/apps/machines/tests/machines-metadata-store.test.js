import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";

describe("MachinesMetadataStore (Asynchronous File-Backed Intent Persistence)", () => {
  let tempDir;
  let store;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-test-store-${crypto.randomUUID()}`);
    store = new MachinesMetadataStore({ baseDir: tempDir, processUid: 1000 });
  });

  afterAll(async () => {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. Initializes directory hierarchy asynchronously without blocking", async () => {
    const root = await store.initStore("user", 1000);
    expect(root).toContain("users/1000");
  });

  test("2. Saves and reads Environment intent atomically", async () => {
    const env = {
      id: crypto.randomUUID(),
      name: "Staging Cluster",
      description: "Staging workloads",
      scope: "user",
      isDefault: false,
      workloadIds: [],
      ownedResourceIds: [],
      policies: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await store.saveEnvironment(env, "user", 1000);
    expect(saved.id).toBe(env.id);

    const loaded = await store.getEnvironment(env.id, "user", 1000);
    expect(loaded).not.toBeNull();
    expect(loaded.name).toBe("Staging Cluster");
  });

  test("3. Concurrency Queue: Multiple rapid writes to the same entity resolve in order", async () => {
    const compId = crypto.randomUUID();
    const baseComp = {
      id: compId,
      environmentId: crypto.randomUUID(),
      workloadId: crypto.randomUUID(),
      name: "worker-0",
      runtimeType: "podman-container",
      source: { type: "oci", reference: "busybox:latest" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Dispatch 5 concurrent writes with increasing update numbers
    const promises = [1, 2, 3, 4, 5].map(v => {
      return store.saveComponent({
        ...baseComp,
        name: `worker-v${v}`,
        updatedAt: new Date().toISOString()
      }, "user", 1000);
    });

    await Promise.all(promises);

    const final = await store.getComponent(compId, "user", 1000);
    expect(final.name).toBe("worker-v5");
  });

  test("4. Lists and deletes entities safely", async () => {
    const resId = crypto.randomUUID();
    const res = {
      id: resId,
      environmentId: crypto.randomUUID(),
      name: "data-volume",
      type: "volume",
      ownership: "workload",
      config: { size: "10GiB" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await store.saveResource(res, "user", 1000);
    const list = await store.listResources("user", 1000);
    expect(list.some(r => r.id === resId)).toBe(true);

    const deleted = await store.deleteResource(resId, "user", 1000);
    expect(deleted).toBe(true);

    const check = await store.getResource(resId, "user", 1000);
    expect(check).toBeNull();
  });

  test("5. Cross-directory resilience: Entities discovered across candidate roots", async () => {
    const env = {
      id: crypto.randomUUID(),
      name: "Resilient Env",
      description: "Fallback test",
      scope: "user",
      isDefault: false,
      workloadIds: [],
      ownedResourceIds: [],
      policies: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await store.saveEnvironment(env, "user", 1000);
    expect(saved.id).toBe(env.id);

    const retrieved = await store.getEnvironment(env.id, "user", 1000);
    expect(retrieved).not.toBeNull();
    expect(retrieved.name).toBe("Resilient Env");

    const list = await store.listEnvironments("user", 1000);
    expect(list.some(e => e.id === env.id)).toBe(true);
  });
});
