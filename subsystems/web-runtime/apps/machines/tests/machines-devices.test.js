// After a VM was made nothing could be put into it or taken out, and its disk could not grow: a new size was stored and
// shown, and the engine never heard of it. docs/usage.md, "Discs, folders and USB devices" and "Hardware and allocations".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { chmod, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { storedHardware } from "../src/server/rpc/MachinesComponentRpc.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { fakeUsbHost } from "./helpers/fake-usb-host.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const GIB = 1024 ** 3;

describe("what is put into a machine after it was made", () => {
  let dir, home, usb, incus, service, components, devices, env, wl;
  const make = (spec = {}) => components.createComponent({ environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", source: { type: "none" }, hardware: { disk: { sizeBytes: 20 * GIB, sizeString: "20GiB" } }, ...spec });
  const inside = (comp) => incus.instances.get(comp.runtimeName);
  const code = (promise) => promise.then(() => "done", error => error.code);

  beforeEach(async () => {
    dir = path.join(await realpath(os.tmpdir()), `machines-devices-${crypto.randomUUID()}`);
    home = path.join(dir, "home");
    await mkdir(path.join(home, "projects"), { recursive: true });
    await writeFile(path.join(home, "a.iso"), "a"); await writeFile(path.join(home, "b.ISO"), "b"); await writeFile(path.join(home, "notes.txt"), "n");
    incus = await fakeIncus();
    service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: path.join(dir, "data"), loginMarker: path.join(dir, "login"), incus: { socketPath: incus.socketPath } });
    service.podmanProvider.listInstances = async () => [];
    components = service.componentManager;
    devices = components.devices;
    usb = await fakeUsbHost(path.join(dir, "host"));
    devices.hostPlaces = usb.places;
    env = await service.environmentManager.createEnvironment({ name: "Lab" });
    wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  test("a disc is inserted, replaced and ejected, and the machine's own parts stay", async () => {
    const comp = await make();
    const parts = Object.keys(inside(comp).devices);
    let now = await devices.insertIso(comp.id, { path: path.join(home, "a.iso"), startFrom: true });
    expect(now.devices).toEqual([{ device: "install_media", kind: "iso", path: path.join(home, "a.iso"), startsFrom: true }]);
    now = await devices.insertIso(comp.id, { path: path.join(home, "b.ISO") });
    expect(now.devices).toEqual([{ device: "install_media", kind: "iso", path: path.join(home, "b.ISO"), startsFrom: false }]);
    now = await devices.remove(comp.id, { device: "install_media" });
    expect(now.devices).toEqual([]);
    expect(Object.keys(inside(comp).devices)).toEqual(parts);
  });

  test("only an installer disc that can be read is taken", async () => {
    const comp = await make();
    expect(await code(devices.insertIso(comp.id, { path: path.join(home, "notes.txt") }))).toBe("NOT_AN_ISO");
    expect(await code(devices.insertIso(comp.id, { path: path.join(home, "gone.iso") }))).toBe("NOT_READABLE");
    expect(inside(comp).devices.install_media).toBeUndefined();
  });

  test("folders and USB devices are added and taken away, and a reset makes the machine with them", async () => {
    const comp = await make();
    await Promise.all([
      devices.shareFolder(comp.id, { path: path.join(home, "projects"), guestPath: "/mnt/projects/", readOnly: true }),
      devices.connectUsb(comp.id, { usb: "046D:C52B" }),
      devices.connectUsb(comp.id, { usb: "1050:0407" })
    ]);
    const { devices: list } = await devices.list(comp.id);
    expect(list.map(({ kind, usb, guestPath, readOnly }) => ({ kind, usb, guestPath, readOnly }))).toEqual([
      { kind: "folder", guestPath: "/mnt/projects", readOnly: true, usb: undefined }, { kind: "usb", usb: "046d:c52b", guestPath: undefined, readOnly: undefined }, { kind: "usb", usb: "1050:0407", guestPath: undefined, readOnly: undefined }]);
    await devices.remove(comp.id, { device: list[1].device });
    await components.resetComponent(comp.id);
    expect((await devices.list(comp.id)).devices.map(item => item.usb || item.guestPath).sort()).toEqual(["/mnt/projects", "1050:0407"]);
  });

  test("the same place or device twice, and the machine's own parts, are refused", async () => {
    const comp = await make();
    const share = { path: path.join(home, "projects"), guestPath: "/mnt/projects" };
    await devices.shareFolder(comp.id, share);
    expect(await code(devices.shareFolder(comp.id, share))).toBe("GUEST_PATH");
    expect(await code(devices.shareFolder(comp.id, { ...share, guestPath: "/mnt/.." }))).toBe("GUEST_PATH");
    await devices.connectUsb(comp.id, { usb: "046d:c52b" });
    expect(await code(devices.connectUsb(comp.id, { usb: "046D:C52B" }))).toBe("USB_CONNECTED");
    for (const device of Object.keys(inside(comp).devices).filter(name => !/^(mount|usb)_/u.test(name))) expect(await code(devices.remove(comp.id, { device }))).toBe("DEVICE_NOT_FOUND");
  });

  test("a folder that the person may not change is not shared, also not through a link", async () => {
    const comp = await make();
    const locked = path.join(home, "locked");
    await mkdir(locked); await chmod(locked, 0o500); await symlink(locked, path.join(home, "link"));
    if (process.getuid() !== 0) expect(await code(devices.shareFolder(comp.id, { path: path.join(home, "link"), guestPath: "/mnt/x" }))).toBe("FOLDER_NOT_YOURS");
    expect(await code(devices.shareFolder(comp.id, { path: path.join(home, "notes.txt"), guestPath: "/mnt/x" }))).toBe("FOLDER_NOT_YOURS");
    await chmod(locked, 0o700);
  });

  test("only a folder of the person's own is shared, not one that everybody may write to", async () => {
    const comp = await make();
    // The folder may be written to, but another account made it. (The test's own account may be root, so that is played.)
    const open = path.join(home, "projects"), { getuid } = process;
    process.getuid = () => getuid.call(process) + 1;
    try {
      expect(await code(devices.shareFolder(comp.id, { path: open, guestPath: "/mnt/t" }))).toBe("FOLDER_NOT_YOURS");
      expect(await code(make({ name: "two", mounts: [{ host: open, container: "/mnt/t" }] }))).toBe("FOLDER_NOT_YOURS");
    } finally { process.getuid = getuid; }
  });

  test("a folder is shared for reading only, unless changing it was chosen", async () => {
    const comp = await make();
    const { devices: [only] } = await devices.shareFolder(comp.id, { path: path.join(home, "projects"), guestPath: "/mnt/a" });
    expect(only.readOnly).toBe(true);
    const { devices: both } = await devices.shareFolder(comp.id, { path: path.join(home, "projects"), guestPath: "/mnt/b", readOnly: false });
    expect(both.map(item => item.readOnly)).toEqual([true, false]);
  });

  test("a USB disk that this computer uses is not given to a machine; one that is ejected is", async () => {
    const comp = await make();
    await usb.disk("0951:1666", "sdb");
    const tries = async (id) => [await code(devices.connectUsb(comp.id, { usb: id })), await code(make({ name: "two", usbDevices: [{ vendorId: id.slice(0, 4), productId: id.slice(5) }] }))];
    const refused = ["USB_IN_USE", "USB_IN_USE"];
    await usb.mount("/dev/sdb1", "8:17"); expect(await tries("0951:1666")).toEqual(refused);
    await usb.mount("/dev/sdb1", "0:44"); expect(await tries("0951:1666")).toEqual(refused);   // btrfs: a number of its own
    await usb.mount(); await usb.swap("/dev/sdb1"); expect(await tries("0951:1666")).toEqual(refused);
    await usb.swap(); await usb.hold("sdb1", "dm-0"); expect(await tries("0951:1666")).toEqual(refused);   // encryption, LVM or the verified system
    expect(inside(comp).devices.usb_0).toBeUndefined();
    await usb.release("sdb1", "dm-0"); expect(await tries("0951:1666")).toEqual(["done", "done"]);
    // Mounted here again since the machine stopped: it must not lose it at the next start either.
    await usb.mount("/dev/sdb1", "8:17");
    expect(await code(components.startComponent(comp.id))).toBe("USB_IN_USE");
    expect(await code(components.resetComponent(comp.id))).toBe("USB_IN_USE");
  });

  test("another disk in use doesn't matter, and what can't be found out is refused", async () => {
    const comp = await make();
    await usb.disk("0951:1666", "sdb"); await usb.disk("1050:0407", null);
    await usb.mount("/dev/nvme0n1p2", "259:2");
    expect(await code(devices.connectUsb(comp.id, { usb: "1050:0407" }))).toBe("done");
    await rm(path.join(usb.places.proc, "self/mountinfo"));
    expect(await code(devices.connectUsb(comp.id, { usb: "0951:1666" }))).toBe("USB_UNKNOWN");
  });

  test("a folder taken out while the disk grows stays out of the record, and so do other settings that change meanwhile", async () => {
    const comp = await make();
    const { devices: [shared] } = await devices.shareFolder(comp.id, { path: path.join(home, "projects"), guestPath: "/mnt/p" });
    const grow = devices.growDisk.bind(devices);
    let reached, free;
    const there = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { free = resolve; });
    devices.growDisk = async (...args) => { reached(); await gate; return grow(...args); };
    const growing = components.updateComponentHardware(comp.id, storedHardware({ diskGb: 40 }));
    await there;
    await components.updateComponentLifecycle(comp.id, { bootPriority: 7 });
    const removing = devices.remove(comp.id, { device: shared.device });
    await new Promise(resolve => setTimeout(resolve, 100));
    free(); await growing; await removing;
    const record = await service.metadataStore.getComponent(comp.id, "user");
    expect(record).toMatchObject({ mounts: [], hardware: { disk: { sizeBytes: 40 * GIB } }, lifecyclePolicy: { bootPriority: 7 } });
  });

  test("a device that is being connected when a reset begins is in the machine that comes out of it", async () => {
    const comp = await make();
    const attach = service.incusProvider.attachDevice.bind(service.incusProvider);
    let reached, free;
    const there = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { free = resolve; });
    service.incusProvider.attachDevice = async (...args) => { reached(); await gate; return attach(...args); };
    const connecting = devices.connectUsb(comp.id, { usb: "1050:0407" });
    await there;
    const resetting = components.resetComponent(comp.id);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await code(devices.connectUsb(comp.id, { usb: "046d:c52b" }))).toBe("COMPONENT_BUSY");
    free(); await connecting; await resetting;
    expect((await devices.list(comp.id)).devices.map(item => item.usb)).toEqual(["1050:0407"]);
  });

  test("a shared folder that is gone is said before a start or reset, and not made again empty", async () => {
    const comp = await make();
    const folder = path.join(home, "projects");
    await devices.shareFolder(comp.id, { path: folder, guestPath: "/mnt/p" });
    await rm(folder, { recursive: true });
    const before = inside(comp);
    expect([await code(components.startComponent(comp.id)), await code(components.resetComponent(comp.id))]).toEqual(["FOLDER_GONE", "FOLDER_GONE"]);
    expect(inside(comp)).toBe(before);
    expect(await stat(folder).catch(() => null)).toBe(null);
    await devices.remove(comp.id, { device: "mount_0" });
    expect(await code(components.resetComponent(comp.id))).toBe("done");
  });

  test("a restart checks folders and USB disks like a start, before anything is stopped", async () => {
    const folder = path.join(home, "shared");
    await mkdir(folder);
    const comp = await make();
    await devices.shareFolder(comp.id, { path: folder, guestPath: "/mnt/shared" });
    await components.startComponent(comp.id);
    await rm(folder, { recursive: true });
    expect(await code(components.restartComponent(comp.id))).toBe("FOLDER_GONE");
    expect(await code(service.workloadManager.restartWorkload(wl.id))).toBe("FOLDER_GONE");
    expect(inside(comp).status).toBe("Running");
    expect(service.stateStore.getComponent(comp.id).live.health).toBe("running");
    await mkdir(folder);
    expect(await code(components.restartComponent(comp.id))).toBe("done");
  });

  test("a folder is only read unless changing it was chosen, however the machine is made; one that exists keeps what it has", async () => {
    const mount = { host: path.join(home, "projects"), container: "/mnt/projects" };
    const [open, chosen] = [await make({ mounts: [mount] }), await make({ name: "two", mounts: [{ ...mount, readOnly: false }] })];
    expect([open, chosen].map(comp => inside(comp).devices.mount_0.readonly)).toEqual(["true", "false"]);
    expect((await components.getComponent(chosen.id)).mounts[0].readOnly).toBe(false);
    await components.resetComponent(chosen.id);
    expect(inside(chosen).devices.mount_0.readonly).toBe("false");
  });

  test("a refused change is said in words, without the engine's message, and is not recorded", async () => {
    const comp = await make();
    await components.startComponent(comp.id);
    incus.refuse.devices = 400;
    const error = await devices.connectUsb(comp.id, { usb: "046d:c52b" }).catch(caught => caught);
    expect(error.code).toBe("STOP_FIRST");
    expect(error.message).not.toMatch(/Incus|1\.0/u);
    expect((await service.metadataStore.getComponent(comp.id, "user")).usbDevices || []).toEqual([]);
  });

  test("a system container takes USB devices only, and an app container nothing", async () => {
    const comp = await make({ name: "box", runtimeType: "incus-container" });
    expect((await devices.list(comp.id)).can).toEqual(["usb"]);
    expect(await code(devices.insertIso(comp.id, { path: path.join(home, "a.iso") }))).toBe("NOT_SUPPORTED");
    expect(await code(devices.shareFolder(comp.id, { path: path.join(home, "projects"), guestPath: "/mnt/x" }))).toBe("NOT_SUPPORTED");
  });

  test("a disk grows in the engine, and a running machine says when the new size counts", async () => {
    const comp = await make();
    const grown = await components.updateComponentHardware(comp.id, storedHardware({ diskGb: 40 }));
    expect(inside(comp).devices.root).toMatchObject({ path: "/", size: "40GiB" });
    expect(grown).toMatchObject({ diskAtNextStart: false, hardware: { disk: { sizeBytes: 40 * GIB } } });
    await components.startComponent(comp.id);
    expect((await components.updateComponentHardware(comp.id, storedHardware({ diskGb: 50 }))).diskAtNextStart).toBe(true);
    expect((await devices.list(comp.id)).disk).toEqual({ sizeBytes: 50 * GIB, atNextStart: true });
  });

  test("a disk never shrinks, and a size the engine refuses is not stored", async () => {
    const comp = await make();
    const stored = async () => (await service.metadataStore.getComponent(comp.id, "user")).hardware.disk.sizeBytes;
    expect(await code(components.updateComponentHardware(comp.id, storedHardware({ diskGb: 10 })))).toBe("DISK_SMALLER");
    incus.refuse.devices = 500;
    expect(await code(components.updateComponentHardware(comp.id, storedHardware({ diskGb: 40 })))).toBe("ENGINE_REFUSED");
    expect(await stored()).toBe(20 * GIB);
    expect(inside(comp).devices.root.size).toBe("20GiB");
  });
});
