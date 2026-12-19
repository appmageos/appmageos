import { DeviceReservations } from "./BoxCapacityClient.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants, open, readFile, stat } from "node:fs/promises";
import { freeSpaceAt } from "@appmage/app-sdk/storage";

// One calculation for preview and execution. Callers supply provider peak deltas,
// never the nominal size of an already allocated guest.
function bytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error("Box resource requirement or capacity is unknown"), { code: "BOX_CAPACITY_UNKNOWN" });
  }
  return value;
}

export function admitBox({ physical, available, minimum, additional, disks, reserved = 0, scopes = [] }) {
  const check = (resource, required, capacity, code) => {
    if (bytes(required) <= bytes(capacity)) return;
    const remedy = { BOX_RAM_LIMIT: "Choose a smaller runtime or raise the session memory limit", BOX_MIN_RAM: "Choose a smaller runtime", BOX_RAM_BUSY: "Close other apps", BOX_DISK_FULL: "Free space" }[code];
    throw Object.assign(new Error(`${remedy}. ${resource} needs ${required} bytes, ${capacity} available.`),
      { code, remedy, resource, required, available: capacity, shortfall: required - capacity, retryable: code !== "BOX_MIN_RAM" });
  };
  check("physical", minimum, physical, "BOX_MIN_RAM");
  check("memory", additional, Math.max(0, bytes(available) - bytes(reserved)), "BOX_RAM_BUSY");
  for (const scope of scopes) {
    check("memory limit", additional, scope.limit, "BOX_RAM_LIMIT");
    check("session memory", additional, Math.max(0, bytes(scope.limit) - bytes(scope.current)
      - bytes(scope.reserved ?? 0)), "BOX_RAM_BUSY");
  }
  const volumes = new Map();
  if (!Array.isArray(disks) || !disks.length) throw Object.assign(new Error("Missing storage plan"), { code: "BOX_CAPACITY_UNKNOWN" });
  for (const disk of disks) {
    if (!disk?.volume) throw Object.assign(new Error("Unknown backing volume"), { code: "BOX_CAPACITY_UNKNOWN" });
    const entry = volumes.get(disk.volume) || { required: 0, available: Infinity, roles: [] };
    entry.required = bytes(entry.required + bytes(disk.required));
    entry.available = Math.min(entry.available, bytes(disk.available));
    entry.roles.push(disk.role);
    volumes.set(disk.volume, entry);
  }
  for (const entry of volumes.values()) check(entry.roles.join(" + "), entry.required, entry.available, "BOX_DISK_FULL");
  return { minimum, additional, volumes: [...volumes.values()] };
}

// One synchronous check and claim in the device service. Repeated checks
// keep the peak for each volume within the same operation.
export class CapacityReservations {
  #context = new AsyncLocalStorage();
  #active = new Set();

  async run(operation) {
    if (this.#active.has(this.#context.getStore())) return operation();
    const claim = { memory: 0, scopes: new Map(), disks: new Map() };
    this.#active.add(claim);
    try { return await this.#context.run(claim, operation); }
    finally { this.#active.delete(claim); }
  }

  check(plan, reserve = true) {
    const own = this.#context.getStore();
    let reserved = 0;
    const held = new Map();
    const scoped = new Map();
    for (const other of this.#active) {
      if (other === own) continue;
      reserved += other.memory;
      for (const [id, size] of other.scopes) scoped.set(id, (scoped.get(id) || 0) + size);
      for (const [volume, size] of other.disks) held.set(volume, (held.get(volume) || 0) + size);
    }
    const disks = plan.disks.map(disk => ({ ...disk,
      available: Math.max(0, bytes(disk.available) - (held.get(disk.volume) || 0))
    }));
    const scopes = (plan.scopes || []).map(scope => ({ ...scope, reserved: scoped.get(scope.id) || 0 }));
    const admitted = admitBox({ ...plan, disks, reserved, scopes });
    if (reserve && this.#active.has(own)) {
      own.memory = Math.max(own.memory, plan.additional);
      for (const { id } of scopes) own.scopes.set(id, Math.max(own.scopes.get(id) || 0, plan.additional));
      const totals = new Map();
      for (const { volume, required } of disks) totals.set(volume, (totals.get(volume) || 0) + required);
      for (const [volume, size] of totals) own.disks.set(volume, Math.max(size, own.disks.get(volume) || 0));
    }
    return admitted;
  }
}

// Installed sessions always use the device ledger. Standalone source tests
// run the same calculation without depending on a running OS instance.
export const boxCapacity = process.env.NODE_ENV === "production" || process.env.APPMAGE_RUNTIME_DIR
  ? new DeviceReservations() : new CapacityReservations();

// Each finite cgroup v2 ancestor constrains the session. Send only its inode
// to the device service so siblings share a parent budget without sharing paths.
export async function memoryScopes(root = "/sys/fs/cgroup", membership = "/proc/self/cgroup") {
  const unknown = () => Object.assign(new Error("Cannot measure session memory limits"), {
    code: "BOX_CAPACITY_UNKNOWN", retryable: true
  });
  const counter = text => {
    if (!/^[0-9]+$/.test(text.trim())) throw unknown();
    return bytes(Number(text.trim()));
  };
  try {
    const relative = (await readFile(membership, "utf8")).match(/^0::\/(.*)$/m)?.[1];
    if (relative === undefined) throw unknown();
    if (!relative) return [];
    const parts = relative.split("/");
    if (parts.some(part => !part || part === "." || part === "..")) throw unknown();
    const scopes = await Promise.all(parts.map(async (_, i) => {
      const dir = root + "/" + parts.slice(0, i + 1).join("/");
      const max = (await readFile(dir + "/memory.max", "utf8")).trim();
      if (max === "max") return null;
      const [node, current] = await Promise.all([stat(dir), readFile(dir + "/memory.current", "utf8")]);
      return { id: String(bytes(node.ino)), limit: counter(max), current: counter(current) };
    }));
    return scopes.filter(Boolean);
  } catch { throw unknown(); }
}

// Btrfs can give each subvolume a different stat().dev even when all consume
// the same free space. Resolve the open directory's mount in this namespace,
// then send only the backing major/minor pair to the device-wide ledger.
export function mountVolume(fdinfo, mountinfo) {
  const id = fdinfo.match(/^mnt_id:\s*([0-9]+)$/m)?.[1];
  const line = id && mountinfo.split("\n").find(row => row.startsWith(id + " "));
  const pair = line?.split(" ", 3)[2]?.match(/^([0-9]{1,10}):([0-9]{1,10})$/);
  if (!pair || Number(pair[1]) > 0xffffffff || Number(pair[2]) > 0xffffffff) {
    throw Object.assign(new Error("Cannot identify Box storage volume"), { code: "BOX_CAPACITY_UNKNOWN", retryable: true });
  }
  return ((BigInt(pair[1]) << 32n) | BigInt(pair[2])).toString();
}

async function diskCapacity({ path, role, required }, mounts) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const [info, space] = await Promise.all([
      readFile("/proc/self/fdinfo/" + dir.fd, "utf8"), freeSpaceAt("/proc/self/fd/" + dir.fd)
    ]);
    return { role, required, volume: mountVolume(info, mounts), available: space.availableBytes };
  } finally {
    await dir.close();
  }
}

export async function checkBoxCapacity({ minimum, additional, paths }) {
  const [info, scopes, mounts] = await Promise.all([
    readFile("/proc/meminfo", "utf8"), memoryScopes(), readFile("/proc/self/mountinfo", "utf8")
  ]);
  const kib = key => Number(info.match(new RegExp("^" + key + ": +([0-9]+) kB", "m"))?.[1]) * 1024;
  const disks = await Promise.all(paths.map(entry => diskCapacity(entry, mounts)));
  return boxCapacity.check({ minimum, additional, disks, scopes, physical: kib("MemTotal"), available: kib("MemAvailable") });
}

const MiB = 1024 ** 2;
const startupMemory = 256 * MiB;
const startupStorage = 64 * MiB;

// Storage includes the engine unpack and any simultaneous scratch download.
// Wine uses the same storage plan with its own desktop memory requirements.
export function containerPlan(profile, graphRoot, scratch, creating = false, extra = 0) {
  const base = creating ? bytes(profile.disk) : startupStorage;
  return { minimum: 1024 * MiB, additional: startupMemory, paths: [
    { path: graphRoot, role: "container storage", required: bytes(base + bytes(extra)) },
    { path: scratch, role: "download", required: creating ? base : 0 }
  ] };
}

// Conservative development budgets. Version independently from release-qualified minima.
export function desktopPlan(profile, platform, { data, firstUse = false, storage, download, resume = false, arch = process.arch }) {
  const android = profile === "android";
  if (!android && profile !== "wine") throw new Error("Unknown desktop Box profile");
  if (arch !== "x64") throw new Error("Desktop Boxes currently require x86-64");
  const facts = platform?.static?.capabilities;
  for (const id of android ? ["workloads.binder", "desktop.drm"] : ["isolation.userNamespaces", "desktop.drm"]) {
    if (facts?.[id]?.usable !== true) {
      throw Object.assign(new Error("Box requires " + id), { code: "BOX_PREREQUISITE", capability: id });
    }
  }
  // A verified frozen guest retains its allocations. Reserve only startup
  // headroom, never discount a transaction that imports an image or app.
  if (resume && (!android || firstUse || download !== undefined || storage)) {
    throw Object.assign(new Error("Invalid Box resume plan"), { code: "BOX_CAPACITY_UNKNOWN" });
  }
  const payload = download === undefined ? 0 : download == null || download === 0 ? (android ? 512 : 1536) * MiB : bytes(download);
  const paths = [
    ...(payload ? [{ path: data, role: "installer", required: payload }] : []),
    { path: data, role: "private application data", required: resume ? startupStorage : bytes(payload * 2 + (android ? 256 : 768) * MiB) },
    { path: "/var", role: "desktop reserve", required: 1024 * MiB }
  ];
  if (storage) paths.push(...storage);
  else if (firstUse) paths.push({ path: "/var/lib/appmage", role: "runtime and staging", required: (android ? 6144 : 3072) * MiB });
  return { installerBytes: payload, minimum: (android ? 3584 : 1792) * MiB, additional: resume ? startupMemory : (android ? 1536 : 768) * MiB, paths };
}
