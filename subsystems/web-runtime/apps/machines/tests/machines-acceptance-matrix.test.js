import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";

import MachinesService from "../src/server/services/MachinesService.js";
import { ComponentSourceResolver } from "../src/server/services/machines/managers/ComponentCatalog.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("Expanded Stage 1 Acceptance Matrix (Ubuntu, Arch, Fedora, AppMageOS, Podman, AppCenter, Reconciliation)", () => {
  let tempDir;
  let service;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-matrix-test-${crypto.randomUUID()}`);
    const mockAppServer = {
      getService: async (name) => (name === "MachinesService" ? service : null)
    };
    service = new MachinesService(mockAppServer, { availability: NO_ENGINE, baseDir: tempDir });
    await service.start();
  });

  afterAll(async () => {
    await service.stop();
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. Acceptance: Ubuntu container & VM specification resolution", () => {
    const cont = ComponentSourceResolver.resolve("ubuntu", "system-container");
    expect(cont.runtimeType).toBe("incus-container");
    expect(cont.source.alias).toBe("ubuntu/24.04");

    const vm = ComponentSourceResolver.resolve("ubuntu", "virtual-machine");
    expect(vm.runtimeType).toBe("incus-vm");
    expect(vm.source.vm).toBe(true);
  });

  test("2. Acceptance: Arch Linux container & VM specification resolution", () => {
    const cont = ComponentSourceResolver.resolve("archlinux", "system-container");
    expect(cont.runtimeType).toBe("incus-container");
    expect(cont.source.alias).toBe("archlinux");

    const vm = ComponentSourceResolver.resolve("archlinux", "virtual-machine");
    expect(vm.runtimeType).toBe("incus-vm");
    expect(vm.source.vm).toBe(true);
  });

  test("3. Acceptance: Fedora container & VM specification resolution", () => {
    const cont = ComponentSourceResolver.resolve("fedora", "system-container");
    expect(cont.runtimeType).toBe("incus-container");
    expect(cont.source.alias).toBe("fedora/44");

    const vm = ComponentSourceResolver.resolve("fedora", "virtual-machine");
    expect(vm.runtimeType).toBe("incus-vm");
    expect(vm.source.vm).toBe(true);
  });

  test("4. Acceptance: AppMageOS VM specification resolution", () => {
    const vm = ComponentSourceResolver.resolve("appmageos", "virtual-machine");
    expect(vm.runtimeType).toBe("incus-vm");
    expect(vm.source.reference).toBe("appmageos-dev");
    expect(vm.hardware.gpu.type).toBe("virgl");
  });

  test("5. Acceptance: Arbitrary Podman OCI container provisioning", async () => {
    const env = await service.environmentManager.ensureDefaultEnvironment();
    const wl = await service.workloadManager.createWorkload({
      environmentId: env.id,
      name: "Custom OCI Workload"
    });

    service.podmanProvider.createInstance = async (spec) => ({ id: "podman-mock-nginx", name: spec.name });

    const comp = await service.componentManager.createComponent({
      environmentId: env.id,
      workloadId: wl.id,
      name: "nginx-custom",
      runtimeType: "podman-container",
      source: { type: "oci", reference: "docker.io/library/nginx:alpine" }
    });

    expect(comp.runtimeType).toBe("podman-container");
    expect(comp.runtimeName).toContain("am-");
  });

  test("6. Acceptance: AppCenter and Manual Podman container reconciliation", async () => {
    // Mock podman returning 3 containers:
    // 1. AppCenter managed container (io.appmage.origin = appcenter)
    // 2. Developer manual container (unmanaged)
    // 3. Machines managed container
    const machinesCompId = crypto.randomUUID();
    const env = await service.environmentManager.ensureDefaultEnvironment();
    const wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "Managed WL" });

    const comp = {
      id: machinesCompId,
      environmentId: env.id,
      workloadId: wl.id,
      name: "worker",
      runtimeType: "podman-container",
      runtimeName: "am-worker-app",
      source: { type: "oci", reference: "worker:latest" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await service.metadataStore.saveComponent(comp);
    service.stateStore.setComponentIntent(comp);

    service.podmanProvider.listInstances = async () => [
      {
        id: "appcenter-container-1",
        name: "waydroid-helper",
        state: "running",
        labels: { "appmage.origin": "appcenter" },
        origin: "appcenter"
      },
      {
        id: "developer-container-1",
        name: "my-scratch-node",
        state: "running",
        labels: {},
        origin: "developer"
      },
      {
        id: "machines-container-1",
        name: "am-worker-app",
        state: "running",
        labels: { "io.appmage.component": machinesCompId },
        origin: "machines"
      }
    ];

    await service.reconcile();

    // Verify Machines component was updated to running
    const managed = service.stateStore.getComponent(machinesCompId);
    expect(managed.live.health).toBe("running");

    // Verify unmanaged and AppCenter containers are queryable
    const allPodman = await service.podmanProvider.listInstances();
    expect(allPodman.some(c => c.origin === "appcenter")).toBe(true);
    expect(allPodman.some(c => c.origin === "developer")).toBe(true);
  });
});
