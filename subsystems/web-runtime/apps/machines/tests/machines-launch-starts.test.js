// "Launch Virtual Machine" and "Launch Container" used to create the machine only: it stayed stopped until somebody pressed
// Start. A machine asked for with startWhenReady runs once it is made. docs/usage.md, "Usage and safety".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesCreateContainerDialog } from "../src/client/components/dialogs/MachinesCreateContainerDialog.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { formDom } from "./helpers/form-dom.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("a machine that was launched", () => {
  let dir, incus, service, env, wl;
  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `machines-launch-${crypto.randomUUID()}`);
    incus = await fakeIncus();
    service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: dir, loginMarker: path.join(dir, "login"), incus: { socketPath: incus.socketPath } });
    service.podmanProvider.listInstances = async () => [];
    env = await service.environmentManager.createEnvironment({ name: "Lab" });
    wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  const make = (extra) => service.componentManager.createComponent({ environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", source: { type: "none" }, ...extra });
  const health = (comp) => service.stateStore.getComponent(comp.id).live.health;

  test("runs once it is made", async () => {
    const comp = await make({ startWhenReady: true });
    expect(incus.instances.get(comp.runtimeName).status).toBe("Running");
    expect(health(comp)).toBe("running");
    expect(comp.startWhenReady).toBeUndefined();
  });

  test("one that was only created stays stopped", async () => {
    const comp = await make({});
    expect(incus.instances.get(comp.runtimeName).status).toBe("Stopped");
    expect(health(comp)).toBe("stopped");
  });

  test("a first start that fails says so, and the machine and its disk stay", async () => {
    const updates = [];
    service.componentManager.taskRunner = { createTask: () => ({}), updateTask: (_task, update) => updates.push(update), broadcastTasks() {} };
    service.incusProvider.startInstance = async () => { throw new Error("KVM is missing"); };
    const comp = await make({ startWhenReady: true });
    expect(incus.instances.has(comp.runtimeName)).toBe(true);
    expect(health(comp)).toBe("error");
    expect((await service.metadataStore.getComponent(comp.id)).neverMade).toBe(false);
    expect(updates.at(-1).status).toBe("failed");
    expect(updates.at(-1).message).toContain("was created, but it could not be started");
  });
});

for (const [name, Dialog, button, fill] of [
  ["Launch Virtual Machine", MachinesCreateVmDialog, ".action-submit", {}],
  ["Launch Container", MachinesCreateContainerDialog, ".action-submit", { "#cnt-name": "web", "#cnt-image": "docker.io/library/nginx:alpine" }]
]) test(`${name} asks for one that starts`, async () => {
  const { document, container } = formDom();
  const before = globalThis.document, windowBefore = globalThis.window;
  globalThis.document = document; globalThis.window = { appClient: null };
  try {
    let spec;
    const dialog = new Dialog({ container, app: { createComponent: async (value) => { spec = value; } }, environments: [{ id: "e", name: "Lab" }], workloads: [] });
    dialog.t = (text) => text;
    dialog.render();
    for (const [field, value] of Object.entries(fill)) container.querySelector(field).value = value;
    await container.querySelector(button).fire("click");
    expect(spec.start).toBe(true);
  } finally { globalThis.document = before; globalThis.window = windowBefore; }
});
