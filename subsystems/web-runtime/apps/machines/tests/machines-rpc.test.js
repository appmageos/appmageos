import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";

import MachinesService from "../src/server/services/MachinesService.js";
import MachinesEnvironmentRpc from "../src/server/rpc/MachinesEnvironmentRpc.js";
import MachinesWorkloadRpc from "../src/server/rpc/MachinesWorkloadRpc.js";
import MachinesComponentRpc from "../src/server/rpc/MachinesComponentRpc.js";
import MachinesBlueprintRpc from "../src/server/rpc/MachinesBlueprintRpc.js";
import MachinesImageRpc from "../src/server/rpc/MachinesImageRpc.js";
import MachinesResourceRpc from "../src/server/rpc/MachinesResourceRpc.js";
import MachinesConsoleRpc from "../src/server/rpc/MachinesConsoleRpc.js";
import MachinesOperationRpc from "../src/server/rpc/MachinesOperationRpc.js";
import MachinesMetricsRpc from "../src/server/rpc/MachinesMetricsRpc.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("Machines RPC Layer Suite (All 8 RPC Handlers)", () => {
  let tempDir;
  let service;
  let mockAppServer;
  let mockReq;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-rpc-test-${crypto.randomUUID()}`);
    mockAppServer = {
      getService: async (name) => {
        if (name === "MachinesService") return service;
        return null;
      }
    };

    service = new MachinesService(mockAppServer, { availability: NO_ENGINE, baseDir: tempDir, processUid: 1000 });
    await service.start();

    mockReq = { context: { uid: 1000 } };
  });

  afterAll(async () => {
    await service.stop();
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. MachinesEnvironmentRpc: create, list, get, planDelete", async () => {
    const rpc = new MachinesEnvironmentRpc(mockReq, mockAppServer);
    const created = await rpc.create({ name: "Dev Cluster" });
    expect(created.name).toBe("Dev Cluster");

    const list = await rpc.list();
    expect(list.some(e => e.id === created.id)).toBe(true);

    const got = await rpc.get({ id: created.id });
    expect(got.id).toBe(created.id);

    const plan = await rpc.planDelete({ id: created.id });
    expect(plan.environmentId).toBe(created.id);
  });

  test("2. MachinesWorkloadRpc: create, list, export to blueprint", async () => {
    const envRpc = new MachinesEnvironmentRpc(mockReq, mockAppServer);
    const env = await envRpc.create({ name: "App Env" });

    const wlRpc = new MachinesWorkloadRpc(mockReq, mockAppServer);
    const wl = await wlRpc.create({ environmentId: env.id, name: "Database" });
    expect(wl.name).toBe("Database");

    const list = await wlRpc.list({ environmentId: env.id });
    expect(list.some(w => w.id === wl.id)).toBe(true);

    const bp = await wlRpc.saveAsBlueprint({ id: wl.id, blueprintName: "DB Blueprint" });
    expect(bp.metadata.name).toBe("DB Blueprint");
  });

  test("3. MachinesBlueprintRpc: list, get, save, apply", async () => {
    const bpRpc = new MachinesBlueprintRpc(mockReq, mockAppServer);
    const envRpc = new MachinesEnvironmentRpc(mockReq, mockAppServer);
    const env = await envRpc.create({ name: "Blueprint Target" });

    const bp = await bpRpc.save({
      blueprint: {
        id: "test-microservices",
        metadata: { name: "Microservices Stack" },
        components: [
          {
            name: "gateway",
            runtimeType: "podman-container",
            source: { type: "oci", reference: "traefik:latest" }
          }
        ]
      }
    });

    expect(bp.id).toBe("test-microservices");
    const retrieved = await bpRpc.get({ id: bp.id });
    expect(retrieved.metadata.name).toBe("Microservices Stack");

    // Mock podman createInstance for apply
    service.podmanProvider.createInstance = async () => ({ id: "mock-traefik" });
    const applied = await bpRpc.apply({ blueprintId: bp.id, environmentId: env.id });
    expect(applied.id).toBeDefined();
  });

  test("4. MachinesConsoleRpc, OperationRpc, and MetricsRpc handlers respond accurately", async () => {
    const consoleRpc = new MachinesConsoleRpc(mockReq, mockAppServer);
    // A console is requested for an owned VM component; the VM name is derived server side.
    const now = new Date().toISOString();
    const vm = { id: crypto.randomUUID(), environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "dev", runtimeType: "incus-vm", runtimeName: "dev-vm", source: { type: "incus-remote", reference: "u" }, createdAt: now, updatedAt: now };
    await service.metadataStore.saveComponent(vm, "user", 1000);
    service.stateStore.setComponentIntent(vm);
    const session = await consoleRpc.requestSession({ componentId: vm.id });
    expect(session.sessionId).toContain("dev-vm");

    const opRpc = new MachinesOperationRpc(mockReq, mockAppServer);
    const { id } = service.operationManager.createOperation("task.sync", "Syncing data");
    const op = await opRpc.get({ id });
    expect(op.description).toBe("Syncing data");

    const metricsRpc = new MachinesMetricsRpc(mockReq, mockAppServer);
    const snapshot = await metricsRpc.getSnapshot({});
    expect(snapshot.status).toBe("active");
  });

  test("5. MachinesResourceRpc: list, get, and delete shared resources that exist", async () => {
    const envRpc = new MachinesEnvironmentRpc(mockReq, mockAppServer);
    const env = await envRpc.create({ name: "Resource Env" });

    const resRpc = new MachinesResourceRpc(mockReq, mockAppServer);
    const created = await service.resourceManager.createResource({
      environmentId: env.id,
      name: "shared-workspace-vol",
      type: "volume",
      config: { hostPath: "/home/user/project", containerPath: "/workspace", readOnly: false }
    }, "user", 1000);

    expect(created.name).toBe("shared-workspace-vol");
    expect(created.type).toBe("volume");

    const list = await resRpc.list({ environmentId: env.id });
    expect(list.some(r => r.id === created.id)).toBe(true);

    const got = await resRpc.get({ id: created.id });
    expect(got.id).toBe(created.id);

    const deleted = await resRpc.delete({ id: created.id });
    expect(deleted).toBe(true);

    const afterList = await resRpc.list({ environmentId: env.id });
    expect(afterList.some(r => r.id === created.id)).toBe(false);
  });
});
