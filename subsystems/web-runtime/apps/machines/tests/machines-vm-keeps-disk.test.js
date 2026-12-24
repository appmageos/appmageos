// A VM keeps its disk when it stops. Until 2026-12 the create dialog marked every VM ephemeral, and Incus deletes an ephemeral
// VM, disk included, whenever it stops. Existing ones are corrected; a throwaway VM is an explicit choice and stopping it asks.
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

const UID = process.getuid();

async function build() {
  const baseDir = path.join(os.tmpdir(), `machines-disk-${crypto.randomUUID()}`);
  const incus = await fakeIncus();
  const metadataStore = new MachinesMetadataStore({ baseDir, processUid: UID });
  const eventBus = new MachinesEventBus();
  const stateStore = new MachinesStateStore(eventBus);
  const incusProvider = new IncusProvider({ socketPath: incus.socketPath });
  const podmanProvider = { listInstances: async () => [] };
  const manager = new ComponentManager({ metadataStore, stateStore, eventBus, incusProvider, podmanProvider });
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
    await MachinesService.prototype.reconcile.call({ log: { info() {}, debug() {} }, incusProvider: ctx.incusProvider, podmanProvider: ctx.podmanProvider, stateStore: ctx.stateStore, componentManager: ctx.manager }, { incus: true });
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

  test("an old record whose VM is gone is made again as a VM that keeps its disk", async () => {
    const comp = await ctx.legacy("old");
    ctx.incus.instances.clear();
    await ctx.manager.startComponent(comp.id, "user", UID);
    expect(ctx.vm(comp).ephemeral).toBe(false);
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

  test("Reset makes a throwaway again from its image and refuses a VM that keeps its disk", async () => {
    const kept = await ctx.create("db");
    ctx.vm(kept).disk = "records";
    await expect(ctx.manager.resetComponent(kept.id, "user", UID)).rejects.toMatchObject({ code: "RESET_KEEPS_DISK" });
    expect(ctx.vm(kept).disk).toBe("records");
    const trial = await ctx.create("trial", { ephemeral: true });
    await ctx.manager.startComponent(trial.id, "user", UID);
    ctx.vm(trial).disk = "junk";
    await ctx.manager.resetComponent(trial.id, "user", UID);
    expect(ctx.vm(trial)).toMatchObject({ status: "Running", ephemeral: true, disk: "fresh" });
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
