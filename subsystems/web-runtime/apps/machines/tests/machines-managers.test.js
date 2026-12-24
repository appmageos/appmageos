import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";

import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { EnvironmentManager } from "../src/server/services/machines/managers/EnvironmentManager.js";
import { ResourceManager } from "../src/server/services/machines/managers/ResourceManager.js";
import { BlueprintManager } from "../src/server/services/machines/managers/BlueprintManager.js";
import { OperationManager } from "../src/server/services/machines/managers/OperationManager.js";
import { ConsoleManager } from "../src/server/services/machines/managers/ConsoleManager.js";
import { ComponentCatalog, ComponentSourceResolver } from "../src/server/services/machines/managers/ComponentCatalog.js";

describe("Machines Specialized Managers & Catalog Suite", () => {
  let tempDir;
  let metadataStore;
  let eventBus;
  let stateStore;
  let envManager;
  let resManager;
  let opManager;
  let consoleManager;

  beforeAll(async () => {
    tempDir = path.join(os.tmpdir(), `machines-mgr-test-${crypto.randomUUID()}`);
    metadataStore = new MachinesMetadataStore({ baseDir: tempDir, processUid: 1000 });
    eventBus = new MachinesEventBus();
    stateStore = new MachinesStateStore(eventBus);

    envManager = new EnvironmentManager({ metadataStore, stateStore, eventBus });
    resManager = new ResourceManager({ metadataStore, stateStore, eventBus });
    opManager = new OperationManager({ eventBus });
    consoleManager = new ConsoleManager();
  });

  afterAll(async () => {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("1. EnvironmentManager ensures Default environment on initialization", async () => {
    const defaultEnv = await envManager.ensureDefaultEnvironment("user", 1000);
    expect(defaultEnv.name).toBe("Default");
    expect(defaultEnv.isDefault).toBe(true);

    // Re-running returns the existing Default env without duplicating
    const again = await envManager.ensureDefaultEnvironment("user", 1000);
    expect(again.id).toBe(defaultEnv.id);
  });

  test("2. EnvironmentManager guards Default environment against deletion", async () => {
    const defaultEnv = await envManager.ensureDefaultEnvironment("user", 1000);
    expect(async () => {
      await envManager.deleteEnvironment(defaultEnv.id, "user", 1000);
    }).toThrow("Cannot delete the Default environment");
  });

  test("3. EnvironmentManager planDelete computes impact assessment", async () => {
    const custom = await envManager.createEnvironment({ name: "Demo Env" }, "user", 1000);
    const plan = await envManager.planDeleteEnvironment(custom.id, "user", 1000);
    expect(plan.environmentId).toBe(custom.id);
    expect(plan.workloadsCount).toBe(0);
    expect(plan.componentsCount).toBe(0);
  });

  test("4. ResourceManager protects external resources from automatic deletion", async () => {
    const extRes = await resManager.createResource({
      environmentId: crypto.randomUUID(),
      name: "host-gpu",
      type: "gpu",
      ownership: "external"
    }, "user", 1000);

    const deleted = await resManager.deleteResource(extRes.id, "user", 1000);
    expect(deleted).toBe(false); // Refused deletion
  });

  test("5. OperationManager creates, updates progress, and cancels operations", () => {
    const { id, signal } = opManager.createOperation("test.op", "Long Running Task");
    expect(signal.aborted).toBe(false);

    opManager.updateProgress(id, 50, "Halfway done");
    const mid = opManager.getOperation(id);
    expect(mid.progress).toBe(50);
    expect(mid.message).toBe("Halfway done");

    const cancelled = opManager.cancelOperation(id);
    expect(cancelled).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(opManager.getOperation(id).status).toBe("cancelled");
  });

  test("6. ComponentSourceResolver correctly resolves presets for Ubuntu, Arch, Fedora, AppMageOS", () => {
    const catalog = ComponentSourceResolver.getCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(4);

    const appmage = ComponentSourceResolver.resolve("appmageos", "virtual-machine");
    expect(appmage.runtimeType).toBe("incus-vm");
    expect(appmage.hardware.gpu.type).toBe("virgl");

    const ubuntuCont = ComponentSourceResolver.resolve("ubuntu", "system-container");
    expect(ubuntuCont.runtimeType).toBe("incus-container");

    const archVm = ComponentSourceResolver.resolve("archlinux", "virtual-machine");
    expect(archVm.runtimeType).toBe("incus-vm");
  });

  test("7. A WebRTC console signals over the account's own socket and names no address", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-console-"));
    const manager = new ConsoleManager({ bridgeDir: dir });
    const asked = [];
    const bridge = http.createServer((req, res) => { asked.push(req.url); res.end(JSON.stringify(req.url === "/offer" ? { sdp: "answer" } : { status: "ok" })); });
    await new Promise((resolve) => bridge.listen(manager.bridgeSocket("test-vm"), resolve));
    try {
      const session = await manager.requestConsoleSession("test-vm");
      expect(session.sessionId).toContain("test-vm");
      expect(JSON.stringify(session)).not.toContain("http");
      expect(await manager.handleOffer("offer")).toBe("answer");
      expect(asked).toEqual(["/health", "/offer"]);
      expect(() => manager.bridgeSocket("../other")).toThrow();
      await manager.closeConsoleSession(session.sessionId);
      expect(await manager.handleOffer("offer")).toBe(null);
    } finally { bridge.close(); await rm(dir, { recursive: true, force: true }); }
  });
});
