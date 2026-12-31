import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { StorageMonitor } from "../helpers/storage-space.js";

const DEFAULT_INTERVAL = 2000;
const MIN_INTERVAL = 1000;
const MAX_INTERVAL = 10_000;
const SUBSCRIBER_TTL = 30_000;
const HISTORY_LIMIT = 120;
const PROCESS_INTERVAL = 3000;
const GPU_INTERVAL = 2000;
const HARDWARE_INTERVAL = 10_000;
const APP_NAMES_INTERVAL = 10_000;
const PAGE_SIZE = 4096;

export function parseCpuLine(line = "") {
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = values;
  const active = user + nice + system + irq + softirq;
  return { idle: idle + iowait, active, steal, total: user + nice + system + idle + iowait + irq + softirq + steal };
}

export function parseNetworkStats(text = "") {
  const interfaces = [];
  for (const line of text.split("\n").slice(2)) {
    const [namePart, valuesPart] = line.split(":");
    if (!valuesPart) continue;
    const name = namePart.trim();
    const values = valuesPart.trim().split(/\s+/).map(Number);
    if (name && name !== "lo") interfaces.push({ name, receivedBytes: values[0] || 0, transmittedBytes: values[8] || 0 });
  }
  return interfaces;
}

export function parseDiskStats(text = "", includeDevice = () => true) {
  const devices = [];
  for (const line of text.trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 14 || !includeDevice(parts[2])) continue;
    const fields = parts.slice(3).map(Number);
    devices.push({ name: parts[2], readBytes: (fields[2] || 0) * 512, writtenBytes: (fields[6] || 0) * 512, busyMs: fields[9] || 0 });
  }
  return devices;
}

export function parsePidStat(line = "") {
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")");
  if (open < 1 || close <= open) return null;
  const pid = Number(line.slice(0, open).trim());
  const fields = line.slice(close + 2).trim().split(/\s+/);
  if (!Number.isInteger(pid) || fields.length < 22) return null;
  return {
    pid,
    name: line.slice(open + 1, close),
    state: fields[0],
    ppid: Number(fields[1]) || 0,
    cpuTicks: (Number(fields[11]) || 0) + (Number(fields[12]) || 0),
    starttime: Number(fields[19]) || 0,
    rssBytes: Math.max(0, Number(fields[21]) || 0) * PAGE_SIZE
  };
}

export function parseKeyValue(text = "") {
  const result = {};
  for (const line of text.split("\n")) {
    const index = line.indexOf(":");
    if (index < 1) continue;
    result[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return result;
}

export function classifyProcess(process) {
  const command = `${process.name} ${process.cmd || ""}`.toLowerCase();
  const cgroup = process.cgroup || "";
  if (/^wine(?:64|server|(?:64)?-preloader)?$/i.test(process.name) && !cgroup.includes("libpod-")) return { id: `windows:${process.uid}`, name: "Windows applications", kind: "windows", icon: "windows" };
  if (process.name === "waydroid" || cgroup.includes("waydroid")) return { id: `android:${process.uid}`, name: "Android applications", kind: "android", icon: "android2" };
  if (cgroup.includes("libpod-") || cgroup.includes("podman")) return { id: cgroup, name: "Container workload", kind: "container", icon: "box" };
  if (command.includes("webkitwebprocess") || command.includes("/usr/bin/shell")) return { id: `appmage-desktop:${process.uid}`, name: "AppMage Desktop", kind: "system", icon: "display" };
  if (command.includes("user-session-server") || command.includes("/usr/bin/bun")) return { id: `appmage-services:${process.uid}`, name: "AppMage Services", kind: "system", icon: "gear" };
  const flatpakScope = cgroup.split("/").find(part => /^app-flatpak-.+\.scope$/.test(part));
  if (flatpakScope) {
    const appId = flatpakScope.replace(/^app-flatpak-/, "").replace(/-[0-9]+\.scope$/, "").replace(/\\x2d/g, "-");
    return { id: `flatpak:${appId}`, name: appId.split(".").pop()?.replace(/[-_]/g, " ") || appId, kind: "flatpak", icon: "box" };
  }
  const units = cgroup.split("/").filter(part => /\.(service|scope)$/.test(part) && !/^user@\d+\.service$/.test(part));
  const unit = units.at(-1);
  // Each terminal tab has a scope of its own (PtySessionService): its programs go by their names, the rest is the tab.
  const terminalTab = unit && /^app-org\.appmage\.Terminal-[0-9a-f]{32}\.scope$/.test(unit);
  const transientUnit = terminalTab || (unit && /^(run-p\d+-i\d+|app-.*-[0-9a-f]{8,})\.service$/.test(unit));
  if (!unit || transientUnit) {
    const executable = (process.cmd || "").trim().split(/\s+/)[0]?.split("/").pop();
    if (executable && !/^(-?bash|-?sh|env|appmage-pty-helper)$/.test(executable)) return { id: `executable:${executable}:${process.uid}`, name: executable.replace(/[-_]/g, " "), kind: "native", icon: "application" };
  }
  if (terminalTab) return { id: unit, name: "Terminal", kind: "native", icon: "application" };
  if (unit) return { id: unit, name: unit.replace(/\.(service|scope)$/, "").replace(/[-_]/g, " "), kind: "native", icon: "application" };
  return { id: `${process.name}:${process.uid}`, name: process.name, kind: "native", icon: "application" };
}

/**
 * The graphics driver keeps freed pages for reuse (GPUReclaim) and gives them back when memory runs
 * short, but the kernel leaves them out of MemAvailable: 2.4 of 7.3 GB on a laptop with every app closed
 * (2026-12-18). Without them Resources showed 70 % used and the Browser closed tabs too early.
 */
export function memoryTotals(meminfo) {
  const kb = (value) => (parseInt(value, 10) || 0) * 1024;
  const totalBytes = kb(meminfo.MemTotal);
  return { totalBytes, availableBytes: Math.min(totalBytes, kb(meminfo.MemAvailable || meminfo.MemFree) + kb(meminfo.GPUReclaim)) };
}

/**
 * How full is graphics memory? The shared part (GTT) of the fullest card against its own limit.
 * A full VRAM alone says nothing: it overflows into the shared part. Null: no driver tells us.
 * The shell's last step uses the same files and the same definition (graphics-memory-protection.md).
 */
export function graphicsFill(cards = []) {
  return cards.filter(card => card.sharedTotalBytes > 0 && card.sharedUsedBytes !== null)
    .map(card => ({ card: card.name, usedBytes: card.sharedUsedBytes, limitBytes: card.sharedTotalBytes, ratio: card.sharedUsedBytes / card.sharedTotalBytes }))
    .sort((a, b) => b.ratio - a.ratio)[0] || null;
}

export default class SystemMetricsService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    // The machine agent (no session) only reads the summary and the data pool when it is asked:
    // no timers, no udev monitor, no sensors, no other volumes.
    this.summaryOnly = config.summaryOnly === true;
    this.procRoot = config.procRoot || "/proc";
    this.sysRoot = config.sysRoot || "/sys";
    this.clockTicks = Number(config.clockTicks) || 100;
    this.coreCount = Math.max(1, os.cpus().length);
    this.username = os.userInfo().username;
    this.subscribers = new Map();
    this.previousCpu = null;
    this.previousCores = new Map();
    this.previousDisk = null;
    this.previousNetwork = null;
    this.previousProcesses = new Map();
    this.lastProcessSampleAt = 0;
    this.processCpuDelta = 0;
    this.lastGpuSampleAt = 0;
    this.lastHardwareSampleAt = 0;
    this.gpuSampling = false;
    this.hardwareSampling = false;
    this.gpuSnapshot = { available: false, cards: [] };
    this.hardwareSnapshot = { temperatures: [], fans: [], powerSensors: [], batteries: [] };
    this.appCatalogPromise = null;
    this.appCatalogAt = 0;
    this.snapshot = null;
    this.history = [];
    this.timer = null;
    this.sampling = false;
    this.destroyed = false;
    this.sampleStats = { count: 0, totalMs: 0, maxMs: 0 };
    this._powerState = null;
    this._udevProc = null;
    this._powerDebounceTimer = null;
    this._lastPowerStateKey = null;
    // The one storage model (helpers/storage-space.js): always running, every 30 s, so the
    // low-space notice does not depend on someone watching the panel.
    this.storage = new StorageMonitor({ procRoot: this.procRoot, statfs: config.statfs, dataOnly: this.summaryOnly, log: this.log });
    this.blockDevices = null;
    this.blockDevicesAt = 0;
  }

  async initialize() {
    if (this.summaryOnly) return;
    this.storage.onChange(model => {
      this.appServer?.io?.emit?.("system-storage-changed", model);
    });
    this.storage.start();
    await this._initPowerMonitor();
  }

  /** The storage model: {updatedAt, generation, lowSpace, data, volumes}. */
  getStorage({ maxAgeMs } = {}) {
    return this.storage.get(maxAgeMs == null ? {} : { maxAgeMs });
  }

  /** Called with the model whenever it changes in a way worth telling; returns an unsubscribe. */
  onStorage(listener) {
    return this.storage.onChange(listener);
  }

  async _initPowerMonitor() {
    // Initial one-shot read
    await this._readPowerState();

    // Start event-driven kernel uevent listener
    try {
      this._udevProc = spawn("udevadm", ["monitor", "-k", "-s", "power_supply"], {
        stdio: ["ignore", "pipe", "ignore"]
      });
      this._udevProc.stdout?.setEncoding?.("utf8");
      this._udevProc.stdout?.on?.("data", () => {
        if (this._powerDebounceTimer) clearTimeout(this._powerDebounceTimer);
        this._powerDebounceTimer = setTimeout(async () => {
          this._powerDebounceTimer = null;
          await this._readPowerState();
        }, 500);
        this._powerDebounceTimer?.unref?.();
      });
      this._udevProc.on?.("error", (err) => {
        this.log?.warn?.(`Failed to spawn udevadm power_supply monitor: ${err?.message}`);
      });
      this._udevProc.unref?.();
    } catch (e) {
      this.log?.warn?.(`Unable to launch udevadm power_supply monitor: ${e?.message}`);
    }
  }

  async _readPowerState() {
    try {
      const supplies = [];
      for (const name of await this.sysList(`${this.sysRoot}/class/power_supply`)) {
        const base = `${this.sysRoot}/class/power_supply/${name}`;
        const [type, scope] = await Promise.all([this.sysRead(`${base}/type`), this.sysRead(`${base}/scope`)]);
        // The battery of a mouse or a headset has the scope "Device"; it says nothing about this computer's power.
        if (String(scope || "").trim() !== "Device") supplies.push({ name, type: String(type || "").trim() });
      }
      if (!supplies.length) {
        this._powerState = {
          externalPower: { available: false, online: true },
          battery: { available: false, percentage: null, status: null, charging: false, level: null }
        };
        return this._powerState;
      }
      // By the kernel's type: not every computer calls its battery BAT0.
      const batteryName = supplies.find(({ type }) => type === "Battery")?.name;
      let online = false;
      let batteryPct = null;
      let batteryStatus = null;
      let isCharging = false;
      let batteryLevel = null;

      for (const { name, type } of supplies) {
        if (type === "Mains") {
          const onRaw = (await this.sysRead(`${this.sysRoot}/class/power_supply/${name}/online`)).trim();
          online = onRaw === "1";
        }
      }
      if (batteryName) {
        const base = `${this.sysRoot}/class/power_supply/${batteryName}`;
        const [statusRaw, capacityRaw] = await Promise.all([
          this.sysRead(`${base}/status`),
          this.sysRead(`${base}/capacity`)
        ]);
        batteryStatus = statusRaw ? statusRaw.trim() : "Unknown";
        batteryPct = capacityRaw ? Math.max(0, Math.min(100, Number(capacityRaw.trim()))) : 0;
        isCharging = batteryStatus === "Charging";
        batteryLevel = batteryPct <= 15 ? "low" : batteryPct <= 45 ? "medium-low" : batteryPct <= 80 ? "medium" : "full";
      }

      const nextPowerState = {
        externalPower: { available: true, online },
        battery: {
          available: Boolean(batteryName),
          percentage: batteryPct,
          status: batteryStatus,
          charging: isCharging,
          level: batteryLevel
        }
      };

      const stateKey = `${online}_${batteryPct}_${batteryStatus}_${isCharging}`;
      if (this._lastPowerStateKey && this._lastPowerStateKey !== stateKey) {
        const payload = {
          type: "power",
          ...nextPowerState
        };
        this.appServer?.io?.emit?.("system-controls-changed", payload);
        this.appServer?.eventManager?.emit?.("system-controls-changed", payload);
        this.appServer?.eventManager?.emit?.("power-state-changed", payload);
        this.appServer?.io?.emit?.("power-state-changed", payload);
      }
      this._lastPowerStateKey = stateKey;
      this._powerState = nextPowerState;
      return nextPowerState;
    } catch (e) {
      return this._powerState;
    }
  }

  getPowerState() {
    return this._powerState || {
      externalPower: { available: false, online: true },
      battery: { available: false, percentage: null, status: null, charging: false, level: null }
    };
  }

  subscribe({ consumerId, intervalMs = DEFAULT_INTERVAL, processes = false, allProcesses = false } = {}) {
    if (!consumerId || !/^[a-zA-Z0-9:._-]{1,128}$/.test(consumerId)) throw new Error("Invalid metrics consumer id.");
    this.subscribers.set(consumerId, {
      intervalMs: Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, Number(intervalMs) || DEFAULT_INTERVAL)),
      processes: Boolean(processes),
      allProcesses: Boolean(allProcesses),
      expiresAt: Date.now() + SUBSCRIBER_TTL
    });
    this.schedule(true);
    return this.getSnapshot();
  }

  unsubscribe(consumerId) {
    this.subscribers.delete(consumerId);
    this.schedule();
    return { success: true };
  }

  activeSubscribers() {
    const now = Date.now();
    for (const [id, subscriber] of this.subscribers) {
      if (subscriber.expiresAt <= now) this.subscribers.delete(id);
    }
    return [...this.subscribers.values()];
  }

  schedule(immediate = false) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const subscribers = this.activeSubscribers();
    if (!subscribers.length || this.destroyed) return;
    const interval = Math.min(...subscribers.map(item => item.intervalMs));
    this.timer = setTimeout(() => this.tick(), immediate ? 0 : interval);
    this.timer.unref?.();
  }

  async tick() {
    if (this.sampling || this.destroyed) return this.schedule();
    const subscribers = this.activeSubscribers();
    if (!subscribers.length) return this.schedule();
    this.sampling = true;
    const started = performance.now();
    try {
      const includeProcesses = subscribers.some(item => item.processes);
      const includeAllProcesses = subscribers.some(item => item.processes && item.allProcesses);
      const snapshot = await this.collect(includeProcesses, includeAllProcesses);
      const elapsedMs = performance.now() - started;
      this.sampleStats.count += 1;
      this.sampleStats.totalMs += elapsedMs;
      this.sampleStats.maxMs = Math.max(this.sampleStats.maxMs, elapsedMs);
      snapshot.sampler = {
        elapsedMs: Math.round(elapsedMs * 100) / 100,
        averageMs: Math.round((this.sampleStats.totalMs / this.sampleStats.count) * 100) / 100,
        maxMs: Math.round(this.sampleStats.maxMs * 100) / 100,
        subscribers: subscribers.length
      };
      this.snapshot = snapshot;
      this.history.push(snapshot.summary);
      if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT);
      // Live consumers need the same complete shape returned by subscribe().
      // Emitting the raw sample here silently discarded history on every tick,
      // leaving chart canvases with only their static grid to draw.
      // It goes to every surface of the session, so it holds the person's own processes only; a window that was approved for
      // everybody's reads them itself (SystemRpc.getSystemMetricsSnapshot).
      this.appServer.io?.emit("system-metrics-snapshot", await this.ownSnapshot());
    } catch (error) {
      this.log.warn(`System metrics sample failed: ${error.message}`);
    } finally {
      this.sampling = false;
      this.schedule();
    }
  }

  getSnapshot() {
    return { ...(this.snapshot || { timestamp: Date.now(), summary: {}, processes: [], applications: [] }), history: this.history };
  }

  /** The snapshot with the person's own processes only, whoever else asked for everybody's meanwhile. */
  async ownSnapshot(snapshot = this.getSnapshot()) {
    const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid;
    const processes = (snapshot.processes || []).filter(item => item.uid === undefined || item.uid === uid);
    if (processes.length === (snapshot.processes || []).length) return snapshot;
    return { ...snapshot, processes, applications: await this.groupApplications(processes) };
  }

  /**
   * A one-off read of what is so now, for callers that do not subscribe (the Assistant asking
   * "what's using the most memory?"). The sampler only runs while a consumer subscribes, so
   * without this a read returned an empty or hours-old snapshot, and a sub-agent subscribed,
   * polled and read it again for 97 s (2026-12-09). A snapshot younger than `maxAgeMs` (with
   * processes, when asked) is returned as is; otherwise one sample is taken, shared by
   * concurrent callers, and kept as the latest snapshot.
   */
  async sampleNow({ processes = false, maxAgeMs = PROCESS_INTERVAL } = {}) {
    const fresh = this.snapshot && Date.now() - this.snapshot.timestamp <= maxAgeMs && (!processes || this.snapshot.processes?.length);
    if (fresh || this.destroyed) return this.getSnapshot();
    if (!this._onDemand) {
      this._onDemand = (async () => {
        try {
          const snapshot = await this.collect(Boolean(processes) || this.activeSubscribers().some(item => item.processes));
          if (!this.snapshot || snapshot.timestamp >= this.snapshot.timestamp) this.snapshot = snapshot;
        } catch (error) {
          this.log?.warn?.(`On-demand metrics sample failed: ${error.message}`);
        } finally {
          this._onDemand = null;
        }
      })();
    }
    await this._onDemand;
    return this.getSnapshot();
  }

  /** The apps (processes grouped as Task Manager groups them) using the most memory and CPU. */
  topConsumers(snapshot = this.getSnapshot(), limit = 5) {
    const apps = (snapshot.applications || []).map(app => ({
      name: app.name, memoryMB: Math.round((app.memoryBytes || 0) / 1048576), cpuPercent: Math.round((app.cpu || 0) * 10) / 10, processes: app.processCount || 0
    }));
    return {
      byMemory: [...apps].sort((a, b) => b.memoryMB - a.memoryMB).slice(0, limit),
      byCpu: [...apps].sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, limit)
    };
  }

  async read(relative, fallback = "") {
    try { return await fs.promises.readFile(`${this.procRoot}/${relative}`, "utf8"); }
    catch { return fallback; }
  }

  async collect(includeProcesses, includeAllProcesses = false) {
    const timestamp = Date.now();
    const [stat, meminfoText, uptimeText, loadText, cpuPressure, memoryPressure, ioPressure, diskstatsText, networkText] = await Promise.all([
      this.read("stat"), this.read("meminfo"), this.read("uptime"), this.read("loadavg"),
      this.read("pressure/cpu"), this.read("pressure/memory"), this.read("pressure/io"),
      this.read("diskstats"), this.read("net/dev")
    ]);
    const statLines = stat.split("\n");
    const cpu = parseCpuLine(statLines[0]);
    const cpuDelta = this.previousCpu ? cpu.total - this.previousCpu.total : 0;
    const activeDelta = this.previousCpu ? cpu.active - this.previousCpu.active : 0;
    const stealDelta = this.previousCpu ? cpu.steal - this.previousCpu.steal : 0;
    this.previousCpu = cpu;
    this.processCpuDelta += Math.max(0, cpuDelta);
    const cores = statLines.filter(line => /^cpu\d+\s/.test(line)).map(line => {
      const id = Number(line.match(/^cpu(\d+)/)?.[1]);
      const current = parseCpuLine(line);
      const previous = this.previousCores.get(id);
      const total = previous ? current.total - previous.total : 0;
      const active = previous ? current.active - previous.active : 0;
      this.previousCores.set(id, current);
      return { id, usage: total > 0 ? Math.max(0, Math.min(100, (active / total) * 100)) : 0 };
    });
    const meminfo = parseKeyValue(meminfoText);
    const { totalBytes, availableBytes } = memoryTotals(meminfo);
    const swapTotalBytes = (parseInt(meminfo.SwapTotal, 10) || 0) * 1024;
    const swapFreeBytes = (parseInt(meminfo.SwapFree, 10) || 0) * 1024;
    const pressure = {
      cpu: this.parsePressure(cpuPressure), memory: this.parsePressure(memoryPressure), io: this.parsePressure(ioPressure)
    };
    const elapsedSeconds = this.snapshot ? Math.max(.001, (timestamp - this.snapshot.timestamp) / 1000) : 0;
    // The storage model refreshes on its own timer; only the very first sample waits for it.
    const [blockDevices] = await Promise.all([this.knownBlockDevices(timestamp), this.storage.model ? null : this.storage.get().catch(() => null)]);
    const disk = this.collectDisk(diskstatsText, elapsedSeconds, blockDevices);
    const network = this.collectNetwork(networkText, elapsedSeconds);
    // GPU and firmware-backed hwmon files run in independent, non-overlapping
    // slow lanes. A slow sensor must never delay the core /proc sampler.
    this.refreshSlowMetrics(timestamp);
    const gpu = this.gpuSnapshot;
    const hardware = this.hardwareSnapshot;
    const summary = {
      timestamp,
      cpuUsage: cpuDelta > 0 ? Math.max(0, Math.min(100, (activeDelta / cpuDelta) * 100)) : 0,
      stealUsage: cpuDelta > 0 ? Math.max(0, Math.min(100, (stealDelta / cpuDelta) * 100)) : 0,
      memory: { totalBytes, usedBytes: Math.max(0, totalBytes - availableBytes), availableBytes },
      swap: { totalBytes: swapTotalBytes, usedBytes: Math.max(0, swapTotalBytes - swapFreeBytes) },
      uptimeSeconds: Math.floor(parseFloat(uptimeText) || 0),
      loadAverage: loadText.trim().split(/\s+/).slice(0, 3).map(Number),
      pressure,
      cores,
      disk,
      network,
      gpu,
      hardware,
      health: this.health(pressure, totalBytes, availableBytes)
    };
    let processes = this.snapshot?.processes || [];
    if (includeProcesses && (timestamp - this.lastProcessSampleAt >= PROCESS_INTERVAL || !processes.length)) {
      processes = this.collectProcesses(timestamp, this.processCpuDelta, includeAllProcesses);
      await this.attributeBoxProcesses(processes);
      this.lastProcessSampleAt = timestamp;
      this.processCpuDelta = 0;
    }
    return { timestamp, summary, storage: this.storage.model, processes, applications: await this.groupApplications(processes) };
  }

  /** Block devices under /sys/block, read asynchronously at most once a minute (hot path). */
  async knownBlockDevices(timestamp) {
    if (!this.blockDevices || timestamp - this.blockDevicesAt >= 60_000) {
      this.blockDevicesAt = timestamp;
      this.blockDevices = new Set(await fs.promises.readdir(`${this.sysRoot}/block`).catch(() => []));
    }
    return this.blockDevices;
  }

  /**
   * Disk I/O from /proc/diskstats, and the capacity of the data pool (/var) from the one storage
   * model, never the root file system (the read-only EROFS root on installed images).
   */
  collectDisk(text, elapsedSeconds, blockDevices = this.blockDevices || new Set()) {
    const devices = parseDiskStats(text, name => !/^(loop|ram|zram|sr|fd)/.test(name) && blockDevices.has(name));
    const totals = devices.reduce((sum, item) => ({ readBytes: sum.readBytes + item.readBytes, writtenBytes: sum.writtenBytes + item.writtenBytes, busyMs: sum.busyMs + item.busyMs }), { readBytes: 0, writtenBytes: 0, busyMs: 0 });
    const previous = this.previousDisk;
    this.previousDisk = totals;
    const data = this.storage?.model?.data;
    const capacity = data ? { path: data.path, totalBytes: data.totalBytes, usedBytes: data.usedBytes, availableBytes: data.availableBytes, low: Boolean(this.storage.model.lowSpace?.low) }
      : { path: null, totalBytes: 0, usedBytes: 0, availableBytes: 0, low: false };
    return { ...capacity, devices: devices.map(item => item.name), readBytesPerSecond: previous && elapsedSeconds ? Math.max(0, totals.readBytes - previous.readBytes) / elapsedSeconds : 0, writeBytesPerSecond: previous && elapsedSeconds ? Math.max(0, totals.writtenBytes - previous.writtenBytes) / elapsedSeconds : 0, busyPercent: previous && elapsedSeconds ? Math.min(100, Math.max(0, totals.busyMs - previous.busyMs) / (elapsedSeconds * 10)) : 0 };
  }

  collectNetwork(text, elapsedSeconds) {
    const interfaces = parseNetworkStats(text);
    const totals = interfaces.reduce((sum, item) => ({ receivedBytes: sum.receivedBytes + item.receivedBytes, transmittedBytes: sum.transmittedBytes + item.transmittedBytes }), { receivedBytes: 0, transmittedBytes: 0 });
    const previous = this.previousNetwork;
    this.previousNetwork = totals;
    return { interfaces: interfaces.map(item => item.name), receivedBytesPerSecond: previous && elapsedSeconds ? Math.max(0, totals.receivedBytes - previous.receivedBytes) / elapsedSeconds : 0, transmittedBytesPerSecond: previous && elapsedSeconds ? Math.max(0, totals.transmittedBytes - previous.transmittedBytes) / elapsedSeconds : 0 };
  }

  refreshSlowMetrics(timestamp) {
    if (this.summaryOnly) return;
    if (!this.gpuSampling && timestamp - this.lastGpuSampleAt >= GPU_INTERVAL) {
      this.gpuSampling = true;
      this.collectGpu().then(snapshot => { this.gpuSnapshot = snapshot; })
        .catch(error => this.log.warn(`GPU metrics sample failed: ${error.message}`))
        .finally(() => { this.lastGpuSampleAt = Date.now(); this.gpuSampling = false; });
    }
    if (!this.hardwareSampling && timestamp - this.lastHardwareSampleAt >= HARDWARE_INTERVAL) {
      this.hardwareSampling = true;
      this.collectHardware().then(snapshot => { this.hardwareSnapshot = snapshot; })
        .catch(error => this.log.warn(`Hardware metrics sample failed: ${error.message}`))
        .finally(() => { this.lastHardwareSampleAt = Date.now(); this.hardwareSampling = false; });
    }
  }

  async sysRead(file, fallback = "") {
    try { return (await fs.promises.readFile(file, "utf8")).trim(); } catch { return fallback; }
  }

  async sysList(directory) {
    try { return await fs.promises.readdir(directory); } catch { return []; }
  }

  async gpuNumber(card, file) {
    const value = await this.sysRead(`${this.sysRoot}/class/drm/${card}/device/${file}`, null);
    return value === null ? null : Number(value) || 0;
  }

  /**
   * Graphics memory in use and its limits, per card: the card's own (VRAM) and the part of main
   * memory it may use (GTT, "shared"). Four small files; null where the driver doesn't say.
   */
  async readGraphicsTotals() {
    const names = (await this.sysList(`${this.sysRoot}/class/drm`)).filter(name => /^card\d+$/.test(name)).sort();
    return Promise.all(names.map(async name => {
      const [memoryUsedBytes, memoryTotalBytes, sharedUsedBytes, sharedTotalBytes] = await Promise.all(
        ["vram_used", "vram_total", "gtt_used", "gtt_total"].map(kind => this.gpuNumber(name, `mem_info_${kind}`)));
      return { name, memoryUsedBytes, memoryTotalBytes, sharedUsedBytes, sharedTotalBytes };
    }));
  }

  /**
   * Only the totals: main memory and graphics memory, read now. For MemoryPressureService, which
   * needs them without a subscriber and without the process scan. `memory` is null if unreadable.
   */
  async readTotals({ graphics: wanted = true } = {}) {
    const [text, graphics] = await Promise.all([this.read("meminfo"), wanted ? this.readGraphicsTotals() : []]);
    const memory = memoryTotals(parseKeyValue(text));
    return { memory: memory.totalBytes ? memory : null, graphics };
  }

  async collectGpu() {
    const cards = [];
    await Promise.all((await this.readGraphicsTotals()).map(async totals => {
      const { name, memoryUsedBytes } = totals;
      const device = `${this.sysRoot}/class/drm/${name}/device`;
      const busyPercent = await this.gpuNumber(name, "gpu_busy_percent");
      let driver = "GPU";
      try { driver = (await fs.promises.realpath(`${device}/driver`)).split("/").pop(); } catch {}
      cards.push({ ...totals, driver, busyPercent, supported: busyPercent !== null || memoryUsedBytes !== null });
    }));
    cards.sort((a, b) => a.name.localeCompare(b.name));
    return { available: cards.length > 0, cards };
  }

  async collectHardware() {
    const temperatures = [];
    const fans = [];
    const powerSensors = [];
    const hwmons = (await this.sysList(`${this.sysRoot}/class/hwmon`)).filter(name => name.startsWith("hwmon"));
    const readText = file => this.sysRead(file);
    for (const hwmon of hwmons) {
      const base = `${this.sysRoot}/class/hwmon/${hwmon}`;
      const chip = await readText(`${base}/name`) || hwmon;
      const files = await this.sysList(base);
      for (const file of files) {
        let match = file.match(/^temp(\d+)_input$/);
        if (match) {
          const [input, fault, label, critical] = await Promise.all([readText(`${base}/${file}`), readText(`${base}/temp${match[1]}_fault`), readText(`${base}/temp${match[1]}_label`), readText(`${base}/temp${match[1]}_crit`)]);
          const celsius = Number(input) / 1000;
          if (fault !== "1" && Number.isFinite(celsius) && celsius > -100 && celsius < 250) temperatures.push({ id: `${chip}:temp${match[1]}`, label: label || `${chip} ${match[1]}`, celsius, criticalCelsius: Number(critical) / 1000 || null });
        }
        match = file.match(/^fan(\d+)_input$/);
        if (match) {
          const [input, fault, label] = await Promise.all([readText(`${base}/${file}`), readText(`${base}/fan${match[1]}_fault`), readText(`${base}/fan${match[1]}_label`)]);
          const rpm = Number(input);
          if (fault !== "1" && Number.isFinite(rpm) && rpm >= 0) fans.push({ id: `${chip}:fan${match[1]}`, label: label || `${chip} fan ${match[1]}`, rpm });
        }
        match = file.match(/^power(\d+)_input$/);
        if (match) {
          const [input, label] = await Promise.all([readText(`${base}/${file}`), readText(`${base}/power${match[1]}_label`)]);
          const watts = Number(input) / 1_000_000;
          if (Number.isFinite(watts) && watts >= 0) powerSensors.push({ id: `${chip}:power${match[1]}`, label: label || `${chip} power ${match[1]}`, watts });
        }
      }
    }
    if (!temperatures.length) {
      const zones = (await this.sysList(`${this.sysRoot}/class/thermal`)).filter(name => /^thermal_zone\d+$/.test(name));
      for (const zone of zones) {
        const base = `${this.sysRoot}/class/thermal/${zone}`;
        const [input, label] = await Promise.all([readText(`${base}/temp`), readText(`${base}/type`)]);
        const celsius = Number(input) / 1000;
        if (Number.isFinite(celsius) && celsius > -100 && celsius < 250) temperatures.push({ id: zone, label: label || zone, celsius, criticalCelsius: null });
      }
    }
    const batteries = [];
    const supplies = await this.sysList(`${this.sysRoot}/class/power_supply`);
    for (const supply of supplies) {
      const base = `${this.sysRoot}/class/power_supply/${supply}`;
      if (await readText(`${base}/type`) !== "Battery" || await readText(`${base}/scope`) === "Device") continue;
      const [capacity, status, power, energyNow, energyFull] = await Promise.all(["capacity", "status", "power_now", "energy_now", "energy_full"].map(file => readText(`${base}/${file}`)));
      batteries.push({ name: supply, capacityPercent: Number(capacity) || 0, status: status || "Unknown", powerWatts: (Number(power) || 0) / 1_000_000, energyNowWh: (Number(energyNow) || 0) / 1_000_000, energyFullWh: (Number(energyFull) || 0) / 1_000_000 });
    }
    return { temperatures, fans, powerSensors, batteries };
  }

  parsePressure(text) {
    const line = text.split("\n").find(value => value.startsWith("some ")) || "";
    const values = {};
    for (const field of line.split(/\s+/).slice(1)) {
      const [key, value] = field.split("=");
      if (key) values[key] = Number(value) || 0;
    }
    return values;
  }

  health(pressure, total, available) {
    const memoryPercent = total ? ((total - available) / total) * 100 : 0;
    if ((pressure.memory.avg10 || 0) >= 10 || (pressure.io.avg10 || 0) >= 20) return { level: "critical", label: "System is under sustained resource pressure" };
    if ((pressure.cpu.avg10 || 0) >= 20 || (pressure.memory.avg10 || 0) >= 2 || memoryPercent >= 92) return { level: "warning", label: "Resource pressure is affecting responsiveness" };
    return { level: "healthy", label: memoryPercent >= 80 ? "Memory use is high, without active pressure" : "System is running smoothly" };
  }

  collectProcesses(timestamp, systemCpuDelta, includeAllProcesses = false) {
    let entries = [];
    try { entries = fs.readdirSync(this.procRoot, { withFileTypes: true }); } catch { return []; } // sync-ok: memory-backed procfs, one bounded scan (see comment above)
    const pids = entries.filter(item => item.isDirectory() && /^\d+$/.test(item.name)).map(item => item.name);
    const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid;
    const result = [];
    for (const pidText of pids) {
      const base = `${this.procRoot}/${pidText}`;
      try {
          // procfs files are memory-backed and tiny. A single bounded scan is
          // dramatically cheaper than hundreds of Promise allocations while
          // still remaining below one frame on the target VM.
          const statText = fs.readFileSync(`${base}/stat`, "utf8"); // sync-ok: memory-backed procfs, one bounded scan (see comment above)
          const parsed = parsePidStat(statText);
          if (!parsed) continue;
          const key = `${parsed.pid}:${parsed.starttime}`;
          const previous = this.previousProcesses.get(key);
          let processUid = previous?.uid;
          if (processUid === undefined) {
            const status = parseKeyValue(fs.readFileSync(`${base}/status`, "utf8")); // sync-ok: memory-backed procfs, one bounded scan (see comment above)
            processUid = Number((status.Uid || "").split(/\s+/)[0]);
          }
          if (!includeAllProcesses && uid !== 0 && processUid !== uid) continue;
          const cpuTicksDelta = previous ? Math.max(0, parsed.cpuTicks - previous.cpuTicks) : 0;
          let cmd = previous?.cmd || "";
          if (!cmd) {
            try { cmd = fs.readFileSync(`${base}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch {} // sync-ok: memory-backed procfs, one bounded scan (see comment above)
          }
          let cgroup = previous?.cgroup || "";
          if (!cgroup) {
            let cgroupText = "";
            try { cgroupText = fs.readFileSync(`${base}/cgroup`, "utf8"); } catch {} // sync-ok: memory-backed procfs, one bounded scan (see comment above)
            cgroup = cgroupText.split("\n").map(line => line.split(":").pop()).filter(Boolean).join(" ");
          }
          const item = {
            ...parsed, uid: processUid, own: processUid === uid, user: processUid === uid ? this.username : String(processUid),
            cpu: systemCpuDelta > 0 ? (cpuTicksDelta / systemCpuDelta) * 100 * this.coreCount : 0,
            memoryBytes: parsed.rssBytes,
            mem: parsed.rssBytes,
            cmd: cmd || `[${parsed.name}]`, cgroup, key, sampledAt: timestamp
          };
          item.application = classifyProcess(item);
          this.previousProcesses.set(key, { cpuTicks: parsed.cpuTicks, cmd: item.cmd, cgroup, uid: processUid, seenAt: timestamp });
          result.push(item);
      } catch { /* process exited between readdir and read */ }
    }
    for (const [key, value] of this.previousProcesses) if (value.seenAt !== timestamp) this.previousProcesses.delete(key);
    return result.sort((a, b) => b.cpu - a.cpu);
  }

  async attributeBoxProcesses(processes) {
    let groups;
    for (const item of processes) {
      const path = item.cgroup;
      if (!path) continue;
      const key = /(?:^|\/)libpod-([a-f0-9]{64})(?:\.scope)?(?:\/|$)/.exec(path)?.[1]
        || (/(?:^|\/)waydroid-container\.service(?:\/|$)/.test(path) && "waydroid");
      if (!key) continue;
      if (!groups) {
        try {
          const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
          groups = machines?.boxManager?.processGroups();
        } catch { return; }
        if (!groups?.size) return;
      }
      const app = groups.get(key);
      if (app) item.application = app;
    }
  }

  /** The names and icons of the apps, read again now and then: apps are installed and removed while this runs. */
  async loadAppCatalog() {
    if (!this.appCatalogPromise || Date.now() - this.appCatalogAt >= APP_NAMES_INTERVAL) {
      this.appCatalogAt = Date.now();
      this.appCatalogPromise = Promise.resolve(this.appServer.getService?.("DesktopAppRegistryService"))
        .then(service => service?.getApps?.() || [])
        .then(apps => new Map(apps.flatMap(app => {
          const keys = [String(app.id || "").toLowerCase()];
          const executable = String(app.rawCommand || app.command || "").trim().split(/\s+/)[0]?.split("/").pop()?.toLowerCase();
          if (executable && !["flatpak", "env"].includes(executable)) keys.push(executable);
          return keys.filter(Boolean).map(key => [key, app]);
        })))
        .catch(() => new Map());
    }
    return this.appCatalogPromise;
  }

  async groupApplications(processes) {
    if (!processes.length) return [];
    const catalog = await this.loadAppCatalog();
    const groups = new Map();
    for (const process of processes) {
      const classified = process.application || classifyProcess(process);
      const lookupId = classified.id.replace(/^(flatpak|executable):/, "").replace(/:\d+$/, "").toLowerCase();
      const registered = catalog.get(lookupId);
      const app = registered ? { ...classified, name: registered.name || classified.name, appIcon: registered.icon || registered.id, registeredId: registered.id } : classified;
      const group = groups.get(app.id) || { ...app, cpu: 0, memoryBytes: 0, processCount: 0, pids: [] };
      group.cpu += process.cpu;
      group.memoryBytes += process.mem || process.memoryBytes || 0;
      group.processCount += 1;
      group.pids.push(process.pid);
      groups.set(app.id, group);
    }
    return [...groups.values()].sort((a, b) => b.cpu - a.cpu || b.memoryBytes - a.memoryBytes);
  }

  async destroy() {
    this.destroyed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this._powerDebounceTimer) {
      clearTimeout(this._powerDebounceTimer);
      this._powerDebounceTimer = null;
    }
    if (this._udevProc) {
      try { this._udevProc.kill(); } catch {}
      this._udevProc = null;
    }
    this.subscribers.clear();
    this.storage?.stop();
    await super.destroy?.();
  }
}
