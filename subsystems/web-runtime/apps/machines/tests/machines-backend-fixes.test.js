import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";

import MachinesService from "../src/server/services/MachinesService.js";
import MachinesConsoleRpc from "../src/server/rpc/MachinesConsoleRpc.js";
import { IncusProvider, parseIncusRemotes, parseIncusRemoteCsv } from "@appmage/app-sdk/compute";
import { spiceSocketFor, ConsoleManager } from "../src/server/services/machines/managers/ConsoleManager.js";
import net from "node:net";
import { mkdir, writeFile, symlink, readdir } from "node:fs/promises";
import zlib from "node:zlib";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { EnvironmentManager } from "../src/server/services/machines/managers/EnvironmentManager.js";
import { WorkloadManager } from "../src/server/services/machines/managers/WorkloadManager.js";
import { ComponentManager } from "../src/server/services/machines/managers/ComponentManager.js";
import { ResourceManager } from "../src/server/services/machines/managers/ResourceManager.js";
import { BlueprintManager } from "../src/server/services/machines/managers/BlueprintManager.js";
import { ImageManager } from "../src/server/services/machines/managers/ImageManager.js";
import { OperationManager } from "../src/server/services/machines/managers/OperationManager.js";
import { ComponentSchema, parseSizeString } from "../src/server/services/machines/types/MachinesTypes.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const UID = 1000;

/** Real managers over a real temp metadata store; only the engine providers are scripted. */
function build() {
  const baseDir = path.join(os.tmpdir(), `machines-fix-${crypto.randomUUID()}`);
  const metadataStore = new MachinesMetadataStore({ baseDir, processUid: UID });
  const eventBus = new MachinesEventBus();
  const stateStore = new MachinesStateStore(eventBus);
  const calls = [];
  const instances = new Map();
  const failures = { getInstance: null, deleteInstance: null, list: null, updateConfig: null };
  const provider = {
    getInstance: async name => {
      calls.push(["getInstance", name]);
      if (failures.getInstance) throw failures.getInstance;
      if (!instances.has(name)) throw Object.assign(new Error("not found"), { statusCode: 404 });
      return { name };
    },
    createInstance: async spec => { calls.push(["createInstance", spec]); instances.set(spec.name, spec); return spec; },
    deleteInstance: async name => { calls.push(["deleteInstance", name]); if (failures.deleteInstance) throw failures.deleteInstance; instances.delete(name); return true; },
    startInstance: async () => true,
    stopInstance: async () => true,
    listInstancesStrict: async () => { if (failures.list) throw failures.list; return [...instances.keys()].map(name => ({ name, status: "Running" })); },
    listInstances: async () => [],
    isDaemonRunning: async () => true,
    updateInstanceConfig: async () => { if (failures.updateConfig) throw failures.updateConfig; return {}; },
    updateInstanceResources: async () => true
  };
  const environmentManager = new EnvironmentManager({ metadataStore, stateStore, eventBus });
  const resourceManager = new ResourceManager({ metadataStore, stateStore, eventBus });
  const componentManager = new ComponentManager({ availability: NO_ENGINE, metadataStore, stateStore, eventBus, incusProvider: provider, podmanProvider: provider });
  const workloadManager = new WorkloadManager({ metadataStore, stateStore, eventBus, componentManager });
  const blueprintManager = new BlueprintManager({ metadataStore, workloadManager, componentManager, resourceManager, eventBus });
  return { baseDir, metadataStore, eventBus, stateStore, provider, calls, instances, failures, environmentManager, resourceManager, componentManager, workloadManager, blueprintManager };
}

async function seed(ctx, { ephemeral = false, runtimeType = "podman-container" } = {}) {
  const env = await ctx.environmentManager.createEnvironment({ name: "Lab" }, "user", UID);
  const wl = await ctx.workloadManager.createWorkload({ environmentId: env.id, name: "stack" }, "user", UID);
  const comp = await ctx.componentManager.createComponent({
    environmentId: env.id, workloadId: wl.id, name: "web", runtimeType, source: { type: "oci", reference: "alpine" }, ephemeral
  }, "user", UID);
  return { env, wl, comp };
}

describe("Machines backend fixes", () => {
  let ctx;
  beforeEach(() => { ctx = build(); });
  afterEach(async () => { await rm(ctx.baseDir, { recursive: true, force: true }).catch(() => {}); });

  // ---- M-101 / M-109 ------------------------------------------------------------------------------------------------------------

  test("M-101: a non-empty environment is refused, not orphaned; an empty one is deleted", async () => {
    const { env, wl } = await seed(ctx);
    let error;
    try { await ctx.environmentManager.deleteEnvironment(env.id, "user", UID); } catch (caught) { error = caught; }
    expect(error?.code).toBe("ENVIRONMENT_NOT_EMPTY");
    expect(error.counts).toEqual({ workloads: 1, components: 1, resources: 0 });
    expect(await ctx.metadataStore.getEnvironment(env.id, "user", UID)).not.toBeNull();
    expect(await ctx.metadataStore.getWorkload(wl.id, "user", UID)).not.toBeNull();

    const empty = await ctx.environmentManager.createEnvironment({ name: "Empty" }, "user", UID);
    expect(await ctx.environmentManager.deleteEnvironment(empty.id, "user", UID)).toBe(true);
    expect(await ctx.metadataStore.getEnvironment(empty.id, "user", UID)).toBeNull();
  });

  test("M-109: the default environment is system-owned: callers cannot claim it and a user env named Default is not it", async () => {
    const claimed = await ctx.environmentManager.createEnvironment({ name: "Mine", isDefault: true }, "user", UID);
    expect(claimed.isDefault).toBe(false);
    const named = await ctx.environmentManager.createEnvironment({ name: "Default" }, "user", UID);
    expect(named.isDefault).toBe(false);
    const system = await ctx.environmentManager.ensureDefaultEnvironment("user", UID);
    expect(system.isDefault).toBe(true);
    expect(system.id).not.toBe(named.id);
    await expect(ctx.environmentManager.deleteEnvironment(system.id, "user", UID)).rejects.toThrow("Cannot delete the Default environment");
  });

  // ---- M-102 --------------------------------------------------------------------------------------------------------------------

  test("M-102: an ambiguous provider lookup keeps the record and the instance", async () => {
    const { comp } = await seed(ctx);
    ctx.failures.getInstance = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    await expect(ctx.componentManager.deleteComponent(comp.id, "user", UID)).rejects.toThrow("was kept");
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).not.toBeNull();
    expect(ctx.calls.some(([name]) => name === "deleteInstance")).toBe(false);
    expect(ctx.stateStore.getComponent(comp.id).live.health).not.toBe("deleting");
  });

  test("M-102: a failed engine deletion keeps the record and reports the error", async () => {
    const { comp } = await seed(ctx);
    ctx.failures.deleteInstance = new Error("device busy");
    await expect(ctx.componentManager.deleteComponent(comp.id, "user", UID)).rejects.toThrow("device busy");
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).not.toBeNull();
    expect(ctx.instances.size).toBe(1);
  });

  test("M-102: only an authoritative not-found skips engine deletion, and a healthy delete removes both", async () => {
    const gone = await seed(ctx);
    ctx.instances.clear();
    expect(await ctx.componentManager.deleteComponent(gone.comp.id, "user", UID)).toBe(true);
    expect(ctx.calls.some(([name]) => name === "deleteInstance")).toBe(false);
    expect(await ctx.metadataStore.getComponent(gone.comp.id, "user", UID)).toBeNull();

    const live = await seed(ctx);
    expect(ctx.instances.size).toBe(1);
    expect(await ctx.componentManager.deleteComponent(live.comp.id, "user", UID)).toBe(true);
    expect(ctx.instances.size).toBe(0);
    expect(await ctx.metadataStore.getComponent(live.comp.id, "user", UID)).toBeNull();
  });

  test("M-102: a failed engine listing is unknown, never absence: old ephemeral components are not reaped", async () => {
    const { comp } = await seed(ctx, { ephemeral: true, runtimeType: "incus-vm" });
    const record = await ctx.metadataStore.getComponent(comp.id, "user", UID);
    await ctx.metadataStore.saveComponent({ ...record, createdAt: new Date(Date.now() - 3_600_000).toISOString() }, "user", UID);
    ctx.stateStore.updateComponentLive(comp.id, { health: "stopped" });
    ctx.failures.list = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
    const listed = await ctx.componentManager.listComponents(undefined, "user", UID);
    expect(listed.some(item => item.id === comp.id)).toBe(true);
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).not.toBeNull();
    expect(listed.find(item => item.id === comp.id).live.health).toBe("unknown");

    // ...but once the engine answers and the instance is truly absent, the old ephemeral record is reaped.
    ctx.failures.list = null;
    ctx.instances.clear();
    ctx.stateStore.updateComponentLive(comp.id, { health: "stopped" });
    await ctx.componentManager.listComponents(undefined, "user", UID);
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).toBeNull();
  });

  // ---- M-103 --------------------------------------------------------------------------------------------------------------------

  test("M-103: ids, entity types, scope and uid are validated at every storage boundary", async () => {
    const store = ctx.metadataStore;
    for (const id of ["../../etc/passwd", "a/b", "..", ".hidden", "x..y", "", "a".repeat(200)]) {
      await expect(store.getComponent(id, "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_ID" });
      await expect(store.deleteComponent(id, "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_ID" });
    }
    await expect(store.getEntity("../x", "abc", "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_TYPE" });
    await expect(store.listEntities("secrets", "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_TYPE" });
    await expect(store.getComponent("abc", "root", UID)).rejects.toMatchObject({ code: "INVALID_SCOPE" });
    await expect(store.getComponent("abc", "user", "../0")).rejects.toThrow();
    const now = new Date().toISOString();
    await expect(store.saveBlueprint({ id: "../escape", metadata: { name: "x" }, components: [] }, "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_ID" });
    await expect(store.saveEnvironment({ id: crypto.randomUUID(), name: "d", createdAt: now, updatedAt: now }, "device", UID)).rejects.toMatchObject({ code: "DEVICE_SCOPE_FORBIDDEN" });
    await expect(store.deleteEnvironment(crypto.randomUUID(), "device", UID)).rejects.toMatchObject({ code: "DEVICE_SCOPE_FORBIDDEN" });
  });

  test("M-103: no file outside the store is read or removed through a hostile id", async () => {
    const outside = path.join(ctx.baseDir, "..", `outside-${crypto.randomUUID()}.json`);
    await Bun.write(outside, JSON.stringify({ id: "x", secret: true }));
    const relative = path.relative(path.join(ctx.baseDir, "users", String(UID), "components"), outside.replace(/\.json$/u, ""));
    await expect(ctx.metadataStore.getComponent(relative, "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_ID" });
    await expect(ctx.metadataStore.deleteComponent(relative, "user", UID)).rejects.toMatchObject({ code: "INVALID_ENTITY_ID" });
    expect(await Bun.file(outside).exists()).toBe(true);
    await rm(outside, { force: true });
  });

  test("M-103: device scope is refused at the manager entry, before any provider effect, for every engine operation", async () => {
    const { comp, wl } = await seed(ctx);
    const effects = ["getInstance", "createInstance", "deleteInstance", "startInstance", "stopInstance", "restartInstance", "pauseInstance", "unpauseInstance", "resetInstance", "execInstance", "getLogs", "updateInstanceConfig", "updateInstanceResources", "listInstancesStrict", "listInstances"];
    const spies = {};
    for (const name of effects) {
      const original = ctx.provider[name];
      spies[name] = 0;
      ctx.provider[name] = async (...args) => { spies[name] += 1; return original ? original(...args) : true; };
    }
    const cm = ctx.componentManager;
    const operations = {
      start: () => cm.startComponent(comp.id, "device", UID),
      stop: () => cm.stopComponent(comp.id, false, "device", UID),
      restart: () => cm.restartComponent(comp.id, "device", UID),
      pause: () => cm.pauseComponent(comp.id, "device", UID),
      unpause: () => cm.unpauseComponent(comp.id, "device", UID),
      reset: () => cm.resetComponent(comp.id, "device", UID),
      exec: () => cm.execComponent(comp.id, "id", "device", UID),
      logs: () => cm.getComponentLogs(comp.id, 10, "device", UID),
      delete: () => cm.deleteComponent(comp.id, "device", UID),
      lifecycle: () => cm.updateComponentLifecycle(comp.id, { autoStart: true }, "device", UID),
      hardware: () => cm.updateComponentHardware(comp.id, { cpu: { cores: 2 } }, "device", UID),
      create: () => cm.createComponent({ environmentId: comp.environmentId, workloadId: wl.id, name: "x", runtimeType: "podman-container", source: { type: "oci", reference: "a" } }, "device", UID),
      workloadStart: () => ctx.workloadManager.startWorkload(wl.id, "device", UID),
      workloadStop: () => ctx.workloadManager.stopWorkload(wl.id, false, "device", UID),
      workloadDelete: () => ctx.workloadManager.deleteWorkload(wl.id, "device", UID),
      invalidScope: () => cm.startComponent(comp.id, "elsewhere", UID)
    };
    for (const [label, run] of Object.entries(operations)) {
      let error;
      try { await run(); } catch (caught) { error = caught; }
      expect(error?.code, label).toBe(label === "invalidScope" ? "INVALID_SCOPE" : "DEVICE_SCOPE_FORBIDDEN");
    }
    expect(spies).toEqual(Object.fromEntries(effects.map(name => [name, 0])));
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).not.toBeNull();
  });

  test("M-102: an ambiguous existence answer (error envelope, empty answer) keeps the record; start never re-provisions on a guess", async () => {
    const { comp } = await seed(ctx);
    const ask = answer => { ctx.provider.getInstance = async () => answer; };
    ask({ error: "internal error" });
    await expect(ctx.componentManager.deleteComponent(comp.id, "user", UID)).rejects.toThrow("was kept");
    ask(null);
    await expect(ctx.componentManager.deleteComponent(comp.id, "user", UID)).rejects.toThrow("was kept");
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).not.toBeNull();
    expect(ctx.calls.some(([name]) => name === "deleteInstance")).toBe(false);

    ask({ error: "Instance not found", error_code: 404 });
    expect(await ctx.componentManager.deleteComponent(comp.id, "user", UID)).toBe(true);
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).toBeNull();

    const vm = await seed(ctx, { runtimeType: "incus-vm" });
    const before = ctx.calls.filter(([name]) => name === "createInstance").length;
    ctx.provider.getInstance = async () => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };
    await expect(ctx.componentManager.startComponent(vm.comp.id, "user", UID)).rejects.toThrow("socket hang up");
    await expect(ctx.componentManager.restartComponent(vm.comp.id, "user", UID)).rejects.toThrow("socket hang up");
    expect(ctx.calls.filter(([name]) => name === "createInstance").length).toBe(before);
  });

  test("Only ENOENT is absence: empty, null, array, scalar, id-less and misidentified records are storage failures", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dir = path.join(ctx.baseDir, "users", String(UID), "components");
    await ctx.metadataStore.initStore("user", UID);
    const bad = {
      empty: "",
      whitespace: "  \n",
      jsonNull: "null",
      array: "[]",
      scalar: "\"text\"",
      noId: "{}",
      numericId: "{\"id\": 5}",
      mismatch: JSON.stringify({ id: "someone-else" })
    };
    for (const [label, body] of Object.entries(bad)) {
      const id = `rec-${label}`;
      await writeFile(path.join(dir, `${id}.json`), body);
      await expect(ctx.metadataStore.getComponent(id, "user", UID), label).rejects.toMatchObject({ code: "STORAGE_READ_FAILED" });
      await expect(ctx.metadataStore.listComponents("user", UID), `${label} in listing`).rejects.toMatchObject({ code: "STORAGE_READ_FAILED" });
      await rm(path.join(dir, `${id}.json`));
    }
    await writeFile(path.join(dir, "rec-ok.json"), JSON.stringify({ id: "rec-ok", name: "fine" }));
    expect((await ctx.metadataStore.listComponents("user", UID)).map(item => item.id)).toEqual(["rec-ok"]);
    expect(await ctx.metadataStore.getComponent("rec-missing", "user", UID)).toBeNull();
  });

  test("A device-scope read never lets the same id be mutated through the user's state or engine", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const deviceRecord = { id, environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "device-vm", runtimeType: "podman-container", runtimeName: "am-device", source: { type: "oci", reference: "alpine" }, createdAt: now, updatedAt: now };
    const dir = path.join(ctx.baseDir, "device", "components");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${id}.json`), JSON.stringify(deviceRecord));

    const seen = await ctx.componentManager.getComponent(id, "device", UID);
    expect(seen.name).toBe("device-vm");
    expect(ctx.stateStore.getComponent(id)).toBeFalsy();                       // nothing cached under the shared id
    const listed = await ctx.componentManager.listComponents(undefined, "device", UID);
    expect(listed.map(item => item.id)).toContain(id);
    expect(ctx.stateStore.getComponent(id)).toBeFalsy();

    await expect(ctx.componentManager.startComponent(id, "user", UID)).rejects.toThrow("not found");
    await expect(ctx.componentManager.deleteComponent(id, "user", UID)).resolves.toBe(false);
    expect(ctx.calls.filter(([name]) => ["getInstance", "deleteInstance", "startInstance"].includes(name))).toEqual([]);
    expect(await Bun.file(path.join(dir, `${id}.json`)).exists()).toBe(true);
  });

  test("storage failures propagate: a corrupt or unreadable record is never reported as absent, and a failed delete announces nothing", async () => {
    const { writeFile, mkdir, chmod } = await import("node:fs/promises");
    const { comp } = await seed(ctx);
    const events = [];
    ctx.eventBus.subscribe(event => events.push(event.type));
    const file = path.join(ctx.baseDir, "users", String(UID), "components", `${comp.id}.json`);
    await writeFile(file, "{ not json");
    await expect(ctx.metadataStore.getComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "STORAGE_READ_FAILED" });
    await expect(ctx.metadataStore.listComponents("user", UID)).rejects.toMatchObject({ code: "STORAGE_READ_FAILED" });
    ctx.stateStore.removeComponentIntent(comp.id);
    await expect(ctx.componentManager.getComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "STORAGE_READ_FAILED" });
    await expect(ctx.environmentManager.ensureDefaultEnvironment("user", UID)).resolves.toBeTruthy();   // other collections are unaffected
    // a genuinely missing record is still a clean null
    expect(await ctx.metadataStore.getComponent(crypto.randomUUID(), "user", UID)).toBeNull();

    if (process.getuid?.() !== 0) {
      const second = await seed(ctx);
      const dir = path.join(ctx.baseDir, "users", String(UID), "components");
      await chmod(dir, 0o555);
      try {
        events.length = 0;
        await expect(ctx.componentManager.deleteComponent(second.comp.id, "user", UID)).rejects.toThrow();
        expect(events).not.toContain("component.deleted");
        expect(ctx.stateStore.getComponent(second.comp.id)).toBeTruthy();   // the in-memory record was not dropped
      } finally {
        await chmod(dir, 0o755);
      }
      expect(await ctx.metadataStore.getComponent(second.comp.id, "user", UID)).not.toBeNull();
    }
  });

  // ---- M-011 / M-012 / M-013 ----------------------------------------------------------------------------------------------------

  const intent = overrides => {
    const now = new Date().toISOString();
    return { id: crypto.randomUUID(), environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "p", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "u" }, createdAt: now, updatedAt: now, ...overrides };
  };

  test("M-011/M-012: requested sizes are preserved and agree between text and bytes; unsupported sizes are rejected", () => {
    const vm = ComponentSchema.parse(intent({ hardware: { memory: { sizeString: "8GiB" }, disk: { sizeString: "50GiB" } } }));
    expect(vm.hardware.disk.sizeString).toBe("50GiB");
    expect(vm.hardware.disk.sizeBytes).toBe(50 * 1024 ** 3);
    expect(vm.hardware.memory.sizeBytes).toBe(8 * 1024 ** 3);

    const container = ComponentSchema.parse(intent({ runtimeType: "podman-container", hardware: { memory: { sizeString: "512MiB" } } }));
    expect(container.hardware.memory.sizeBytes).toBe(512 * 1024 ** 2);

    const fromBytes = ComponentSchema.parse(intent({ hardware: { memory: { sizeBytes: 4 * 1024 ** 3 } } }));
    expect(fromBytes.hardware.memory.sizeString).toBe("4GiB");

    const legacy = ComponentSchema.parse(intent({ hardware: { memory: { sizeString: "512MiB", sizeBytes: 2147483648 } } }));
    expect(legacy.hardware.memory.sizeBytes).toBe(512 * 1024 ** 2);

    const untouched = ComponentSchema.parse(intent({}));
    expect(untouched.hardware.disk.sizeString).toBeUndefined();
    expect(untouched.hardware.memory.sizeString).toBe("2GiB");

    expect(() => ComponentSchema.parse(intent({ hardware: { memory: { sizeString: "lots" } } }))).toThrow("Unsupported memory size");
    expect(parseSizeString("1.5GiB")).toBe(1.5 * 1024 ** 3);
    expect(parseSizeString("-1")).toBeNull();
  });

  test("M-012: the engine receives the requested memory bytes and disk size (not the defaults)", async () => {
    const env = await ctx.environmentManager.createEnvironment({ name: "L" }, "user", UID);
    const wl = await ctx.workloadManager.createWorkload({ environmentId: env.id, name: "s" }, "user", UID);
    await ctx.componentManager.createComponent({
      environmentId: env.id, workloadId: wl.id, name: "db", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "u" },
      hardware: { memory: { sizeString: "6GiB" }, disk: { sizeString: "40GiB" } }
    }, "user", UID);
    const spec = ctx.calls.find(([name]) => name === "createInstance")[1];
    expect(spec.hardware.memory.sizeBytes).toBe(6 * 1024 ** 3);
    expect(spec.hardware.disk.sizeString).toBe("40GiB");
  });

  test("M-013: the requested network mode reaches the engine; unsupported modes are rejected", async () => {
    const env = await ctx.environmentManager.createEnvironment({ name: "L" }, "user", UID);
    const wl = await ctx.workloadManager.createWorkload({ environmentId: env.id, name: "s" }, "user", UID);
    await ctx.componentManager.createComponent({
      environmentId: env.id, workloadId: wl.id, name: "net", runtimeType: "podman-container", source: { type: "oci", reference: "a" }, networkMode: "host"
    }, "user", UID);
    expect(ctx.calls.find(([name]) => name === "createInstance")[1].networkMode).toBe("host");
    await expect(ctx.componentManager.createComponent({
      environmentId: env.id, workloadId: wl.id, name: "bad", runtimeType: "podman-container", source: { type: "oci", reference: "a" }, networkMode: "none"
    }, "user", UID)).rejects.toThrow();
  });

  // ---- M-016 / M-017 ------------------------------------------------------------------------------------------------------------

  test("M-016: environment lifecycle defaults and quotas are persisted and survive a reload", async () => {
    const env = await ctx.environmentManager.createEnvironment({ name: "Policies" }, "user", UID);
    const policies = {
      lifecycle: { autoStart: true, bootPriority: 3, bootDelaySeconds: 5, restartPolicy: "always", maxRestartsOnCrash: 2, shutdownTimeoutSeconds: 45 },
      quotas: { maxCpuCores: 4, maxMemoryBytes: 8 * 1024 ** 3, maxDiskBytes: 100 * 1024 ** 3, allowOvercommit: false, allowGpuPassthrough: false }
    };
    await ctx.environmentManager.updateEnvironmentPolicies(env.id, policies, "user", UID);
    const fresh = await ctx.metadataStore.getEnvironment(env.id, "user", UID);   // re-read from disk, not the in-memory copy
    expect(fresh.policies.lifecycle).toMatchObject(policies.lifecycle);
    expect(fresh.policies.quotas).toEqual(policies.quotas);
    // a partial update keeps what was not mentioned
    await ctx.environmentManager.updateEnvironmentPolicies(env.id, { lifecycle: { autoStart: false } }, "user", UID);
    const again = await ctx.metadataStore.getEnvironment(env.id, "user", UID);
    expect(again.policies.lifecycle.autoStart).toBe(false);
    expect(again.policies.lifecycle.bootPriority).toBe(3);
    expect(again.policies.quotas.maxCpuCores).toBe(4);
  });

  test("M-017: a privileged request is rejected, not silently downgraded", () => {
    expect(() => ComponentSchema.parse(intent({ runtimeType: "incus-container", security: { privileged: true, nesting: true } }))).toThrow();
    const ok = ComponentSchema.parse(intent({ runtimeType: "incus-container", security: { nesting: false } }));
    expect(ok.security).toEqual({ secureboot: false, tpm: false, nesting: false });
  });

  // ---- M-108 --------------------------------------------------------------------------------------------------------------------

  test("M-108: a failed provider update is reported as not applied; a bytes-only patch is not undone by the old text", async () => {
    const { comp } = await seed(ctx);
    const ok = await ctx.componentManager.updateComponentHardware(comp.id, { memory: { sizeBytes: 1024 ** 3 } }, "user", UID);
    expect(ok.providerApplied).toBe(true);
    expect(ok.hardware.memory.sizeBytes).toBe(1024 ** 3);
    expect(ok.hardware.memory.sizeString).toBe("1GiB");

    ctx.failures.updateConfig = new Error("daemon unreachable");
    const lifecycle = await ctx.componentManager.updateComponentLifecycle(comp.id, { autoStart: true }, "user", UID);
    expect(lifecycle.providerApplied).toBe(true);   // podman components apply restartPolicy only
    const incus = await seed(ctx, { runtimeType: "incus-vm" });
    const failed = await ctx.componentManager.updateComponentHardware(incus.comp.id, { cpu: { cores: 3 } }, "user", UID);
    expect(failed.providerApplied).toBe(false);
    expect(failed.providerError).toContain("daemon unreachable");
    expect(failed.hardware.cpu.cores).toBe(3);
  });

  // ---- M-105 --------------------------------------------------------------------------------------------------------------------

  describe("image pull operations", () => {
    function pullFixture() {
      const eventBus = new MachinesEventBus();
      const operationManager = new OperationManager({ eventBus });
      const podman = { gate: null, signal: null, pullImage: async (_reference, { signal } = {}) => { podman.signal = signal; await new Promise((resolve, reject) => { podman.gate = resolve; signal?.addEventListener("abort", () => reject(new Error("aborted"))); }); } };
      const manager = new ImageManager({ incusProvider: {}, podmanProvider: podman, operationManager, eventBus });
      return { manager, podman, operationManager, eventBus };
    }

    test("M-105: pull returns the running operation immediately and completes it when the engine finishes", async () => {
      const { manager, podman, operationManager, eventBus } = pullFixture();
      const published = [];
      eventBus.subscribe(event => published.push(event.type));
      const started = await manager.pullImage("oci", "alpine:3");
      expect(started.status).toBe("running");
      expect(started.id).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 5));
      podman.gate();
      await manager.whenIdle();
      expect(operationManager.getOperation(started.id).status).toBe("completed");
      expect(published).toContain("image.pulled");
    });

    test("M-105: cancel aborts the engine request and the operation is never relabelled completed or failed", async () => {
      const { manager, podman, operationManager } = pullFixture();
      const started = await manager.pullImage("oci", "alpine:3");
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(operationManager.cancelOperation(started.id)).toBe(true);
      expect(podman.signal.aborted).toBe(true);
      await manager.whenIdle();
      expect(operationManager.getOperation(started.id).status).toBe("cancelled");
      podman.gate?.();
      operationManager.completeOperation(started.id);
      operationManager.failOperation(started.id, new Error("late"));
      expect(operationManager.getOperation(started.id).status).toBe("cancelled");
    });

    test("M-105: an engine failure fails the operation with the reason", async () => {
      const { manager, operationManager } = pullFixture();
      const started = await manager.pullImage("incus-vm", "alpine/3.20");   // incus provider stub has no _request
      await manager.whenIdle();
      expect(operationManager.getOperation(started.id).status).toBe("failed");
    });
  });

  // ---- M-106 / M-107 ------------------------------------------------------------------------------------------------------------

  test("M-106: exporting then applying a workload reproduces dependencies by name and ports, in any order", async () => {
    const env = await ctx.environmentManager.createEnvironment({ name: "Src" }, "user", UID);
    const wl = await ctx.workloadManager.createWorkload({ environmentId: env.id, name: "app" }, "user", UID);
    const db = await ctx.componentManager.createComponent({ environmentId: env.id, workloadId: wl.id, name: "db", runtimeType: "podman-container", source: { type: "oci", reference: "postgres" } }, "user", UID);
    await ctx.componentManager.createComponent({
      environmentId: env.id, workloadId: wl.id, name: "web", runtimeType: "podman-container", source: { type: "oci", reference: "nginx" },
      ports: [{ host: 8080, container: 80, protocol: "tcp" }], dependencies: [{ componentId: db.id, type: "after", readinessCondition: "started" }]
    }, "user", UID);

    const blueprint = await ctx.workloadManager.saveAsBlueprint(wl.id, { name: "app-bp" }, "user", UID);
    const web = blueprint.components.find(item => item.name === "web");
    expect(web.dependsOn).toEqual(["db"]);
    expect(web.ports).toEqual([{ hostPort: 8080, guestPort: 80, protocol: "tcp" }]);

    // dependants listed before their dependency must still resolve
    blueprint.components.reverse();
    await ctx.metadataStore.saveBlueprint(blueprint, "user", UID);
    const target = await ctx.environmentManager.createEnvironment({ name: "Dst" }, "user", UID);
    const applied = await ctx.blueprintManager.applyBlueprint(blueprint.id, target.id, {}, "user", UID);
    const created = (await ctx.metadataStore.listComponents("user", UID)).filter(item => item.workloadId === applied.id);
    const newDb = created.find(item => item.name === "db");
    const newWeb = created.find(item => item.name === "web");
    expect(newWeb.dependencies[0].componentId).toBe(newDb.id);
    expect(newDb.id).not.toBe(db.id);
    expect(newWeb.ports[0]).toMatchObject({ host: 8080, container: 80 });
  });

  test("M-106/M-107: a dangling dependency, unknown environment or undeclared parameter is rejected before anything is created", async () => {
    const target = await ctx.environmentManager.createEnvironment({ name: "Dst" }, "user", UID);
    const base = { id: "bp-x", metadata: { name: "x" }, components: [{ name: "a", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" }, dependsOn: ["ghost"] }] };
    await ctx.metadataStore.saveBlueprint(base, "user", UID);
    await expect(ctx.blueprintManager.applyBlueprint("bp-x", target.id, {}, "user", UID)).rejects.toThrow("does not name a component");
    await expect(ctx.blueprintManager.applyBlueprint("bp-x", crypto.randomUUID(), {}, "user", UID)).rejects.toThrow("Environment");
    await ctx.metadataStore.saveBlueprint({ ...base, components: [{ ...base.components[0], dependsOn: [] }] }, "user", UID);
    await expect(ctx.blueprintManager.applyBlueprint("bp-x", target.id, { nope: 1 }, "user", UID)).rejects.toThrow("does not declare parameter");
    expect((await ctx.metadataStore.listWorkloads("user", UID)).length).toBe(0);
    expect(ctx.calls.some(([name]) => name === "createInstance")).toBe(false);
  });

  test("what a blueprint is judged by is what applying it asks the engine side for", async () => {
    const { wl } = await seed(ctx);
    const saved = await ctx.workloadManager.saveAsBlueprint(wl.id, { name: "bp" }, "user", UID);
    await ctx.metadataStore.saveBlueprint({ ...saved, parameters: { iso: { defaultValue: "/home/u/a.iso" } },
      components: [{ name: "vm", runtimeType: "incus-vm", source: { type: "iso", isoPath: "{{iso}}" } }] }, "user", UID);
    const asked = [], real = ctx.componentManager.createComponent.bind(ctx.componentManager);
    ctx.componentManager.createComponent = (data, ...rest) => { asked.push(data); return real(data, ...rest); };
    const target = await ctx.environmentManager.createEnvironment({ name: "Dst" }, "user", UID);
    for (const params of [{}, { iso: "/home/u/b.iso" }]) {
      const judged = await ctx.blueprintManager.machinesOf(saved.id, params, "user", UID);
      expect(judged[0].source.isoPath).toBe(params.iso || "/home/u/a.iso");
      await ctx.blueprintManager.applyBlueprint(saved.id, target.id, params, "user", UID);
      const { id, environmentId, workloadId, dependencies, ...given } = asked.pop();   // where it is put, not what it may use
      expect(given).toEqual(judged[0]);
    }
    await expect(ctx.blueprintManager.machinesOf("gone", {}, "user", UID)).rejects.toThrow("not found");
  });

  test("M-107: declared parameters are validated and substituted into component fields", async () => {
    const target = await ctx.environmentManager.createEnvironment({ name: "Dst" }, "user", UID);
    await ctx.metadataStore.saveBlueprint({
      id: "bp-param", metadata: { name: "param" },
      parameters: { image: { type: "string", required: true }, replicas: { type: "number", defaultValue: 1 } },
      components: [{ name: "svc-{{replicas}}", runtimeType: "podman-container", source: { type: "oci", reference: "{{image}}" } }]
    }, "user", UID);
    await expect(ctx.blueprintManager.applyBlueprint("bp-param", target.id, {}, "user", UID)).rejects.toThrow("'image' is required");
    await expect(ctx.blueprintManager.applyBlueprint("bp-param", target.id, { image: 5 }, "user", UID)).rejects.toThrow("must be a string");
    const applied = await ctx.blueprintManager.applyBlueprint("bp-param", target.id, { image: "redis:7", replicas: 2 }, "user", UID);
    const [component] = (await ctx.metadataStore.listComponents("user", UID)).filter(item => item.workloadId === applied.id);
    expect(component.name).toBe("svc-2");
    expect(component.source.reference).toBe("redis:7");
  });
});

describe("M-019: console sessions derive the VM from an owned component only", () => {
  test("forged names and socket paths never reach a session; foreign, missing and wrong-type components fail before any effect", async () => {
    const baseDir = path.join(os.tmpdir(), `machines-console-${crypto.randomUUID()}`);
    let service;
    const appServer = { getService: async name => (name === "MachinesService" ? service : null) };
    service = new MachinesService(appServer, { availability: NO_ENGINE, baseDir, processUid: UID });
    const effects = [];
    service.consoleManager.startNativeSession = async args => { effects.push(["native", args]); return { mode: "native", sessionId: "s" }; };
    service.consoleManager.requestConsoleSession = async (vm, socket) => { effects.push(["webrtc", vm, socket]); return { sessionId: "w" }; };
    const rpc = new MachinesConsoleRpc({ context: { uid: UID } }, appServer);
    try {
      await service.start();
      const env = await service.environmentManager.ensureDefaultEnvironment("user", UID);
      const wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "w" }, "user", UID);
      service.componentManager.createInstanceFor = undefined;
      const mk = async (name, runtimeType) => {
        const now = new Date().toISOString();
        const record = { id: crypto.randomUUID(), environmentId: env.id, workloadId: wl.id, name, runtimeType, runtimeName: `am-${name}`, source: { type: "oci", reference: "a" }, createdAt: now, updatedAt: now };
        await service.metadataStore.saveComponent(record, "user", UID);
        service.stateStore.setComponentIntent(record);
        return record;
      };
      const vm = await mk("vm", "incus-vm");
      const container = await mk("box", "podman-container");

      await rpc.startNativeSession({ componentId: vm.id, vmName: "someone-elses-vm", spiceSocket: "/tmp/evil.sock", slotId: "slot-1" });
      expect(effects[0][1]).toMatchObject({ componentId: vm.id, vmName: "am-vm", spiceSocket: null });
      await rpc.startSession({ componentId: vm.id, vmName: "someone-elses-vm", spiceSocket: "/tmp/evil.sock" });
      expect(effects[1].slice(1)).toEqual(["am-vm", null]);

      const before = effects.length;
      await expect(rpc.startNativeSession({ componentId: crypto.randomUUID() })).rejects.toMatchObject({ code: "COMPONENT_NOT_FOUND" });
      await expect(rpc.startNativeSession({ componentId: container.id })).rejects.toMatchObject({ code: "COMPONENT_NOT_VM" });
      await expect(rpc.startNativeSession({ componentId: "../../etc/passwd" })).rejects.toBeTruthy();
      await expect(rpc.requestSession({ componentId: container.id })).rejects.toMatchObject({ code: "COMPONENT_NOT_VM" });
      expect(effects.length).toBe(before);   // nothing was started for any refused request
    } finally {
      await service.stop();
      await rm(baseDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("the manager itself refuses invented VM names and any socket path other than the derived one", () => {
    expect(spiceSocketFor("am-1234-vm")).toBe("/run/incus/am-1234-vm/qemu.spice");
    expect(() => spiceSocketFor("../etc")).toThrow("Invalid virtual machine name");
    expect(() => spiceSocketFor("a/b")).toThrow();
    expect(() => spiceSocketFor("am-1234-vm", "/tmp/evil.sock")).toThrow("cannot be supplied");
    expect(spiceSocketFor("am-1234-vm", "/run/incus/am-1234-vm/qemu.spice")).toContain("am-1234-vm");
  });
});

/** A one-pixel-correct PNG (signature + IHDR + IDAT + IEND) of the given size, enough for header verification. */
function pngBytes(width, height) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(body) : 0); return Buffer.concat([len, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.alloc(3 * width * height + height))), chunk("IEND", Buffer.alloc(0))]);
}

describe("Console control verification against a scripted viewer", () => {
  let root;
  let server;
  let manager;
  let behave;
  const saved = process.env.XDG_RUNTIME_DIR;

  beforeEach(async () => {
    root = path.join(os.tmpdir(), `machines-viewer-${crypto.randomUUID()}`);
    await mkdir(path.join(root, "run", "appmage", "spice-shots"), { recursive: true, mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = path.join(root, "run");
    behave = { mode: "ok", status: { status: "ok", auto_scale: true, connected: true, display_active: true, fullscreen: false, fullscreen_confirmed: false, window_state_seen: true, grab_active: false, combos_queued: 0, last_combo: "" } };
    const sock = path.join(root, "control.sock");
    server = net.createServer(client => {
      client.on("data", async chunk => {
        const command = JSON.parse(chunk.toString().trim());
        const shots = path.join(root, "run", "appmage", "spice-shots");
        let reply;
        if (command.cmd === "status") reply = behave.status;
        else if (command.cmd === "screenshot") {
          const file = path.join(shots, command.path);
          if (behave.mode === "ok") { const bytes = pngBytes(8, 4); await writeFile(file, bytes); reply = { status: "ok", path: file, bytes: bytes.length, width: 8, height: 4 }; }
          else if (behave.mode === "elsewhere") reply = { status: "ok", path: "/tmp/evil.png", bytes: 1, width: 1, height: 1 };
          else if (behave.mode === "notpng") { await writeFile(file, Buffer.alloc(64, 1)); reply = { status: "ok", path: file, bytes: 64, width: 8, height: 4 }; }
          else if (behave.mode === "wrongsize") { const bytes = pngBytes(8, 4); await writeFile(file, bytes); reply = { status: "ok", path: file, bytes: bytes.length, width: 99, height: 4 }; }
          else if (behave.mode === "symlink") { await symlink("/etc/hostname", file); reply = { status: "ok", path: file, bytes: 9, width: 8, height: 4 }; }
          else reply = { status: "error", message: "SPICE display is not active" };
        } else reply = { status: "error", message: "Unknown command" };
        client.write(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise(resolve => server.listen(sock, resolve));
    manager = new ConsoleManager({});
    manager.nativeSessions.set("native-vm", { controlSocketPath: sock });
  });

  afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
    if (saved === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  test("status is read from the viewer and a malformed reply is an error, not a default", async () => {
    const status = await manager.viewerStatus("native-vm");
    expect(status).toMatchObject({ autoScale: true, fullscreenConfirmed: false, windowStateSeen: true, grabActive: false, combosQueued: 0 });
    // fields the viewer did not report stay unknown (null), they are never read as false
    behave.status = { status: "ok", auto_scale: true };
    const sparse = await manager.viewerStatus("native-vm");
    expect(sparse).toMatchObject({ autoScale: true, mouseGrabbed: null, keyboardGrabbed: null, grabActive: null, fullscreenConfirmed: null, windowStateSeen: null, connected: null, displayActive: null, combosQueued: null, lastCombo: null });
    behave.status = { status: "ok", auto_scale: true, mouse_grabbed: "yes", combos_queued: -1, last_combo: 7 };
    expect(await manager.viewerStatus("native-vm")).toMatchObject({ mouseGrabbed: null, combosQueued: null, lastCombo: null });
    behave.status = { status: "error", message: "boom" };
    await expect(manager.viewerStatus("native-vm")).rejects.toThrow("no status");
    await expect(manager.viewerStatus("native-forged")).rejects.toThrow("not active");
  });

  test("a screenshot is chosen by the server and verified on disk before it is reported", async () => {
    const shot = await manager.captureScreenshot("native-vm");
    expect(shot.name).toMatch(/^shot-[0-9a-f-]{36}\.png$/u);
    expect(shot.path.startsWith(path.join(root, "run", "appmage", "spice-shots"))).toBe(true);
    expect(shot).toMatchObject({ width: 8, height: 4, verified: true });
    expect((await readdir(path.join(root, "run", "appmage", "spice-shots"))).length).toBe(1);
  });

  test.each([["elsewhere", "somewhere unexpected"], ["notpng", "not a valid PNG"], ["wrongsize", "not a valid PNG"], ["symlink", "failed verification"], ["inactive", "refused the screenshot"]])("screenshot reply %s is rejected", async (mode, message) => {
    behave.mode = mode;
    await expect(manager.captureScreenshot("native-vm")).rejects.toThrow(message);
    // an unverified or unreported file is removed again; a pre-existing symlink target is untouched
    expect(await readdir(path.join(root, "run", "appmage", "spice-shots"))).toEqual([]);
  });

  test("a hostile viewer-side name never comes from the caller: the RPC schema has no path and the manager always generates it", async () => {
    const rpcSource = await Bun.file(new URL("../src/server/rpc/MachinesConsoleRpc.js", import.meta.url)).text();
    const block = rpcSource.slice(rpcSource.indexOf("async takeScreenshot"), rpcSource.indexOf("async getViewerStatus"));
    expect(block).not.toMatch(/params\.path/u);
    expect(rpcSource).not.toMatch(/\/tmp\/machines-screenshot/u);
  });
});

describe("M-021: image sources resolve through configured remotes", () => {
  const yaml = "default-remote: local\nremotes:\n  images:\n    protocol: simplestreams\n    public: true\n    addr: https://images.example.test\n  local:\n    protocol: incus\n    public: false\n    addr: unix://\naliases: {}\n";

  async function provider({ aliases = [], configured = true, failLookup = null } = {}) {
    const dir = path.join(os.tmpdir(), `incus-remotes-${crypto.randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "config.yml");
    if (configured) await writeFile(file, yaml);
    const p = new IncusProvider({ remoteConfigPaths: [file] });
    const sent = [];
    p._request = async (method, route, body) => {
      sent.push([method, route, body]);
      const alias = /\/1\.0\/images\/aliases\/(.+)$/u.exec(route);
      if (alias) {
        if (failLookup) throw failLookup;
        if (aliases.includes(decodeURIComponent(alias[1]))) return {};
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }
      if (route === "/1.0/instances") return {};
      return {};
    };
    p.graphicsConfigurator = { configureVmGraphics: async (config, devices) => ({ config, devices }) };
    return { p, sent, dir };
  }
  const create = (p, source) => p.createInstance({ name: "am-1", runtimeType: "incus-vm", hardware: {}, source });
  const payloadOf = sent => sent.find(([method, route]) => method === "POST" && route === "/1.0/instances")[2];

  test("the remotes block is read from existing configuration only", () => {
    expect(parseIncusRemotes(yaml)).toEqual({ images: { protocol: "simplestreams", public: "true", addr: "https://images.example.test" }, local: { protocol: "incus", public: "false", addr: "unix://" } });
    expect(parseIncusRemotes("nothing: here")).toEqual({});
  });

  test("client built-in default remotes are used only when no config defines the name; explicit config wins; unknown still refused", async () => {
    const csv = "To start your first container, try: incus launch images:x\n\nimages,https://builtin.example.test,simplestreams,none,YES,NO,NO\nlocal (current),unix://,incus,file access,NO,YES,NO\n";
    expect(parseIncusRemoteCsv(csv)).toEqual({ images: { addr: "https://builtin.example.test", protocol: "simplestreams" } });
    const { p, sent, dir } = await provider({ configured: false });
    p.discoverDefaultRemotes = async () => parseIncusRemoteCsv(csv);
    await create(p, { type: "incus-remote", reference: "images:alpine/3.20", remote: "images" });
    expect(payloadOf(sent).source.server).toBe("https://builtin.example.test");
    await expect(create(p, { type: "incus-remote", reference: "nowhere:x" })).rejects.toMatchObject({ code: "UNKNOWN_REMOTE" });
    const withConfig = await provider();
    let consulted = false;
    withConfig.p.discoverDefaultRemotes = async () => { consulted = true; return {}; };
    await create(withConfig.p, { type: "incus-remote", reference: "images:alpine/3.20", remote: "images" });
    expect(payloadOf(withConfig.sent).source.server).toBe("https://images.example.test");
    expect(consulted).toBe(false);
    await rm(dir, { recursive: true, force: true });
    await rm(withConfig.dir, { recursive: true, force: true });
  });

  test("discovery runs without a shell in a private throwaway config, cleans it up, and yields nothing when no client exists", async () => {
    const p = new IncusProvider({ remoteConfigPaths: [] });
    const before = (await readdir(os.tmpdir())).filter(name => name.startsWith("appmage-incus-remotes-"));
    const original = process.env.PATH;
    process.env.PATH = "/nonexistent-bin-dir";
    try {
      expect(await p.queryClientDefaultRemotes()).toEqual({});
    } finally { process.env.PATH = original; }
    const after = (await readdir(os.tmpdir())).filter(name => name.startsWith("appmage-incus-remotes-"));
    expect(after).toEqual(before);
  });

  test("a local alias hit stays local and never pulls", async () => {
    const { p, sent, dir } = await provider({ aliases: ["appmageos-dev"] });
    await create(p, { type: "incus-remote", reference: "appmageos-dev", remote: "images" });
    expect(payloadOf(sent).source).toEqual({ type: "image", alias: "appmageos-dev" });
    await rm(dir, { recursive: true, force: true });
  });

  test("a local miss pulls from the configured remote named by source.remote or an alias prefix", async () => {
    const { p, sent, dir } = await provider();
    await create(p, { type: "incus-remote", reference: "images:alpine/3.20", alias: "alpine/3.20", remote: "images" });
    expect(payloadOf(sent).source).toEqual({ type: "image", mode: "pull", server: "https://images.example.test", protocol: "simplestreams", alias: "alpine/3.20" });
    sent.length = 0;
    await create(p, { type: "incus-remote", reference: "images:debian/12", remote: "local" });
    expect(payloadOf(sent).source).toEqual({ type: "image", mode: "pull", server: "https://images.example.test", protocol: "simplestreams", alias: "debian/12" });
    await rm(dir, { recursive: true, force: true });
  });

  test("an unknown or unconfigured remote is refused before any instance is created, and a fingerprint stays local", async () => {
    const { p, sent, dir } = await provider();
    await expect(create(p, { type: "incus-remote", reference: "nowhere:alpine/3.20" })).rejects.toMatchObject({ code: "UNKNOWN_REMOTE" });
    expect(sent.some(([, route]) => route === "/1.0/instances")).toBe(false);
    await create(p, { type: "incus-remote", fingerprint: "abc123", reference: "x", remote: "images" });
    expect(payloadOf(sent).source).toEqual({ type: "image", fingerprint: "abc123" });
    const missing = await provider({ configured: false });
    await expect(create(missing.p, { type: "incus-remote", reference: "alpine/3.20", remote: "images" })).rejects.toMatchObject({ code: "UNKNOWN_REMOTE" });
    await rm(dir, { recursive: true, force: true });
    await rm(missing.dir, { recursive: true, force: true });
  });

  test("an ambiguous alias lookup never falls through to a pull", async () => {
    const { p, sent, dir } = await provider({ failLookup: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    await expect(create(p, { type: "incus-remote", reference: "alpine/3.20", remote: "images" })).rejects.toThrow("socket hang up");
    expect(sent.some(([, route]) => route === "/1.0/instances")).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  test("schema forwards the remote and defaults it to images for incus-remote sources", async () => {
    const { ComponentSourceSchema } = await import("../src/server/services/machines/types/MachinesTypes.js");
    expect(ComponentSourceSchema.parse({ type: "incus-remote", reference: "alpine/3.20" }).remote).toBe("images");
    expect(ComponentSourceSchema.parse({ type: "incus-remote", reference: "alpine/3.20", remote: "other" }).remote).toBe("other");
  });
});

describe("M-022: in-flight creation is preserved through listing and reconciliation", () => {
  async function held() {
    const ctx = build();
    let release; let fail;
    const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
    const started = [];
    ctx.provider.createInstance = async spec => { ctx.calls.push(["createInstance", spec]); await gate; ctx.instances.set(spec.name, spec); return spec; };
    ctx.provider.startInstance = async name => { started.push(name); return true; };
    ctx.provider.listInstancesStrict = async () => [...ctx.instances.keys(), ...ctx.pretend].map(name => ({ name, status: "Stopped" }));
    ctx.pretend = [];
    const env = await ctx.environmentManager.createEnvironment({ name: "L" }, "user", UID);
    const wl = await ctx.workloadManager.createWorkload({ environmentId: env.id, name: "s" }, "user", UID);
    const spec = { environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "a" }, asyncProvisioning: true };
    return { ctx, release, fail, started, spec };
  }

  test("a held creation stays creating through repeated listings, external lifecycle is refused before any provider call, then settles", async () => {
    const { ctx, release, started, spec } = await held();
    const comp = await ctx.componentManager.createComponent(spec, "user", UID);
    ctx.pretend = [comp.runtimeName];   // the engine already lists the half-created instance as Stopped
    for (let i = 0; i < 3; i += 1) {
      const rows = await ctx.componentManager.listComponents(undefined, "user", UID);
      expect(rows.find(item => item.id === comp.id).live.health).toBe("creating");
    }
    for (const op of [() => ctx.componentManager.startComponent(comp.id, "user", UID), () => ctx.componentManager.restartComponent(comp.id, "user", UID), () => ctx.componentManager.stopComponent(comp.id, false, "user", UID), () => ctx.componentManager.deleteComponent(comp.id, "user", UID)]) {
      await expect(op()).rejects.toMatchObject({ code: "COMPONENT_BUSY" });
    }
    expect(started).toEqual([]);
    expect(ctx.calls.some(([name]) => ["deleteInstance", "startInstance"].includes(name))).toBe(false);
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    ctx.pretend = [];
    expect((await ctx.componentManager.listComponents(undefined, "user", UID)).find(item => item.id === comp.id).live.health).toBe("stopped");
    await ctx.componentManager.startComponent(comp.id, "user", UID);
    expect(started).toEqual([comp.runtimeName]);
    await rm(ctx.baseDir, { recursive: true, force: true }).catch(() => {});
  });

  test("a failed creation releases the lease and reports the error; a pending one keeps it as unknown and allows delete only", async () => {
    const failing = await held();
    const comp = await failing.ctx.componentManager.createComponent(failing.spec, "user", UID);
    failing.fail(new Error("no space left"));
    for (let i = 0; i < 200 && failing.ctx.componentManager.isLeased(comp.id); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    expect(failing.ctx.componentManager.isLeased(comp.id)).toBe(false);
    expect(failing.ctx.stateStore.getComponent(comp.id).live).toMatchObject({ health: "error" });
    await rm(failing.ctx.baseDir, { recursive: true, force: true }).catch(() => {});

    const pending = await held();
    const stuck = await pending.ctx.componentManager.createComponent(pending.spec, "user", UID);
    pending.fail(Object.assign(new Error("not settled"), { code: "OPERATION_PENDING" }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(pending.ctx.componentManager.isLeased(stuck.id)).toBe(true);
    expect(pending.ctx.stateStore.getComponent(stuck.id).live.health).toBe("unknown");
    await expect(pending.ctx.componentManager.startComponent(stuck.id, "user", UID)).rejects.toMatchObject({ code: "COMPONENT_BUSY" });
    // a timed out observation never clears the lease while the daemon still reports a running operation
    pending.ctx.pretend = [stuck.runtimeName];
    pending.ctx.provider.hasRunningOperation = async () => true;
    await pending.ctx.componentManager.listComponents(undefined, "user", UID);
    expect(pending.ctx.componentManager.isLeased(stuck.id)).toBe(true);
    pending.ctx.provider.hasRunningOperation = async () => false;
    await pending.ctx.componentManager.listComponents(undefined, "user", UID);
    expect(pending.ctx.componentManager.isLeased(stuck.id)).toBe(false);
    await rm(pending.ctx.baseDir, { recursive: true, force: true }).catch(() => {});
  });

  test("the Incus provider keeps waiting through Running slices and reports an unsettled operation as pending, never as success", async () => {
    const p = new IncusProvider({ remoteConfigPaths: [] });
    const answers = [{ status: "Running" }, { status: "Running" }, { status: "Success" }];
    p._request = async () => answers.shift();
    expect((await p.waitOperationSettled("/1.0/operations/x", { maxSeconds: 5, sliceSeconds: 1 })).status).toBe("Success");
    p._request = async () => ({ status: "Running" });
    await expect(p.waitOperationSettled("x", { maxSeconds: 0, sliceSeconds: 1 })).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    p._request = async () => ({ status: "Failure", err: "disk full" });
    await expect(p.waitOperationSettled("x", { maxSeconds: 5 })).rejects.toThrow("disk full");
  });
});

describe("M-007: the broadcast event carries its own identity", () => {
  test("component state changes are emitted with sequence, ids and payload at top level, data unchanged", async () => {
    const baseDir = path.join(os.tmpdir(), `machines-evt-${crypto.randomUUID()}`);
    const emitted = [];
    const appServer = { io: { emit: (name, body) => emitted.push([name, body]) }, getService: async () => null };
    const service = new MachinesService(appServer, { availability: NO_ENGINE, baseDir, processUid: UID });
    try {
      await service.start();
      const env = await service.environmentManager.ensureDefaultEnvironment("user", UID);
      const wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "w" }, "user", UID);
      service.stateStore.setComponentIntent({ id: crypto.randomUUID(), environmentId: env.id, workloadId: wl.id, name: "c", runtimeType: "podman-container", source: { type: "oci", reference: "a" } });
      const component = [...service.stateStore.components.values()][0];
      service.stateStore.updateComponentLive(component.intent.id, { health: "running" });
      const change = emitted.map(([, body]) => body).find(body => body.type === "component.state.changed");
      expect(change.componentId).toBe(component.intent.id);
      expect(change.workloadId).toBe(wl.id);
      expect(change.payload.currentHealth).toBe("running");
      expect(typeof change.sequence).toBe("number");
      expect(change.data.componentId).toBe(component.intent.id);   // historical shape preserved
      const created = emitted.map(([, body]) => body).find(body => body.type === "workload.created");
      expect(created.data.id).toBe(wl.id);
      expect(created.workloadId).toBe(wl.id);
    } finally {
      await service.stop();
      await rm(baseDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
