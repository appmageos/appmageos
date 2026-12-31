import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Logger, assertAvailable, available } from "@appmage/app-sdk/server";
import { machineFeatures } from "@appmage/app-sdk/compute";
import { usbDiskInUse } from "./HostUsbUse.js";
import { formatSizeBytes, parseSizeString } from "../types/MachinesTypes.js";

/** An error whose sentence is a translation key: the window shows it as it is, in the person's language. */
const refusal = (code, message) => Object.assign(new Error(message), { code });

const RUNNING = ["running", "paused"];
const USB = "feature:machineUsb";   // the availability resolver's name for USB devices in a virtual machine
const ISO_DEVICE = "install_media";   // the name IncusProvider.createInstance gives the installer disc

/** The disk an instance starts from: [device name, its settings]. It may come from a profile, so the expanded devices are read. */
export function rootDisk(instance) {
  return Object.entries(instance?.expanded_devices || instance?.devices || {}).find(([, device]) => device.type === "disk" && device.path === "/") || null;
}

/** What somebody put into a machine: installer discs, shared folders and USB devices. Its own parts (disk, network, TPM) are not listed. */
export function removableDevices(instance) {
  const list = [];
  for (const [device, spec] of Object.entries(instance?.devices || {})) {
    if (spec.type === "usb" && spec.vendorid && spec.productid) list.push({ device, kind: "usb", usb: `${spec.vendorid}:${spec.productid}`.toLowerCase() });
    else if (spec.type === "disk" && spec.path !== "/" && String(spec.source || "").startsWith("/")) {
      if (spec.path) list.push({ device, kind: "folder", path: spec.source, guestPath: spec.path, readOnly: spec.readonly === "true" });
      else list.push({ device, kind: "iso", path: spec.source, startsFrom: Number(spec["boot.priority"] || 0) > 1 });
    }
  }
  return list;
}

/**
 * ComponentDevices — what is put into and taken out of a VM or system container after it was made, and its disk's size.
 * The engine is asked what is there; the record follows it, so a reset makes the machine with the same folders and devices.
 */
export class ComponentDevices {
  constructor({ componentManager, availability = {} }) {
    this.manager = componentManager;
    this.availability = availability;   // the resolver's facts (tests give their own)
    this.log = Logger.getLogger("machines-component-devices");
    this.hostPlaces = {};   // where /sys, /proc and /dev are (tests give their own)
  }

  async list(id, scope, uid) {
    return this._listed(await this._machine(id, scope, uid));
  }

  async _listed(comp) {
    const instance = await this._instance(comp);
    const vm = comp.runtimeType === "incus-vm";
    const usb = vm ? await available(USB, this.availability) : null;
    return {
      id: comp.id,
      running: this._runs(instance),
      can: vm ? ["iso", "folder", "usb"] : ["usb"],
      unavailable: usb?.available === false ? { usb: usb.words } : {},   // what can't be connected here, and why
      disk: this._diskOf(comp, instance),
      devices: removableDevices(instance)
    };
  }

  /** Put an installer disc in the drive; one that is in it is taken out. START_FROM: the machine starts from it, not from its disk. */
  insertIso(id, { path: file, startFrom = false }, scope, uid) {
    return this._change(id, scope, uid, async (comp, devices) => {
      this._onlyVm(comp);
      const source = await this._own(file, "This installer file (ISO) can't be read. Choose another one.");
      if (!source.info.isFile() || !/\.iso$/iu.test(source.path)) throw refusal("NOT_AN_ISO", "Choose an installer file whose name ends in .iso.");
      const inside = devices.find(item => item.kind === "iso");
      await this._engine(comp, provider => provider.attachDevice(comp.runtimeName, inside?.device || ISO_DEVICE, { type: "disk", source: source.path, ...(startFrom ? { "boot.priority": "10" } : {}) }));
    });
  }

  shareFolder(id, { path: folder, guestPath, readOnly = true }, scope, uid) {
    return this._change(id, scope, uid, async (comp, devices, names) => {
      this._onlyVm(comp);
      const inside = path.posix.normalize(String(guestPath || "")).replace(/(.)\/+$/u, "$1");
      if (!inside.startsWith("/") || inside === "/") throw refusal("GUEST_PATH", "Give the place in the machine as a full path, such as /mnt/projects.");
      if (devices.some(item => item.guestPath === inside)) throw refusal("GUEST_PATH", "Another folder is already at this place in the machine. Choose another one.");
      const source = await this._own(folder, "This folder can't be read. Choose another one.");
      await this._assertOwnFolder(source);
      await this._engine(comp, provider => provider.attachDevice(comp.runtimeName, this._free(names, "mount"), { type: "disk", source: source.path, path: inside, readonly: readOnly ? "true" : "false" }));
      return { mounts: [...(comp.mounts || []), { host: source.path, container: inside, readOnly }] };
    });
  }

  connectUsb(id, { usb }, scope, uid) {
    return this._change(id, scope, uid, async (comp, devices, names) => {
      if (comp.runtimeType === "incus-vm") await assertAvailable(USB, this.availability);
      const wanted = String(usb).toLowerCase();
      if (devices.some(item => item.usb === wanted)) throw refusal("USB_CONNECTED", "This USB device is already connected to the machine.");
      await this.assertUsbFree([wanted]);
      const [vendorId, productId] = wanted.split(":");
      await this._engine(comp, provider => provider.attachDevice(comp.runtimeName, this._free(names, "usb"), { type: "usb", vendorid: vendorId, productid: productId }));
      return { usbDevices: [...(comp.usbDevices || []), { vendorId, productId }] };
    });
  }

  /** Eject an installer disc, stop sharing a folder or give a USB device back. The file, folder or device itself is not touched. */
  remove(id, { device }, scope, uid) {
    return this._change(id, scope, uid, async (comp, devices) => {
      const found = devices.find(item => item.device === device);
      if (!found) throw refusal("DEVICE_NOT_FOUND", "This is not connected to the machine any more.");
      await this._engine(comp, provider => provider.detachDevice(comp.runtimeName, device));
      if (found.kind === "folder") return { mounts: (comp.mounts || []).filter(item => item.container !== found.guestPath) };
      if (found.kind === "usb") return { usbDevices: (comp.usbDevices || []).filter(item => `${item.vendorId}:${item.productId}`.toLowerCase() !== found.usb) };
      return null;
    });
  }

  /** Refuse USB devices that hold a disk this computer is using. What can't be found out counts as used. */
  async assertUsbFree(ids) {
    if (!ids.length) return;
    let used;
    try { used = await usbDiskInUse(ids, this.hostPlaces); } catch (error) {
      this.log.warn("Whether a USB device is in use could not be read", { code: error.code, error: error.message });
      throw refusal("USB_UNKNOWN", "It could not be found out whether this computer is using the USB device, so it was not connected. Try again.");
    }
    if (used) throw refusal("USB_IN_USE", "This computer is using this USB disk, so a machine can't have it. Eject it first, then try again.");
  }

  /**
   * The folders of a machine that is to be made, at their real places. One that is there must be the person's own; one that isn't
   * is made with the machine.
   */
  async ownFolders(mounts) {
    return Promise.all(mounts.map(async mount => {
      const real = await realpath(mount.host).catch(error => { if (error.code === "ENOENT") return null; throw refusal("NOT_READABLE", "This folder can't be read. Choose another one."); });
      if (!real) return mount;
      await this._assertOwnFolder({ path: real, info: await stat(real) });
      return { ...mount, host: real };
    }));
  }

  /** What a machine is to be given is in this image. Refused before it is made or started: the engine would fail with words nobody can use. */
  assertParts(spec) {
    return assertAvailable(machineFeatures(spec).map(name => `feature:${name}`), this.availability);
  }

  /** Before a machine starts or is made again: its parts are in this image, its folders are there, and none of its USB disks is in use here meanwhile. */
  async assertReady(comp) {
    await this.assertParts(comp);
    for (const mount of comp.mounts || []) {
      if (!await stat(mount.host).catch(() => null)) throw refusal("FOLDER_GONE", "A folder that this machine shares is gone. Make the folder again or stop sharing it, then try again.");
    }
    await this.assertUsbFree((comp.usbDevices || []).map(item => `${item.vendorId}:${item.productId}`));
  }

  /** The engine runs as root: what isn't the person's own here must not become readable or changeable from inside a machine. */
  async _assertOwnFolder({ path: folder, info }) {
    const mine = info.isDirectory() && info.uid === process.getuid() && await access(folder, constants.R_OK | constants.W_OK).then(() => true, () => false);
    if (!mine) throw refusal("FOLDER_NOT_YOURS", "Only a folder of your own that you may change can be shared.");
  }

  /** The new size of a machine's disk, checked against the engine: a disk only grows. Making one smaller would cut off what is in it. */
  async largerDisk(comp, wanted) {
    if (!["incus-vm", "incus-container"].includes(comp.runtimeType)) throw refusal("NO_OWN_DISK", "An app container has no disk of its own to enlarge.");
    const sizeBytes = wanted.sizeBytes || parseSizeString(wanted.sizeString);
    if (!sizeBytes) throw refusal("DISK_SIZE", "Give the size of the disk as a number and a unit, such as 40GiB.");
    const now = this._diskOf(comp, await this._instance(comp));
    if (!now.sizeBytes) throw refusal("DISK_UNLIMITED", "This machine's disk has no size limit, so it doesn't need to be enlarged.");
    if (sizeBytes < now.sizeBytes) throw refusal("DISK_SMALLER", "A disk can only be made larger. Making it smaller would lose what is in it.");
    return sizeBytes === now.sizeBytes ? null : { sizeBytes, sizeString: formatSizeBytes(sizeBytes) };
  }

  /** Make the disk larger. { atNextStart }: the engine does it when the machine starts the next time. */
  async growDisk(comp, disk) {
    let atNextStart = false;
    await this._engine(comp, async provider => {
      const [device, spec] = rootDisk(await provider.getInstance(comp.runtimeName));
      await provider.attachDevice(comp.runtimeName, device, { ...spec, size: disk.sizeString });
      atNextStart = (await provider.getInstance(comp.runtimeName)).config?.[`volatile.${device}.apply_quota`] === "true";
    });
    return { atNextStart };
  }

  _diskOf(comp, instance) {
    const [device, spec] = rootDisk(instance) || [];
    if (!device) return { sizeBytes: null, atNextStart: false };
    // Without a size a VM's disk has the engine's 10 GiB; a container may then use all the space there is.
    const sizeBytes = parseSizeString(spec.size) || (comp.runtimeType === "incus-vm" ? 10 * 1024 ** 3 : null);
    return { sizeBytes, atNextStart: instance.config?.[`volatile.${device}.apply_quota`] === "true" };
  }

  async _machine(id, scope, uid) {
    const comp = await this.manager.settledComponent(id, scope, uid);
    if (comp.runtimeType !== "incus-vm" && comp.runtimeType !== "incus-container") throw refusal("NOT_SUPPORTED", "Nothing can be connected to an app container after it was made.");
    return comp;
  }

  _instance(comp) { return this.manager.incusProvider.getInstance(comp.runtimeName); }

  _runs(instance) { return ["Running", "Frozen"].includes(instance?.status); }

  _onlyVm(comp) { if (comp.runtimeType !== "incus-vm") throw refusal("NOT_SUPPORTED", "Only a virtual machine can use installer discs and shared folders."); }

  _free(names, prefix) {
    for (let i = 0; ; i += 1) if (!names.has(`${prefix}_${i}`)) return `${prefix}_${i}`;
  }

  /** The real place of a file or folder that the person themselves can read. */
  async _own(file, message) {
    try {
      const real = await realpath(file);
      await access(real, constants.R_OK);
      return { path: real, info: await stat(real) };
    } catch (error) {
      this.log.debug("A chosen file could not be read", { code: error.code });
      throw refusal("NOT_READABLE", message);
    }
  }

  /** The engine's own message is for the log; the person learns what to do. */
  async _engine(comp, work) {
    const provider = this.manager.incusProvider;
    try { await work(provider); } catch (error) {
      this.log.warn(`The engine refused a device change of '${comp.runtimeName}'`, { error: error.message });
      const runs = RUNNING.includes(this.manager.stateStore.getComponent(comp.id)?.live?.health);
      throw runs
        ? refusal("STOP_FIRST", "This could not be changed while the machine is running. Stop it, then try again.")
        : refusal("ENGINE_REFUSED", "This could not be changed. Nothing in the machine was touched. Try again.");
    }
  }

  async _change(id, scope, uid, work) {
    await this._machine(id, scope, uid);   // one that is being made or reset says so at once
    return this.manager.inTurn(id, async () => {
      const comp = await this._machine(id, scope, uid);
      const instance = await this._instance(comp);
      const record = await work(comp, removableDevices(instance), new Set(Object.keys(instance.expanded_devices || instance.devices || {})));
      if (record) await this.manager.saveIntent(id, record, scope, uid);
      this.manager.announce(comp);
      return this._listed(comp);
    });
  }
}
