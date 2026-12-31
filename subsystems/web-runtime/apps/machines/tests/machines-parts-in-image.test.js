// Machines offered a security chip (TPM) and USB devices while the image had neither part: the machine was made, or failed at its
// start with the engine's words. docs/usage.md, "What this computer can give a virtual machine".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { fakeUsbHost } from "./helpers/fake-usb-host.js";
import { formDom } from "./helpers/form-dom.js";

const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
const TPM = "/usr/bin/swtpm", USB = "/usr/lib/qemu/hw-usb-host.so";

describe("a machine is not made or started with a device this image has no part for", () => {
  let dir, root, incus, service, components, env, wl;
  const put = async file => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), ""); };
  const make = spec => components.createComponent({ environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", source: { type: "none" }, hardware: { gpu: { type: "none" } }, ...spec });
  const refused = promise => promise.then(() => null, error => [error.code, error.feature]);

  beforeEach(async () => {
    dir = path.join(await realpath(os.tmpdir()), `machines-parts-${crypto.randomUUID()}`);
    root = path.join(dir, "image");
    await put("/usr/bin/qemu-system-x86_64");
    incus = await fakeIncus();
    service = new MachinesService({ getService: async () => null }, { baseDir: path.join(dir, "data"), loginMarker: path.join(dir, "login"), incus: { socketPath: incus.socketPath }, availability: { root } });
    service.podmanProvider.listInstances = async () => [];
    components = service.componentManager;
    components.devices.hostPlaces = (await fakeUsbHost(path.join(dir, "host"))).places;
    env = await service.environmentManager.createEnvironment({ name: "Lab" });
    wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  test("creating one is refused with the reason, before anything is made", async () => {
    expect(await refused(make({ security: { tpm: true } }))).toEqual(["NOT_AVAILABLE_HERE", "machineTpm"]);
    expect(await refused(make({ security: { secureboot: true } }))).toEqual(["NOT_AVAILABLE_HERE", "machineSecureBoot"]);
    expect(await refused(make({ usbDevices: [{ vendorId: "1050", productId: "0407" }] }))).toEqual(["NOT_AVAILABLE_HERE", "machineUsb"]);
    expect(await refused(make({ hardware: { gpu: { type: "virgl" } } }))).toEqual(["NOT_AVAILABLE_HERE", "machineGraphics"]);
    expect(await refused(make({ hardware: {} }))).toEqual(["NOT_AVAILABLE_HERE", "machineGraphics"]);   // a VM gets 3D graphics when nobody chose
    expect(incus.instances.size).toBe(0);
    expect(await service.metadataStore.listComponents("user")).toEqual([]);
    await put(TPM);
    await make({ security: { tpm: true } });
    expect(incus.instances.size).toBe(1);
  });

  test("one that has the device already is not started without its part", async () => {
    await put(TPM);
    const comp = await make({ security: { tpm: true } });
    await rm(path.join(root, TPM));
    expect(await refused(components.startComponent(comp.id))).toEqual(["NOT_AVAILABLE_HERE", "machineTpm"]);
    expect(incus.instances.get(comp.runtimeName).status).toBe("Stopped");
    await put(TPM);
    await components.startComponent(comp.id);
    expect(incus.instances.get(comp.runtimeName).status).toBe("Running");
  });

  test("a USB device is refused for a virtual machine, the list says why, and a system container needs no part", async () => {
    const vm = await make(), box = await make({ name: "box", runtimeType: "incus-container" });
    expect(await refused(components.devices.connectUsb(vm.id, { usb: "1050:0407" }))).toEqual(["NOT_AVAILABLE_HERE", "machineUsb"]);
    expect((await components.devices.list(vm.id)).unavailable.usb).toContain("can't give USB devices");
    expect((await components.devices.connectUsb(box.id, { usb: "1050:0407" })).unavailable).toEqual({});
    await put(USB);
    expect((await components.devices.connectUsb(vm.id, { usb: "1050:0407" })).devices).toHaveLength(1);
  });
});

describe("the window for a new virtual machine", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, created;
  const no = words => ({ available: false, words });
  const open = async answers => {
    created = [];
    const appClient = { callRpc: async name => (name === "AvailabilityRpc.checkMany" ? { answers } : []) };
    const dialog = new MachinesCreateVmDialog({ appClient, container: dom.container, environments: [{ id: "e1", name: "Default" }], workloads: [{ id: "w1", name: "one", environmentId: "e1" }], app: { appClient, createComponent: async spec => { created.push(spec); } } });
    Object.defineProperty(dialog, "t", { configurable: true, value: text => text });
    dialog.render();
    await settle();
  };
  const one = selector => dom.container.querySelector(selector);
  const off = selector => "disabled" in one(selector).attrs;
  const words = () => dom.container.all().map(el => el.text).join(" ");
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });

  test("switches that can't work are off and say why; the others work", async () => {
    await open({ "feature:machineTpm": no("no chip here"), "feature:machineUsb": no("no USB here"), "feature:machineGraphics": no("no 3D here") });
    for (const id of ["#vm-tpm", "#vm-usb", "#vm-3d", ".action-detect-usb"]) expect(off(id)).toBe(true);
    expect(off("#vm-secureboot")).toBe(false);
    for (const reason of ["no chip here", "no USB here", "no 3D here"]) expect(words()).toContain(reason);
    await one(".action-submit").fire("click");
    expect(created[0]).toMatchObject({ security: { tpm: false }, hardware: { gpu: { type: "none" } }, usbDevices: [] });
  });

  test("a system that needs the chip can't be launched without it", async () => {
    await open({ "feature:machineTpm": no("no chip here") });
    await one("[data-filter='iso']").fire("click");
    await one(".os-catalog-card[data-id='windows']").fire("click");
    expect(off(".action-submit")).toBe(true);
    expect(one("#vm-tpm").checked).toBe(false);
  });

  test("nothing is off when everything is there", async () => {
    await open({ "feature:machineTpm": { available: true } });
    for (const id of ["#vm-tpm", "#vm-secureboot", "#vm-usb", "#vm-3d", ".action-submit"]) expect(off(id)).toBe(false);
  });
});
