import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";

import MachinesService from "../src/server/services/MachinesService.js";
import { ComponentCatalog, ComponentSourceResolver } from "../src/server/services/machines/managers/ComponentCatalog.js";
import MachinesComponentRpc from "../src/server/rpc/MachinesComponentRpc.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("Machines OS Catalog & TaskRunner Integration Suite", () => {
  let tempDir;
  let service;
  let mockTaskRunner;
  let createdTasks = [];

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-catalog-test-${crypto.randomUUID()}`);
    createdTasks = [];

    mockTaskRunner = {
      createTask: (type, message, metadata) => {
        const t = { id: crypto.randomUUID(), type, message, metadata, status: "pending", progress: 0 };
        createdTasks.push(t);
        return t;
      },
      updateTask: (task, updates) => {
        Object.assign(task, updates);
      },
      broadcastTasks: () => {}
    };

    const mockAppServer = {
      getService: async (name) => {
        if (name === "MachinesService") return service;
        if (name === "TaskRunnerService") return mockTaskRunner;
        return null;
      }
    };

    service = new MachinesService(mockAppServer, { availability: NO_ENGINE, baseDir: tempDir, processUid: 1000 });
    await service.start();
  });

  afterAll(async () => {
    await service.stop();
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. ComponentCatalog.list returns rich VM presets for both GUI and Console", () => {
    const allVmItems = ComponentCatalog.list({ runtimeType: "incus-vm" });
    expect(allVmItems.length).toBeGreaterThanOrEqual(10);

    const guiVms = ComponentCatalog.list({ runtimeType: "incus-vm", profile: "gui" });
    expect(guiVms.map(item => item.id)).toEqual(["appmageos", "ubuntu", "opensuse", "windows"]);
    for (const item of guiVms) {
      expect(item.profile).toBe("gui");
      expect(item.hardware.memory.sizeBytes).toBeGreaterThanOrEqual(2 * 1024 * 1024 * 1024);
      if (!item.requiresIso) {
        expect(item.hardware.gpu.type).toBe("virgl");
      }
    }

    const consoleVms = ComponentCatalog.list({ runtimeType: "incus-vm", profile: "console" });
    expect(consoleVms.length).toBeGreaterThanOrEqual(5);
    for (const item of consoleVms) {
      expect(item.profile).toBe("console");
      expect(item.hardware.gpu.type).toBe("none");
    }
  });

  test("2. ComponentCatalog.list returns comprehensive System Container presets", () => {
    const containers = ComponentCatalog.list({ runtimeType: "incus-container" });
    expect(containers.length).toBeGreaterThanOrEqual(9);

    const aliases = containers.map(c => c.source?.alias);
    expect(aliases).toContain("ubuntu/24.04");
    expect(aliases).toContain("debian/12");
    expect(aliases).toContain("archlinux");
    expect(aliases).toContain("alpine/3.24");
    expect(aliases).toContain("fedora/44");
    expect(aliases).toContain("rockylinux/9");
    expect(aliases).toContain("opensuse/tumbleweed");
    expect(aliases).toContain("kali");
    expect(aliases).toContain("gentoo/openrc");
  });

  test("3. MachinesComponentRpc.getCatalog returns filtered presets via RPC", async () => {
    const rpc = new MachinesComponentRpc({ headers: {} }, service.appServer);
    const result = await rpc.getCatalog({ runtimeType: "incus-vm", profile: "gui" });
    expect(Array.isArray(result)).toBe(true);
    expect(result.map(r => r.id)).toEqual(["ubuntu", "opensuse", "windows"]);   // AppMageOS only where its image is
  });

  test("4. ComponentManager delegates creation to TaskRunnerService", async () => {
    service.incusProvider.createInstance = async (spec) => ({ id: spec.name, status: "created" });

    const defaultEnv = await service.environmentManager.ensureDefaultEnvironment("user", 1000);
    const workload = await service.workloadManager.createWorkload({
      environmentId: defaultEnv.id,
      name: "test-stack"
    }, "user", 1000);

    const component = await service.componentManager.createComponent({
      environmentId: defaultEnv.id,
      workloadId: workload.id,
      name: "taskrunner-test-vm",
      runtimeType: "incus-vm",
      source: { type: "incus-remote", reference: "images:ubuntu/24.04", alias: "ubuntu/24.04" },
      hardware: {
        cpu: { cores: 2 },
        memory: { sizeString: "2GiB" },
        disk: { sizeString: "10GiB" },
        gpu: { type: "virgl" }
      }
    }, "user", 1000);

    expect(component.name).toBe("taskrunner-test-vm");
    expect(createdTasks.length).toBeGreaterThan(0);
    const provTask = createdTasks.find(t => t.type === "machines-provision");
    expect(provTask).toBeDefined();
    expect(provTask.metadata.name).toBe("taskrunner-test-vm");
    expect(provTask.metadata.componentId).toBe(component.id);
    expect(provTask.status).toBe("completed");
    expect(provTask.progress).toBe(100);
  });
});
