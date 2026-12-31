// A computer's /sys, /proc and /dev with the USB devices a test plugs in, laid out as Linux does it.
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

export async function fakeUsbHost(root) {
  const places = { sys: path.join(root, "sys"), proc: path.join(root, "proc"), dev: path.join(root, "dev") };
  const devices = path.join(places.sys, "devices");
  const blocks = path.join(places.sys, "class/block");
  for (const dir of [devices, blocks, path.join(places.sys, "bus/usb/devices"), path.join(places.proc, "self"), places.dev]) await mkdir(dir, { recursive: true });
  const SYSTEM = "22 1 253:0 / / ro - erofs /dev/mapper/root ro\n";
  let count = 0;
  const host = {
    places,
    mount: (source, number) => writeFile(path.join(places.proc, "self/mountinfo"), SYSTEM + (source ? `40 22 ${number} / /run/media/me/My\\040Stick rw shared:9 - ext4 ${source} rw\n` : "")),
    swap: (source) => writeFile(path.join(places.proc, "swaps"), `Filename\tType\tSize\tUsed\tPriority\n${source ? `${source}   partition\t1024\t0\t-2\n` : ""}`),
    hold: (name, holder) => mkdir(path.join(blocks, name, "holders", holder), { recursive: true }),
    release: (name, holder) => rm(path.join(blocks, name, "holders", holder), { recursive: true }),
    /** Plug in a device ("0951:1666"); DISK ("sdb") gives it a disk with one partition. */
    async disk(id, disk) {
      const name = `1-${count += 1}`, place = path.join(devices, "usb1", name);
      await mkdir(place, { recursive: true });
      await writeFile(path.join(place, "idVendor"), `${id.slice(0, 4)}\n`); await writeFile(path.join(place, "idProduct"), `${id.slice(5)}\n`);
      await symlink(place, path.join(places.sys, "bus/usb/devices", name));
      for (const [block, number] of disk ? [[disk, "8:16"], [`${disk}1`, "8:17"]] : []) {
        const inside = path.join(place, `${name}:1.0/host6/block`, disk, block === disk ? "" : block);
        await mkdir(path.join(inside, "holders"), { recursive: true });
        await writeFile(path.join(inside, "dev"), `${number}\n`);
        await symlink(inside, path.join(blocks, block));
      }
    }
  };
  await host.mount(); await host.swap();
  return host;
}
