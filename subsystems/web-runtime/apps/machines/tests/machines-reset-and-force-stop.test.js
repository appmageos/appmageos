// "Reset to Clean Base" made nothing new: a VM was powered off and started with the same disk, and that was called a reset.
// It now makes the component again from its image, and the old one is only deleted once the new one exists. A machine that
// hangs could not be stopped from the window; Force stop is in its menu. docs/usage.md, "What happens to a VM's disk".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { IncusProvider } from "@appmage/app-sdk/compute";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { ComponentManager } from "../src/server/services/machines/managers/ComponentManager.js";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import { MachinesEnvironmentView } from "../src/client/components/views/MachinesEnvironmentView.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const UID = process.getuid();
const notFound = () => Object.assign(new Error("no such container"), { statusCode: 404 });

/** Podman's own rules, in memory: names are unique, and a container keeps what was written in it until it is deleted. */
class MemoryPodman extends PodmanProvider {
  constructor() { super({ socketPath: "/nonexistent" }); this.boxes = new Map(); this.refuse = {}; }
  async writeOut() {}
  async listInstancesStrict() { return [...this.boxes].map(([name, c]) => ({ name, state: c.state, labels: {} })); }
  async getInstance(name) { if (!this.boxes.has(name)) throw notFound(); return this.boxes.get(name); }
  async createInstance(spec) { if (this.refuse.create) throw new Error("no space left on device"); if (this.boxes.has(spec.name)) throw new Error("name in use"); this.boxes.set(spec.name, { state: "created", disk: "fresh" }); }
  async _request(method, url) {
    const [, name, action, query] = /containers\/([^/?]+)(?:\/(\w+))?(?:\?(.*))?$/u.exec(url);
    const c = await this.getInstance(name);
    if (method === "DELETE") this.boxes.delete(name);
    else if (action === "rename") { this.boxes.delete(name); this.boxes.set(new URLSearchParams(query).get("name"), c); }
    else if (action === "start") c.state = "running";
    else if (action === "stop") c.state = "exited";
    return {};
  }
}

async function build() {
  const baseDir = path.join(os.tmpdir(), `machines-reset-${crypto.randomUUID()}`);
  const incus = await fakeIncus();
  const metadataStore = new MachinesMetadataStore({ baseDir, processUid: UID });
  const eventBus = new MachinesEventBus();
  const stateStore = new MachinesStateStore(eventBus);
  const podman = new MemoryPodman(), tasks = [];
  const taskRunner = { createTask: (type, message) => { const task = { type, message }; tasks.push(task); return task; }, updateTask: (task, updates) => Object.assign(task, updates), broadcastTasks() {} };
  const manager = new ComponentManager({ availability: NO_ENGINE, metadataStore, stateStore, eventBus, incusProvider: new IncusProvider({ socketPath: incus.socketPath }), podmanProvider: podman, taskRunner });
  /** A running component with something of the person's in it. */
  const used = async (name, extra = {}) => {
    const comp = await manager.createComponent({ environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name, runtimeType: "incus-vm", source: { type: "none" }, ...extra }, "user", UID);
    await manager.startComponent(comp.id, "user", UID);
    (incus.instances.get(comp.runtimeName) || podman.boxes.get(comp.runtimeName)).disk = "thesis";
    return comp;
  };
  return { incus, podman, tasks, manager, stateStore, metadataStore, used, vm: (comp) => incus.instances.get(comp.runtimeName),
    names: () => [...incus.instances.keys()], health: (comp) => stateStore.getComponent(comp.id).live.health, live: (comp) => stateStore.getComponent(comp.id).live,
    close: async () => { await incus.close(); await rm(baseDir, { recursive: true, force: true }); } };
}

describe("Reset to Clean Base", () => {
  let ctx;
  beforeEach(async () => { ctx = await build(); });
  afterEach(async () => { await ctx.close(); });
  const reset = (comp, options) => ctx.manager.resetComponent(comp.id, "user", UID, options);

  test("a VM, a throwaway VM and a container are really made again, and run", async () => {
    for (const extra of [{}, { ephemeral: true }]) {
      const comp = await ctx.used("db", extra);
      await reset(comp);
      expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "fresh", ephemeral: extra.ephemeral === true });
      expect(ctx.health(comp)).toBe("running");
    }
    const box = await ctx.used("web", { runtimeType: "podman-container", source: { type: "oci", reference: "docker.io/library/nginx" } });
    await reset(box);
    expect([...ctx.podman.boxes]).toEqual([[box.runtimeName, { state: "running", disk: "fresh" }]]);
    expect(ctx.names().filter((name) => name.endsWith("-new"))).toEqual([]);
  });

  test("disk full or no image: the old one runs on with everything in it, and the reason is told", async () => {
    const comp = await ctx.used("db");
    ctx.incus.refuse.create = 500;
    await expect(reset(comp)).rejects.toMatchObject({ code: "RESET_FAILED", message: expect.stringContaining("no space left") });
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "thesis" });
    expect(ctx.live(comp)).toMatchObject({ health: "running", error: expect.stringContaining("nothing in it was changed") });
    expect(ctx.tasks.at(-1).status).toBe("failed");
    const box = await ctx.used("web", { runtimeType: "podman-container", source: { reference: "x" } });
    ctx.podman.refuse.create = true;
    await expect(reset(box)).rejects.toMatchObject({ code: "RESET_FAILED" });
    expect([...ctx.podman.boxes]).toEqual([[box.runtimeName, { state: "running", disk: "thesis" }]]);
  });

  test("the old one can't be deleted: it stays, and the new one goes", async () => {
    const comp = await ctx.used("db");
    ctx.incus.refuse.delete = comp.runtimeName;
    await expect(reset(comp)).rejects.toMatchObject({ code: "RESET_FAILED" });
    expect(ctx.vm(comp).disk).toBe("thesis");
    expect(ctx.names()).toEqual([comp.runtimeName]);
  });

  test("cut off between deleting and naming: Start finishes it, and Delete leaves nothing behind", async () => {
    for (const next of ["start", "delete"]) {
      const comp = await ctx.used("db");
      ctx.incus.refuse.rename = 500;
      await expect(reset(comp)).rejects.toThrow();
      expect(ctx.health(comp)).toBe("error");
      expect(ctx.names()).toEqual([`${comp.runtimeName}-new`]);
      ctx.incus.refuse.rename = null;
      if (next === "start") {
        await ctx.manager.startComponent(comp.id, "user", UID);
        expect(ctx.names()).toEqual([comp.runtimeName]);
        expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "fresh" });
        await ctx.manager.deleteComponent(comp.id, "user", UID);
      } else {
        expect(await ctx.manager.deleteComponent(comp.id, "user", UID)).toBe(true);
      }
      expect(ctx.names()).toEqual([]);
    }
  });

  test("in the background it answers at once; until it is done a second window can't reset, stop, start or delete it", async () => {
    const comp = await ctx.used("trial", { ephemeral: true });
    expect(await reset(comp, { background: true })).toEqual({ started: true });
    expect(ctx.health(comp)).toBe("creating");
    for (const other of [() => reset(comp), () => ctx.manager.startComponent(comp.id, "user", UID), () => ctx.manager.deleteComponent(comp.id, "user", UID)]) {
      await expect(other()).rejects.toMatchObject({ code: "COMPONENT_BUSY" });
    }
    await ctx.manager.listComponents(undefined, "user", UID);
    for (let i = 0; i < 100 && ctx.health(comp) === "creating"; i++) await new Promise((done) => setTimeout(done, 20));
    expect(ctx.health(comp)).toBe("running");
    expect(await ctx.metadataStore.getComponent(comp.id, "user", UID)).toBeTruthy();
    expect(ctx.tasks.at(-1).status).toBe("completed");
  });

  test("two resets at the same moment: one is refused", async () => {
    const comp = await ctx.used("db");
    const results = await Promise.allSettled([reset(comp), reset(comp)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(ctx.vm(comp)).toMatchObject({ status: "Running", disk: "fresh" });
  });
});

describe("a container that is gone", () => {
  test("is not started, and is listed as missing", async () => {
    const ctx = await build();
    try {
      const box = await ctx.used("web", { runtimeType: "podman-container", source: { reference: "x" } });
      ctx.podman.boxes.clear();
      await ctx.manager.listComponents(undefined, "user", UID);
      expect(ctx.live(box)).toMatchObject({ health: "error", errorCode: "DISK_MISSING" });
      for (const action of ["startComponent", "restartComponent"]) await expect(ctx.manager[action](box.id, "user", UID)).rejects.toMatchObject({ code: "DISK_MISSING" });
      expect(ctx.podman.boxes.size).toBe(0);
    } finally { await ctx.close(); }
  });
});

describe("the machine's menu", () => {
  const saved = globalThis.document;
  afterEach(() => { globalThis.document = saved; });

  /** The header of COMP as drawn; press(".class") runs that entry's own click. */
  const menu = (comp, answer = true) => {
    const elements = new Map(), asked = [], calls = [];
    const element = () => ({ style: {}, innerHTML: "", appendChild() {}, classList: { add() {}, remove() {} },
      addEventListener(type, fn) { this[type] = fn; },
      querySelector(selector) { if (!this.innerHTML.includes(selector.slice(1))) return null; if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); }, querySelectorAll: () => [] });
    globalThis.document = { createElement: element, addEventListener() {} };
    const t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
    const call = (name) => async (id) => { calls.push([name, id]); };
    const host = { t, confirmDestructive: async (message) => { asked.push(message); return answer; }, stopComponent: call("stop"), forceStopComponent: call("force"), deleteComponent: call("delete"), resetComponentToClean: call("reset") };
    const view = Object.create(MachinesEnvironmentView.prototype);
    Object.assign(view, { host, surfaceViews: new Map([["metrics", { setComponent() {}, destroy() {}, container: {} }]]), cachedComponentId: comp.id, render() {} });
    const parent = element();
    parent.appendChild = (child) => { parent.header ||= child; };
    view.renderComponentDetails(parent, comp);
    return { html: parent.header.innerHTML, press: (selector) => parent.header.querySelector(selector).click(), asked, calls };
  };
  const vm = (health, extra = {}) => ({ id: "v", name: "db", runtimeType: "incus-vm", live: { health }, ...extra });

  test("Force stop is there while it runs, hangs or is stuck stopping, and not when it is stopped", () => {
    for (const health of ["running", "stopping", "error", "unknown", "paused"]) expect(menu(vm(health)).html).toContain("action-force-stop");
    for (const health of ["stopped", "creating"]) expect(menu(vm(health)).html).not.toContain("action-force-stop");
  });

  test("Force stop and Reset ask first; Cancel does nothing", async () => {
    const no = menu(vm("running"), false);
    await no.press(".action-force-stop"); await no.press(".action-reset-clean"); await no.press(".action-delete");
    expect(no.calls).toEqual([]);
    expect(no.asked[0]).toContain("isn't saved");
    expect(no.asked[1]).toContain("Everything in it is deleted");
    expect(no.asked[2]).toContain("It is running");
    const yes = menu(vm("running"));
    await yes.press(".action-force-stop"); await yes.press(".action-reset-clean"); await yes.press(".action-delete");
    expect(yes.calls).toEqual([["force", "v"], ["reset", "v"], ["delete", "v"]]);
    expect(menu(vm("stopped")).html).toContain("action-reset-clean");
  });

  test("with its disk missing it says so and offers to make it again, with its own question; there is nothing to start or stop", async () => {
    const lost = vm("error", { live: { health: "error", errorCode: "DISK_MISSING" } });
    const { html, press, asked, calls } = menu(lost);
    expect(html).toContain("Disk missing");
    for (const gone of ["action-start", "action-stop", "action-force-stop"]) expect(html).not.toContain(gone);
    expect(html.split("action-reset-clean")).toHaveLength(2);
    await press(".action-reset-clean");
    expect(asked[0]).toContain("does not come back");
    expect(calls).toEqual([["reset", "v"]]);
    const no = menu(lost, false);
    await no.press(".action-reset-clean");
    expect(no.calls).toEqual([]);
  });

  test("a throwaway is force-stopped through Stop's own question, because that deletes it", async () => {
    const { press, calls, asked } = menu(vm("running", { throwaway: true }));
    await press(".action-force-stop");
    expect(calls).toEqual([["stop", "v"]]);
    expect(asked).toEqual([]);
  });

  test("the window passes force and runs a reset in the background", async () => {
    const app = constructMachines(), sent = [];
    app.runCommand = async (id, input) => { sent.push([id, input]); return {}; };
    await app.forceStopComponent("v");
    expect(sent).toEqual([["machines.component.stop", { id: "v", force: true }]]);
    Object.assign(app, { machineLive: () => app, machineComponent: () => ({}), machineReload: async () => {}, components: [], rpc: async (method, params) => { sent.push([method, params]); return true; } });
    await app.machineLifecycle("reset", { id: "v", background: true });
    expect(sent[1]).toEqual(["MachinesComponentRpc.reset", { id: "v", background: true, scope: "user" }]);
  });
});
