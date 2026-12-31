// A VM keeps its disk when it stops. Until 2026-12 the create dialog marked every VM ephemeral, and Incus deletes an ephemeral
// VM, disk included, whenever it stops. Existing ones are corrected; a throwaway VM is an explicit choice and stopping it asks.
// A machine whose disk is missing is never silently made anew. docs/usage.md, "What happens to a VM's disk".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { IncusProvider } from "@appmage/app-sdk/compute";
import MachinesService from "../src/server/services/MachinesService.js";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { ComponentManager } from "../src/server/services/machines/managers/ComponentManager.js";
import { WorkloadManager } from "../src/server/services/machines/managers/WorkloadManager.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const UID = process.getuid();

async function build() {
  const baseDir = path.join(os.tmpdir(), `machines-disk-${crypto.randomUUID()}`);
  const incus = await fakeIncus();
  const metadataStore = new MachinesMetadataStore({ baseDir, processUid: UID });
  const eventBus = new MachinesEventBus();
  const stateStore = new MachinesStateStore(eventBus);
  const incusProvider = new IncusProvider({ socketPath: incus.socketPath });
  const podmanProvider = { listInstances: async () => [] };
  const manager = new ComponentManager({ availability: NO_ENGINE, metadataStore, stateStore, eventBus, incusProvider, podmanProvider });
  const workloads = new WorkloadManager({ metadataStore, stateStore, eventBus, componentManager: manager });
  const wl = await workloads.createWorkload({ environmentId: crypto.randomUUID(), name: "stack" }, "user", UID);
  const create = (name, extra = {}) => manager.createComponent({
    environmentId: wl.environmentId, workloadId: wl.id, name, runtimeType: "incus-vm", source: { type: "none" }, ...extra
  }, "user", UID);
  /** A running VM exactly as the old dialog left it: ephemeral, with nothing saying anybody chose that. */
  const legacy = async (name) => {
    const comp = await create(name);
    const record = { ...await metadataStore.getComponent(comp.id, "user", UID), ephemeral: true };
    delete record.throwaway;
    stateStore.setComponentIntent(await metadataStore.saveComponent(record, "user", UID));
    Object.assign(incus.instances.get(comp.runtimeName), { ephemeral: true, status: "Running", disk: "holiday photos" });
    return comp;
  };
  return { baseDir, incus, metadataStore, stateStore, incusProvider, podmanProvider, manager, workloads, wl, create, legacy,
    vm: (comp) => incus.instances.get(comp.runtimeName), record: (comp) => metadataStore.getComponent(comp.id, "user", UID),
    close: async () => { await incus.close(); await rm(baseDir, { recursive: true, force: true }); } };
}

describe("VM disks", () => {
  let ctx;
  beforeEach(async () => { ctx = await build(); });
  afterEach(async () => { await ctx.close(); });

  test("a new VM keeps its disk through Stop and Start", async () => {
    const comp = await ctx.create("work");
    await ctx.manager.startComponent(comp.id, "user", UID);
    ctx.vm(comp).disk = "thesis";
    await ctx.manager.stopComponent(comp.id, false, "user", UID);
    expect(ctx.vm(comp)).toMatchObject({ status: "Stopped", disk: "thesis" });
    await ctx.manager.startComponent(comp.id, "user", UID);
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "thesis" });
  });

  test("a VM made by the old default keeps its disk when stopped, also by force", async () => {
    for (const force of [false, true]) {
      const comp = await ctx.legacy(`old-${force}`);
      await ctx.manager.stopComponent(comp.id, force, "user", UID);
      expect(ctx.vm(comp)).toMatchObject({ status: "Stopped", ephemeral: false, disk: "holiday photos" });
    }
  });

  test("listing machines corrects old VMs at once, so a shutdown from inside is safe too", async () => {
    const comp = await ctx.legacy("old");
    await ctx.manager.listComponents(undefined, "user", UID);
    expect(ctx.vm(comp).ephemeral).toBe(false);
    expect((await ctx.record(comp)).ephemeral).toBe(false);
  });

  test("the service corrects old VMs when it starts, before anybody opens Machines", async () => {
    const comp = await ctx.legacy("old");
    await MachinesService.prototype.reconcile.call({ _hasPodmanComponents: MachinesService.prototype._hasPodmanComponents, log: { info() {}, debug() {} }, incusProvider: ctx.incusProvider, podmanProvider: ctx.podmanProvider, stateStore: ctx.stateStore, componentManager: ctx.manager }, { incus: true });
    expect(ctx.vm(comp)).toMatchObject({ ephemeral: false, status: "Running", disk: "holiday photos" });
  });

  test("when Incus refuses the correction, the VM is not stopped and nothing is lost", async () => {
    const comp = await ctx.legacy("old");
    ctx.incus.refuse.patch = 500;
    await ctx.manager.listComponents(undefined, "user", UID);
    await expect(ctx.manager.stopComponent(comp.id, true, "user", UID)).rejects.toMatchObject({ code: "KEEP_DISK_FAILED" });
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "holiday photos" });
    ctx.incus.refuse.patch = null;
    await ctx.manager.stopComponent(comp.id, false, "user", UID);
    expect(ctx.vm(comp).disk).toBe("holiday photos");
  });

  test("a record that can't be saved (disk full) still leaves the VM keeping its disk", async () => {
    const comp = await ctx.legacy("old");
    ctx.metadataStore.saveComponent = async () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); };
    await ctx.manager.listComponents(undefined, "user", UID);
    await ctx.manager.stopComponent(comp.id, false, "user", UID);
    expect(ctx.vm(comp).disk).toBe("holiday photos");
  });

  test("two windows stopping the same old VM at once lose nothing", async () => {
    const comp = await ctx.legacy("old");
    await Promise.all([ctx.manager.stopComponent(comp.id, false, "user", UID), ctx.manager.stopComponent(comp.id, false, "user", UID)]);
    expect(ctx.vm(comp).disk).toBe("holiday photos");
  });

  test("restarting an old VM makes it keep its disk first, in case the restart stops halfway", async () => {
    const comp = await ctx.legacy("old");
    await ctx.manager.restartComponent(comp.id, "user", UID);
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", ephemeral: false, disk: "holiday photos" });
  });

  test("a chosen throwaway stays one, but Stop refuses to erase it; Delete does, also while it runs", async () => {
    const comp = await ctx.create("trial", { ephemeral: true });
    await ctx.manager.startComponent(comp.id, "user", UID);
    await ctx.manager.listComponents(undefined, "user", UID);
    expect(ctx.vm(comp).ephemeral).toBe(true);
    await expect(ctx.manager.stopComponent(comp.id, true, "user", UID)).rejects.toMatchObject({ code: "THROWAWAY_STOP" });
    expect(ctx.vm(comp).status).toBe("Running");
    expect(await ctx.manager.deleteComponent(comp.id, "user", UID)).toBe(true);
    expect(ctx.vm(comp)).toBeUndefined();
    expect(await ctx.record(comp)).toBeNull();
  });

  test("a workload holding a throwaway is refused before anything in it is stopped", async () => {
    const kept = await ctx.create("db");
    const trial = await ctx.create("trial", { ephemeral: true });
    for (const comp of [kept, trial]) await ctx.manager.startComponent(comp.id, "user", UID);
    await expect(ctx.workloads.stopWorkload(ctx.wl.id, false, "user", UID)).rejects.toMatchObject({ code: "THROWAWAY_STOP" });
    expect([ctx.vm(kept).status, ctx.vm(trial).status]).toEqual(["Running", "Running"]);
  });
});

// Start and Restart used to create an empty VM under the old name and report it running when the engine no longer had the VM.
describe("a machine whose disk is missing", () => {
  let ctx;
  beforeEach(async () => { ctx = await build(); });
  afterEach(async () => { await ctx.close(); });
  const live = (comp) => ctx.stateStore.getComponent(comp.id).live;
  const created = () => ctx.incus.requests.filter((request) => request === "POST /1.0/instances").length;
  const aged = async (comp) => ctx.stateStore.setComponentIntent(await ctx.metadataStore.saveComponent({ ...await ctx.record(comp), createdAt: new Date(Date.now() - 3_600_000).toISOString() }, "user", UID));

  test("is not started, restarted or made anew, also not one of the old default", async () => {
    for (const comp of [await ctx.create("work"), await ctx.legacy("old")]) {
      ctx.incus.instances.clear();
      const before = created();
      await expect(ctx.manager.startComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING", message: expect.stringContaining(comp.name) });
      await expect(ctx.manager.restartComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING" });
      expect(created()).toBe(before);
      expect(ctx.incus.instances.size).toBe(0);
      expect(live(comp)).toMatchObject({ health: "error", errorCode: "DISK_MISSING" });
    }
  });

  test("is listed as missing, also when it was running, and its record is kept", async () => {
    const comps = [await ctx.create("work"), await ctx.legacy("old")];
    for (const comp of comps) await aged(comp);
    await ctx.manager.startComponent(comps[0].id, "user", UID);
    ctx.incus.instances.clear();
    const listed = await ctx.manager.listComponents(undefined, "user", UID);
    expect(listed.map((comp) => [comp.live.health, comp.live.errorCode, comp.live.providerStatus])).toEqual([["error", "DISK_MISSING", "Missing"], ["error", "DISK_MISSING", "Missing"]]);
  });

  test("brought back from a backup, it is an ordinary stopped machine again", async () => {
    const comp = await ctx.create("work"), backup = ctx.vm(comp);
    ctx.incus.instances.clear();
    await ctx.manager.listComponents(undefined, "user", UID);
    ctx.incus.instances.set(comp.runtimeName, Object.assign(backup, { disk: "thesis" }));
    await ctx.manager.listComponents(undefined, "user", UID);
    expect(live(comp)).toMatchObject({ health: "stopped", errorCode: null, error: null });
    await ctx.manager.startComponent(comp.id, "user", UID);
    expect(ctx.vm(comp).disk).toBe("thesis");
  });

  test("an engine that doesn't answer is not a missing disk", async () => {
    const comp = await ctx.create("work");
    await ctx.incus.close();
    await expect(ctx.manager.startComponent(comp.id, "user", UID)).rejects.not.toMatchObject({ code: "DISK_MISSING" });
    await ctx.manager.listComponents(undefined, "user", UID);
    expect(live(comp)).toMatchObject({ health: "unknown" });
  });

  test("its workload is refused as a whole: nothing in it is stopped or started", async () => {
    const kept = await ctx.create("db"), lost = await ctx.create("web");
    await ctx.manager.startComponent(kept.id, "user", UID);
    ctx.incus.instances.delete(lost.runtimeName);
    await expect(ctx.workloads.restartWorkload(ctx.wl.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING", message: expect.stringContaining("web") });
    expect(ctx.incus.requests.filter((request) => request.startsWith("PUT"))).toHaveLength(1);
    await ctx.manager.stopComponent(kept.id, false, "user", UID);
    await expect(ctx.workloads.startWorkload(ctx.wl.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING" });
    expect(ctx.vm(kept).status).toBe("Stopped");
    expect(created()).toBe(2);
  });

  test("Reset, which asks first, makes a new one", async () => {
    const comp = await ctx.create("work");
    ctx.incus.instances.clear();
    await ctx.manager.listComponents(undefined, "user", UID);
    await ctx.manager.resetComponent(comp.id, "user", UID);
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "fresh" });
    expect(live(comp)).toMatchObject({ health: "running", errorCode: null });
  });

  test("one that could never be made has nothing to lose: Start tries again, and once it exists that is over", async () => {
    ctx.incus.refuse.create = 500;
    await expect(ctx.create("work")).rejects.toThrow("no space left");
    const [comp] = await ctx.metadataStore.listComponents("user", UID);
    await expect(ctx.manager.startComponent(comp.id, "user", UID)).rejects.toThrow("no space left");
    ctx.incus.refuse.create = null;
    await ctx.manager.startComponent(comp.id, "user", UID);
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "fresh" });
    ctx.incus.instances.clear();
    await expect(ctx.manager.startComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING" });
  });

  test("a throwaway that is gone goes from the list, as before", async () => {
    const comp = await ctx.create("trial", { ephemeral: true });
    await aged(comp);
    ctx.incus.instances.clear();
    expect(await ctx.manager.listComponents(undefined, "user", UID)).toEqual([]);
  });
});

describe("a missing disk in the window", () => {
  test("the event marks it, and the refusal is told in plain words", () => {
    const app = constructMachines();
    app.t = (text) => text;
    Object.assign(app, { components: [{ id: "k", live: { health: "running" } }], machineNotify() {}, afterCollectionsChanged() {} });
    const store = new MachinesStateStore({ publish: (type, event) => app.handleMachinesEvent({ type, ...event }) });
    store.setComponentIntent({ id: "k", workloadId: "w", environmentId: "e" });
    store.updateComponentLive("k", { health: "error", errorCode: "DISK_MISSING", error: "gone" });
    expect(app.components[0].live).toMatchObject({ health: "error", errorCode: "DISK_MISSING" });
    store.updateComponentLive("k", { health: "stopped" });
    expect(app.components[0].live).toMatchObject({ health: "stopped", errorCode: null });
    expect(app.refusal({ code: "DISK_MISSING" })).toContain("nothing new was made");
  });
});

describe("stopping a throwaway in the window", () => {
  const window_ = (answer, components) => {
    const app = constructMachines();
    app.t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
    const ran = [], asked = [];
    app.components = components;
    app.confirmDestructive = async (message) => { asked.push(message); return answer; };
    app.runCommand = async (id, input) => { ran.push([id, input.id]); return {}; };
    return { app, ran, asked };
  };
  const trial = { id: "t", name: "trial", workloadId: "w", throwaway: true };
  const kept = { id: "k", name: "db", workloadId: "w" };

  test("it asks, and Cancel leaves the VM running", async () => {
    const { app, ran, asked } = window_(false, [trial, kept]);
    expect(await app.stopComponent("t")).toBe(false);
    expect(await app.stopWorkload("w")).toBe(false);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("trial");
    expect(ran).toEqual([]);
  });

  test("yes deletes it; a VM that keeps its disk stops without a question", async () => {
    const { app, ran, asked } = window_(true, [trial, kept]);
    await app.stopComponent("t");
    await app.stopComponent("k");
    await app.stopWorkload("w");
    expect(asked).toHaveLength(2);
    expect(ran).toEqual([["machines.component.delete", "t"], ["machines.component.stop", "k"], ["machines.component.delete", "t"], ["machines.workload.stop", "w"]]);
  });
});
