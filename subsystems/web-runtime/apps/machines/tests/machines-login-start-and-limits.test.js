// An environment's policies used to be stored and nothing else: machines set to start by themselves never did, and its
// limits limited nothing. "Detect Host USB" filled in a security key's id when it found nothing. docs/usage.md, "Environment policies".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesEnvironmentPolicyDialog } from "../src/client/components/dialogs/MachinesEnvironmentPolicyDialog.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { formDom } from "./helpers/form-dom.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const GIB = 1024 ** 3;

describe("environment policies", () => {
  let dir, incus, service, env, wl;
  const start = () => new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: dir, loginMarker: path.join(dir, "login"), incus: { socketPath: incus.socketPath } });
  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `machines-policy-${crypto.randomUUID()}`);
    incus = await fakeIncus();
    service = start();
    service.podmanProvider.listInstances = async () => [];
    env = await service.environmentManager.createEnvironment({ name: "Lab" });
    wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  const vm = (name, extra = {}) => service.componentManager.createComponent({ environmentId: env.id, workloadId: wl.id, name, runtimeType: "incus-vm", source: { type: "none" }, hardware: { cpu: { cores: 2 }, memory: { sizeBytes: GIB }, disk: { sizeBytes: 10 * GIB }, gpu: { type: "none" } }, ...extra });
  const policies = (value) => service.environmentManager.updateEnvironmentPolicies(env.id, value);
  const status = (comp) => incus.instances.get(comp.runtimeName).status;

  test("machines start at login, by the environment or by their own setting, and once per login", async () => {
    const shared = await vm("shared"), own = await vm("own"), off = await vm("off");
    await policies({ lifecycle: { autoStart: true } });
    await service.componentManager.updateComponentLifecycle(own.id, { autoStart: true });
    await service.componentManager.updateComponentLifecycle(off.id, { autoStart: false });
    await service._triggerAutoStart();
    expect([shared, own, off].map(status)).toEqual(["Running", "Running", "Stopped"]);
    await service.componentManager.stopComponent(shared.id);
    await service._triggerAutoStart();
    expect(status(shared)).toBe("Stopped");
  });

  test("nothing set: nothing starts", async () => {
    const comp = await vm("plain");
    await service._triggerAutoStart();
    expect(status(comp)).toBe("Stopped");
  });

  test("the limits hold for all machines of the environment together", async () => {
    const first = await vm("one");
    await policies({ quotas: { maxCpuCores: 4, maxMemoryBytes: 8 * GIB, maxDiskBytes: 25 * GIB } });
    await vm("two");
    const made = incus.instances.size;
    await expect(vm("three")).rejects.toMatchObject({ code: "ENVIRONMENT_LIMIT" });
    expect(incus.instances.size).toBe(made);
    await expect(service.componentManager.updateComponentHardware(first.id, { cpu: { cores: 3 } })).rejects.toMatchObject({ code: "ENVIRONMENT_LIMIT" });
    expect((await service.componentManager.getComponent(first.id)).hardware.cpu.cores).toBe(2);
    await policies({ quotas: { maxCpuCores: 1 } });
    expect((await service.componentManager.updateComponentHardware(first.id, { cpu: { cores: 1 } })).hardware.cpu.cores).toBe(1);   // less is always allowed
    expect((await service.environmentManager.getEnvironment(env.id)).policies.quotas.maxDiskBytes).toBe(25 * GIB);   // one limit changed, the others stay
  });

  test("machines asked for at the same moment count each other", async () => {
    await policies({ quotas: { maxCpuCores: 4 } });
    const results = await Promise.allSettled([vm("one"), vm("two"), vm("three")]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(results[2].reason.code).toBe("ENVIRONMENT_LIMIT");
    await policies({ quotas: { maxCpuCores: 5 } });
    const [a, b] = results.map(result => result.value);
    const grown = await Promise.allSettled([a, b].map(comp => service.componentManager.updateComponentHardware(comp.id, { cpu: { cores: 3 } })));
    expect(grown.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  });

  test("3D graphics: a choice that is not allowed is refused, no choice means none", async () => {
    await policies({ quotas: { allowGpuPassthrough: false } });
    await expect(vm("game", { hardware: { gpu: { type: "virgl" } } })).rejects.toMatchObject({ code: "ENVIRONMENT_LIMIT" });
    expect((await vm("plain", { hardware: {} })).hardware.gpu.type).toBe("none");
  });
});

describe("dialogs", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom;
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });
  const plain = (dialog) => { Object.defineProperty(dialog, "t", { configurable: true, value: (text) => text }); return dialog; };

  const open = (inventory) => {
    const created = [];
    const callRpc = async (method) => { if (method !== "SystemRpc.getHardwareInventory") return []; if (!inventory) throw new Error("lsusb: not found"); return { usb: inventory.map(description => ({ description })) }; };
    const dialog = plain(new MachinesCreateVmDialog({ appClient: { callRpc }, container: dom.container, environments: [{ id: "e", name: "Default" }], workloads: [], app: { createComponent: async (spec) => { created.push(spec); } } }));
    dialog.render();
    return { dialog, created, one: (selector) => dom.container.querySelector(selector), all: (selector) => dom.container.querySelectorAll(selector) };
  };

  test("USB: what is plugged in is listed to choose from, and nothing is invented", async () => {
    const ui = open(["Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub", "Bus 001 Device 004: ID 046d:c52b Logitech, Inc. Unifying Receiver", "Bus 001 Device 005: ID 0951:1666 Kingston DataTraveler"]);
    await ui.dialog.findUsbDevices();
    expect(ui.one("#vm-usb").value).toBe("");
    expect(ui.all(".usb-pill").map(pill => pill.dataset.usb)).toEqual(["046d:c52b", "0951:1666"]);
    for (let i = 0; i < 2; i += 1) await ui.all(".usb-pill")[i].fire("click");
    await ui.one(".action-submit").fire("click");
    expect(ui.created[0].usbDevices).toEqual([{ vendorId: "046d", productId: "c52b" }, { vendorId: "0951", productId: "1666" }]);
  });

  test("USB: none found and not readable are said", async () => {
    const texts = () => dom.container.querySelectorAll(".vm-usb-found").map(el => el.text.trim());
    const none = open([]);
    await none.dialog.findUsbDevices();
    expect(texts()).toEqual(["No USB device found. Plug it in, then look again."]);
    expect(none.one("#vm-usb").value).toBe("");
    const failed = open(null);
    await failed.dialog.findUsbDevices();
    expect(texts()).toEqual(["The USB devices could not be read. Try again."]);
    failed.one("#vm-usb").value = "my key";
    await failed.one(".action-submit").fire("click");
    expect(failed.created).toEqual([]);
  });

  test("the policy dialog offers only what has an effect", async () => {
    const saved = [];
    plain(new MachinesEnvironmentPolicyDialog({ container: dom.container, environment: { id: "e", name: "Lab", policies: {} }, app: { updateEnvironmentPolicies: async (...args) => { saved.push(args); } } })).render();
    dom.container.querySelector("#pol-autostart").checked = true;
    await dom.container.querySelector(".action-save-policies").fire("click");
    expect(Object.keys(saved[0][1].lifecycle)).toEqual(["autoStart", "bootPriority", "bootDelaySeconds"]);
    expect(Object.keys(saved[0][1].quotas)).toEqual(["maxCpuCores", "maxMemoryBytes", "maxDiskBytes", "allowGpuPassthrough"]);
  });
});
