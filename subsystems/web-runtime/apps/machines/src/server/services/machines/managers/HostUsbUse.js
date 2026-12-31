import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const text = async (file) => (await readFile(file, "utf8")).trim();
const none = (error) => { if (error.code === "ENOENT") return []; throw error; };

/** The block devices ("sda1") with something mounted, used as swap or part of a mounted btrfs, and the "major:minor" of mounts. */
async function inUse({ sys, proc, dev }) {
  const names = new Set(), numbers = new Set();
  const add = async (source) => { if (source.startsWith("/dev/")) names.add(path.basename(await realpath(path.join(dev, source.slice(5))).catch(() => source))); };
  for (const line of (await readFile(path.join(proc, "self/mountinfo"), "utf8")).split("\n").filter(Boolean)) {
    const [before, after] = line.split(" - ");
    numbers.add(before.split(" ")[2]);
    await add(after.split(" ")[1]);
  }
  for (const line of (await readFile(path.join(proc, "swaps"), "utf8")).split("\n").slice(1)) await add(line.split(/\s/u)[0]);
  for (const id of await readdir(path.join(sys, "fs/btrfs")).catch(none)) for (const name of await readdir(path.join(sys, "fs/btrfs", id, "devices")).catch(none)) names.add(name);
  return { names, numbers };
}

/**
 * Does this computer use a disk of one of these USB devices ("046d:c52b"): mounted, swap, or held by encryption, LVM or RAID
 * (the disk it runs from is all of that)? The engine takes the device away from this computer at once, so what is being written
 * would be lost. Throws when it can't be found out; the caller then refuses.
 */
export async function usbDiskInUse(ids, { sys = "/sys", proc = "/proc", dev = "/dev" } = {}) {
  const wanted = new Set(ids.map(id => id.toLowerCase()));
  const plugged = [];
  for (const entry of await readdir(path.join(sys, "bus/usb/devices"))) {
    if (entry.includes(":")) continue;   // an interface of a device, not a device
    const place = path.join(sys, "bus/usb/devices", entry);
    try {
      if (wanted.has(`${await text(path.join(place, "idVendor"))}:${await text(path.join(place, "idProduct"))}`)) plugged.push(`${await realpath(place)}/`);
    } catch (error) { none(error); }   // pulled out while it was read
  }
  if (!plugged.length) return false;
  const used = await inUse({ sys, proc, dev });
  for (const name of await readdir(path.join(sys, "class/block"))) {
    const block = path.join(sys, "class/block", name);
    try {
      const place = await realpath(block);
      if (!plugged.some(device => place.startsWith(device))) continue;
      if (used.names.has(name) || used.numbers.has(await text(path.join(block, "dev"))) || (await readdir(path.join(block, "holders")).catch(none)).length) return true;
    } catch (error) { none(error); }
  }
  return false;
}
