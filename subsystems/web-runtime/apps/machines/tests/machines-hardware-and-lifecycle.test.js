import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";

import MachinesService from "../src/server/services/MachinesService.js";
import MachinesEnvironmentRpc from "../src/server/rpc/MachinesEnvironmentRpc.js";
import MachinesWorkloadRpc from "../src/server/rpc/MachinesWorkloadRpc.js";
import MachinesComponentRpc from "../src/server/rpc/MachinesComponentRpc.js";
import MachinesResourceRpc from "../src/server/rpc/MachinesResourceRpc.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("Machines Everyday Hardware, Overlays & Full Lifecycle Suite", () => {
  let tempDir;
  let service;
  let mockAppServer;
  let mockReq;
  let envRpc;
  let wlRpc;
  let compRpc;
  let resRpc;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-hw-test-${crypto.randomUUID()}`);
    mockAppServer = {
      getService: async (name) => {
        if (name === "MachinesService") return service;
        return null;
      }
    };

    service = new MachinesService(mockAppServer, { availability: NO_ENGINE, baseDir: tempDir });
    await service.start();

    mockReq = { context: { uid: 1000 } };
    envRpc = new MachinesEnvironmentRpc(mockReq, mockAppServer);
    wlRpc = new MachinesWorkloadRpc(mockReq, mockAppServer);
    compRpc = new MachinesComponentRpc(mockReq, mockAppServer);
    resRpc = new MachinesResourceRpc(mockReq, mockAppServer);
  });

  afterAll(async () => {
    await service.stop();
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. Virtual Machine with ISO Boot, Boot Priority, USB Passthrough, and virtiofs Mount", async () => {
    const env = await envRpc.create({ name: "KVM Testing" });
    const wl = await wlRpc.create({ environmentId: env.id, name: "OS Dev Lab" });

    // Mock Incus Provider createInstance to capture the payload
    let capturedPayload = null;
    service.incusProvider.createInstance = async (spec) => {
      capturedPayload = spec;
      return { id: "mock-vm-instance", name: spec.name };
    };

    const vmSpec = {
      name: "custom-arch-vm",
      environmentId: env.id,
      workloadId: wl.id,
      runtimeType: "incus-vm",
      ephemeral: true,
      source: {
        type: "none",
        isoPath: "/home/user/Downloads/archlinux.iso",
        bootPriority: 10
      },
      hardware: {
        cpu: { cores: 8 },
        memory: { sizeString: "16GiB" },
        disk: { sizeString: "80GiB" },
        gpu: { type: "virgl" }
      },
      security: {
        secureboot: false,
        tpm: true,
        nesting: true
      },
      usbDevices: [
        { vendorId: "1050", productId: "0407" }
      ],
      mounts: [
        { host: "/home/user/Projects", container: "/workspace", readOnly: false }
      ],
      sysexts: [
        { name: "waydroid", path: "/var/lib/appmage/sysexts/waydroid.sysext.raw" }
      ]
    };

    const comp = await compRpc.create(vmSpec);
    expect(comp.id).toBeDefined();
    expect(comp.runtimeType).toBe("incus-vm");
    expect(capturedPayload).not.toBeNull();
    expect(capturedPayload.hardware.cpu.cores).toBe(8);
    expect(capturedPayload.hardware.memory.sizeString).toBe("16GiB");
  });

  test("2. Application Container with Port Mappings, Volume Mounts, Env Vars, and Device Passthrough", async () => {
    const env = await envRpc.create({ name: "Containers Env" });
    const wl = await wlRpc.create({ environmentId: env.id, name: "Database Cluster" });

    let capturedPodmanSpec = null;
    service.podmanProvider.createInstance = async (spec) => {
      capturedPodmanSpec = spec;
      return { Id: "mock-postgres-id" };
    };

    const cntSpec = {
      name: "postgres-primary",
      environmentId: env.id,
      workloadId: wl.id,
      runtimeType: "podman-container",
      source: { type: "oci", reference: "docker.io/library/postgres:16" },
      ports: [{ host: 5432, container: 5432, protocol: "tcp" }],
      mounts: [{ host: "/home/user/pgdata", container: "/var/lib/postgresql/data", readOnly: false }],
      environmentVariables: { POSTGRES_PASSWORD: "supersecretpassword", POSTGRES_DB: "main" },
      devices: [{ path: "/dev/ttyUSB0" }],
      hardware: {
        cpu: { cores: 4 },
        memory: { sizeBytes: 4 * 1024 * 1024 * 1024 }
      }
    };

    const comp = await compRpc.create(cntSpec);
    expect(comp.id).toBeDefined();
    expect(comp.runtimeType).toBe("podman-container");
    expect(capturedPodmanSpec).not.toBeNull();
    expect(capturedPodmanSpec.ports[0].host).toBe(5432);
    expect(capturedPodmanSpec.environmentVariables.POSTGRES_DB).toBe("main");
  });

  test("3. Practical Lifecycle Actions: Start, Stop, Pause, Unpause, Reset to Clean, and Delete", async () => {
    const env = await envRpc.create({ name: "Lifecycle Env" });
    const wl = await wlRpc.create({ environmentId: env.id, name: "Service Stack" });

    let started = false;
    let stopped = false;
    let paused = false;
    let unpaused = false;
    let deleted = false;

    service.podmanProvider.createInstance = async () => ({ Id: "mock-lifecycle-id" });
    service.podmanProvider.startInstance = async () => { started = true; return true; };
    service.podmanProvider.stopInstance = async () => { stopped = true; return true; };
    service.podmanProvider.pauseInstance = async () => { paused = true; return true; };
    service.podmanProvider.unpauseInstance = async () => { unpaused = true; return true; };
    service.podmanProvider.deleteInstance = async () => { deleted = true; return true; };
    service.podmanProvider.renameInstance = async () => true;
    service.podmanProvider.writeOut = async () => {};
    // The engine answers the existence lookup: delete must reach it (an unanswered lookup now keeps the record).
    service.podmanProvider.getInstance = async (name) => {
      if (name.endsWith("-new")) throw Object.assign(new Error("no such container"), { statusCode: 404 });
      return { Id: "mock-lifecycle-id" };
    };

    const comp = await compRpc.create({
      name: "lifecycle-service",
      environmentId: env.id,
      workloadId: wl.id,
      runtimeType: "podman-container",
      source: { type: "oci", reference: "nginx:alpine" }
    });

    // Start
    await compRpc.start({ id: comp.id });
    expect(started).toBe(true);

    // Pause (cgroup freeze)
    await compRpc.pause({ id: comp.id });
    expect(paused).toBe(true);

    // Unpause (cgroup unfreeze)
    await compRpc.unpause({ id: comp.id });
    expect(unpaused).toBe(true);

    // Stop
    await compRpc.stop({ id: comp.id });
    expect(stopped).toBe(true);

    // Reset to clean
    await compRpc.reset({ id: comp.id });

    // Delete
    const isDeleted = await compRpc.delete({ id: comp.id });
    expect(isDeleted).toBe(true);
    expect(deleted).toBe(true);
  });

  test("4. Shared resources that exist: list and delete", async () => {
    const env = await envRpc.create({ name: "Resources Env" });
    const wl = await wlRpc.create({ environmentId: env.id, name: "Storage Stack" });

    const vol = await service.resourceManager.createResource({
      environmentId: env.id,
      workloadId: wl.id,
      name: "fast-nvme-vol",
      type: "volume",
      config: { sizeGb: 50, fsType: "btrfs" }
    });
    expect(vol.id).toBeDefined();
    expect(vol.name).toBe("fast-nvme-vol");

    const mount = await service.resourceManager.createResource({
      environmentId: env.id,
      workloadId: wl.id,
      name: "project-src-mount",
      type: "mount",
      config: { hostPath: "/home/user/Projects", containerPath: "/workspace", readOnly: false }
    });
    expect(mount.id).toBeDefined();

    const list = await resRpc.list({ environmentId: env.id, workloadId: wl.id });
    expect(list.length).toBe(2);

    const delResult = await resRpc.delete({ id: vol.id });
    expect(delResult).toBe(true);

    const afterList = await resRpc.list({ environmentId: env.id, workloadId: wl.id });
    expect(afterList.length).toBe(1);
    expect(afterList[0].id).toBe(mount.id);
  });
});
