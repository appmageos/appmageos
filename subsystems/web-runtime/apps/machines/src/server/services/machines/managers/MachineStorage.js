import { Logger, freeSpaceAt, lowSpaceThreshold } from "@appmage/app-sdk/server";
import { formatSizeBytes, parseSizeString } from "../types/MachinesTypes.js";

const GIB = 1024 ** 3;
const POOL = "default";
/** The pool's file and the downloaded images are both here. */
const ENGINE_FOLDER = "/var/lib/incus";
/**
 * An image arrives compressed and is unpacked in the pool. Twice its size is an estimate on the low side, so it stops a
 * download that has no chance and lets a doubtful one try.
 */
const UNPACKED = 2;

const refusal = (code, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });
const POOL_FULL = "There is no space left in the storage for virtual machines for this image. Make the storage larger under Images, or delete a machine or an image you don't need.";
const DISK_FULL = "This computer doesn't have enough free space for this image. Delete something you don't need, then try again.";
const UNREADABLE = "The storage for virtual machines can't be read. Check that your account may manage machines, then try again.";

/**
 * MachineStorage: the space virtual machines and system containers share, on this computer's disk.
 *
 * The pool is one file that takes room on the disk only as it fills. Its size is therefore a promise: it may never be more than
 * the disk could give if the pool were full, less the space this computer keeps free for itself (docs/usage.md, "Storage").
 */
export class MachineStorage {
  constructor({ incusProvider, eventBus, space = freeSpaceAt, folder = ENGINE_FOLDER }) {
    this.incusProvider = incusProvider;
    this.eventBus = eventBus;
    this.space = space;
    this.folder = folder;
    this._growing = false;
    this.log = Logger.getLogger("machines-storage");
  }

  /** Sizes in bytes: `sizeBytes` is the size the pool was given, `totalBytes` what its file system has now. `canGrow` false comes with `reason`: "not-growable" (a pool made by hand on its own disk) or "disk-full". */
  async read() {
    let pool, used;
    try {
      [pool, used] = await Promise.all([this.incusProvider.getStoragePool(POOL), this.incusProvider.getStoragePoolResources(POOL)]);
    } catch (error) {
      this.log.warn("The storage pool could not be read", { error: error.message });
      throw refusal("STORAGE_UNREADABLE", UNREADABLE, error);
    }
    const total = Number(used?.space?.total) || 0;
    if (!total) throw refusal("STORAGE_UNREADABLE", UNREADABLE);
    const usedBytes = Number(used.space.used) || 0;
    const sizeBytes = parseSizeString(pool.config?.size) || total;
    const inFile = /\/disks\/[^/]+\.img$/u.test(pool.config?.source || "");
    const disk = await this.space(this.folder, { nearestExisting: true });
    const spare = disk.availableBytes - (disk.thresholdBytes ?? lowSpaceThreshold(disk.totalBytes));
    // Counted from what the pool holds, not from what its file takes: the file can only be larger, so this never promises too much.
    const maxSizeBytes = inFile ? Math.max(sizeBytes, Math.floor((usedBytes + spare) / GIB) * GIB) : sizeBytes;
    const canGrow = inFile && maxSizeBytes >= sizeBytes + GIB;
    return {
      pool: POOL, driver: pool.driver, sizeBytes, totalBytes: total, usedBytes, freeBytes: Math.max(0, sizeBytes - usedBytes),
      maxSizeBytes, canGrow, ...(canGrow ? {} : { reason: inFile ? "disk-full" : "not-growable" }),
      diskFreeBytes: disk.availableBytes
    };
  }

  /** Make the pool SIZE ("40GiB") large. Machines keep running. It can't be made smaller again. */
  async grow(size) {
    const wanted = parseSizeString(size);
    if (!wanted) throw refusal("INVALID_SIZE", "Give the new size in GiB, for example 40GiB.");
    if (this._growing) throw refusal("STORAGE_BUSY", "The storage is being made larger already. Wait until that is done.");
    this._growing = true;
    try {
      const before = await this.read();
      if (before.reason === "not-growable") throw refusal("STORAGE_NOT_GROWABLE", "This storage was set up on its own disk, so Machines can't make it larger.");
      if (wanted <= before.sizeBytes) throw refusal("STORAGE_ONLY_GROWS", "The storage can only be made larger. Choose more than its size now.");
      if (wanted > before.maxSizeBytes) throw refusal("STORAGE_TOO_LARGE", "This computer's disk can't spare that much. Choose a smaller size, or delete something you don't need.");
      try {
        await this.incusProvider.growStoragePool(POOL, formatSizeBytes(wanted));
      } catch (error) {
        this.log.error("The storage pool could not be made larger", { error: error.message });
        throw refusal("STORAGE_GROW_FAILED", "The storage could not be made larger. Nothing in it was changed. Try again.", error);
      }
      const after = await this.read();
      // The engine's word is not enough: the setting has to be the new one, and the file system in the pool larger than it was.
      if (after.sizeBytes < wanted || after.totalBytes <= before.totalBytes) throw refusal("STORAGE_GROW_FAILED", "The storage could not be made larger. Nothing in it was changed. Try again.");
      this.log.info("The storage pool was made larger", { from: before.sizeBytes, to: after.sizeBytes });
      this.eventBus?.publish("image.storage", { source: "machines", payload: { sizeBytes: after.sizeBytes } });
      return after;
    } finally { this._growing = false; }
  }

  /**
   * Refuses a download that can't fit, before it starts. MAKES: a machine is made from it now, so it is unpacked in the pool too.
   * An image that is here already, one of unknown size and storage that can't be read are never refused.
   */
  async assertFits(source, { vm, makes }) {
    let imageBytes, storage;
    try {
      const from = await this.incusProvider.resolveImageSource(source);
      if (from.mode !== "pull") return;
      imageBytes = await this.incusProvider.remoteImageSize(from, { vm });
      if (!imageBytes) return;
      storage = await this.read();
    } catch (error) {
      this.log.debug("The space for an image could not be checked", { error: error.message });
      return;
    }
    const unpacked = makes ? imageBytes * UNPACKED : 0;
    // The pool's file may own part of that room already, which can't be seen from here. Counted in full all the same: a disk that
    // fills up under the pool breaks every machine in it, and a refusal only asks for free space.
    if (storage.diskFreeBytes < imageBytes + unpacked) throw refusal("DISK_FULL", DISK_FULL);
    if (storage.freeBytes < unpacked) throw refusal("POOL_FULL", POOL_FULL);
  }
}
