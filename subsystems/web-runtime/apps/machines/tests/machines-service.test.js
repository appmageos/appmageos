import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("MachinesService (Master Domain Orchestrator)", () => {
  let tempDir;
  let service;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-svc-test-${crypto.randomUUID()}`);
    // Create mock appServer
    const mockAppServer = {
      getService: async (name) => {
        if (name === "MachinesService") return service;
        return null;
      }
    };

    service = new MachinesService(mockAppServer, { availability: NO_ENGINE,
      baseDir: tempDir
    });
  });

  afterAll(async () => {
    await service.stop();
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. Initializes and ensures Default environment upon start()", async () => {
    await service.start();

    const envs = await service.environmentManager.listEnvironments();
    expect(envs.length).toBeGreaterThanOrEqual(1);

    const defaultEnv = envs.find(e => e.isDefault || e.name === "Default");
    expect(defaultEnv).toBeDefined();
    expect(defaultEnv.name).toBe("Default");
  });

  test("2. Reconciliation matches runtime containers to metadata components", async () => {
    const env = await service.environmentManager.ensureDefaultEnvironment();
    const wl = await service.workloadManager.createWorkload({
      environmentId: env.id,
      name: "Monitoring Stack"
    });

    // Mock podman response
    const mockCompId = crypto.randomUUID();
    const comp = {
      id: mockCompId,
      environmentId: env.id,
      workloadId: wl.id,
      name: "prometheus",
      runtimeType: "podman-container",
      runtimeName: "am-prom-1234",
      source: { type: "oci", reference: "prom/prometheus" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await service.metadataStore.saveComponent(comp);
    service.stateStore.setComponentIntent(comp);

    // Mock podman listInstances
    service.podmanProvider.listInstances = async () => [
      {
        id: "podman-container-xyz",
        name: "am-prom-1234",
        state: "running",
        labels: { "io.appmage.component": mockCompId }
      }
    ];

    await service.reconcile();

    const updated = service.stateStore.getComponent(mockCompId);
    expect(updated.live.health).toBe("running");
    expect(updated.live.pid).toBe("podman-container-xyz");
  });

  test("3. Clean shutdown unsubscribes all provider streams and tears down stores", async () => {
    await service.stop();
    expect(service.stateStore.listEnvironments()).toHaveLength(0);
    expect(service._eventSubscriptions).toHaveLength(0);
  });

  test("Podman's engine is asked nothing until Machines has a container there; a Box doesn't count", async () => {
    const asked = [];
    const quiet = new MachinesService({ getService: async () => null }, { baseDir: path.join(tempDir, "quiet") });
    quiet.incusProvider.isDaemonRunning = async () => false;
    quiet.podmanProvider.listInstances = async () => { asked.push("list"); return []; };
    quiet.podmanProvider.subscribeEvents = async () => { asked.push("events"); return () => {}; };
    try {
      await quiet.start();
      quiet.stateStore.setComponentIntent({ id: "box", name: "box", runtimeType: "podman-container", box: {} });
      await quiet.reconcile();
      quiet._attachProviderEvents({ incus: false });
      expect(asked).toEqual([]);

      quiet.stateStore.setComponentIntent({ id: "web", name: "web", runtimeType: "podman-container" });
      await quiet.reconcile();
      quiet.componentManager.onPodmanActivity();
      quiet.componentManager.onPodmanActivity();
      expect(asked).toEqual(["list", "events"]);
    } finally { await quiet.stop(); }
  });

  test("4. ServiceRegistry lifecycle hooks: initialize() and destroy() delegate to start() and stop()", async () => {
    let startCalled = false;
    let stopCalled = false;
    const testSvc = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: tempDir });
    testSvc.start = async () => { startCalled = true; };
    testSvc.stop = async () => { stopCalled = true; };

    await testSvc.initialize();
    expect(startCalled).toBe(true);

    await testSvc.destroy();
    expect(stopCalled).toBe(true);
  });
});
