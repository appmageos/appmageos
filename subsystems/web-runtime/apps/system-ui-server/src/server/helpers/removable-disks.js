// USB sticks, memory cards and external disks as this session sees them (removable-media.md). Read with lsblk, which needs no
// rights; what may really be touched is decided by Root1 (appmage_dbus_server/removable_media.py), never here.
import { execFile } from "node:child_process";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

export const MEDIA_ROOT = "/run/media/appmage";
const COLUMNS = "NAME,TYPE,FSTYPE,LABEL,UUID,SIZE,MODEL,RM,HOTPLUG,TRAN,RO,MOUNTPOINTS,DISK-SEQ,PARTTYPE";
const START_PARTITION = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"; // the small start partition of a bootable stick
const text = (value, max = 80) => String(value ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);
const mounts = item => (item.mountpoints || []).filter(Boolean);
const under = item => (item.children || []).flatMap(child => [child, ...under(child)]);

/** lsblk's answer → [{ id, name, sizeBytes, volumes: [{ id, uuid, name, sizeBytes, fileSystem, path, otherAccount }] }]. */
export function removableDisks(listing, uid) {
  const mine = `${MEDIA_ROOT}/${uid}/`;
  const disks = [];
  for (const disk of listing?.blockdevices || []) {
    const sequence = Number(disk["disk-seq"]);
    const external = disk.tran === "usb" || disk.rm || (disk.hotplug && /^mmcblk\d+$/u.test(disk.name));
    if (disk.type !== "disk" || !external || !(Number(disk.size) > 0) || !(sequence > 0)) continue;
    const all = [disk, ...under(disk)];
    // Something the system runs from, or that is unlocked or joined into something larger: not a stick to offer.
    if (all.some(item => mounts(item).some(place => !place.startsWith(`${MEDIA_ROOT}/`))) || under(disk).some(item => item.type !== "part")) continue;
    const parts = (disk.children || []).filter(part => part.fstype && String(part.parttype).toLowerCase() !== START_PARTITION);
    const found = parts.length ? parts : [disk];
    const model = text(disk.model) || null;
    disks.push({
      id: `${disk.name}:${sequence}`, name: text(found.find(part => part.label)?.label) || model, sizeBytes: Number(disk.size),
      volumes: found.map(part => {
        const places = mounts(part);
        const path = places.find(place => place.startsWith(mine)) || null;
        return { id: `${part.name}:${sequence}`, uuid: part.uuid || null, name: text(part.label) || model, sizeBytes: Number(part.size) || 0,
          fileSystem: part.fstype || null, path, readOnly: Boolean(part.ro), otherAccount: !path && places.length > 0 };
      })
    });
  }
  return disks;
}

export function readRemovableDisks(uid, { run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    run("lsblk", ["--json", "--bytes", "--output", COLUMNS], { env: childEnvironment(), timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(removableDisks(JSON.parse(stdout), uid)); } catch (failure) { reject(failure); }
    });
  });
}

/** Writes out everything this account's programs wrote to one file system. Takes as long as the stick needs. */
export function flushFileSystem(path, { run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    run("sync", ["--file-system", path], { env: childEnvironment(), timeout: 6 * 60 * 60_000 }, error => error ? reject(Object.assign(new Error("The disk did not take the last data"), { code: "WRITE_FAILED" })) : resolve());
  });
}
