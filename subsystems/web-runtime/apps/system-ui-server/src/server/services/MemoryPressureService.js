import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { graphicsFill } from "./SystemMetricsService.js";
import fs from "node:fs";

const PAGE_SIZE = 4096;
// One timer for everything, and an idle machine pays next to nothing ("we must not
// cause all of this to eat idle cpu"). The next look comes when memory could be tight at the earliest:
// the free part above the first limit, divided by how fast programs usually take memory. Without a hidden
// web page that could be closed there is nothing to decide, so there is no timer at all.
const SLOWEST_LOOK = 15_000;
const HEALTHY_LOOK = 5_000;
const TIGHT_LOOK = 2_000;
const USUAL_GROWTH = 150 * 1024 * 1024; // bytes a second
const FIRST_LIMIT = 0.25; // "conserve" in classifyMemoryPressure
// How full graphics memory is (the fullest card, whoever uses it) when a level begins, and how far it
// must fall below that before the level ends.
const GRAPHICS_LIMITS = [["critical", 0.88], ["reclaim", 0.75], ["conserve", 0.60]];
const GRAPHICS_SLACK = 0.05;
const LEVELS = ["normal", "conserve", "reclaim", "critical"];

/** No card with figures counts as healthy: then only main memory decides. */
export function classifyGraphics(ratio, previous = "normal") {
  if (!Number.isFinite(ratio)) return "normal";
  return GRAPHICS_LIMITS.find(([level, from]) => ratio >= from - (LEVELS.indexOf(previous) >= LEVELS.indexOf(level) ? GRAPHICS_SLACK : 0))?.[0] || "normal";
}

export function nextLook({ level = "normal", availableBytes = 0, effectiveLimitBytes = 0, graphics = null } = {}) {
  if (level === "reclaim" || level === "critical") return TIGHT_LOOK;
  if (level !== "normal") return HEALTHY_LOOK;
  const free = Math.min(availableBytes - FIRST_LIMIT * effectiveLimitBytes,
    graphics ? GRAPHICS_LIMITS.at(-1)[1] * graphics.limitBytes - graphics.usedBytes : Infinity);
  return Math.round(Math.min(SLOWEST_LOOK, Math.max(HEALTHY_LOOK, free / USUAL_GROWTH * 1000)));
}

export function parsePsi(text = "") {
  const result = { some: {}, full: {} };
  for (const line of text.trim().split("\n")) {
    const [kind, ...fields] = line.split(/\s+/);
    if (!result[kind]) continue;
    for (const field of fields) {
      const [key, value] = field.split("=");
      result[kind][key] = Number(value) || 0;
    }
  }
  return result;
}

export function parseZramMmStat(text = "") {
  const values = text.trim().split(/\s+/).map(Number);
  return {
    originalBytes: values[0] || 0, compressedBytes: values[1] || 0,
    residentBytes: values[2] || 0, residentLimitBytes: values[3] || 0,
    incompressiblePages: values[7] || 0
  };
}

export function classifyMemoryPressure({ availableRatio, psiSome10 = 0, psiFull10 = 0, zramFill = 0, swapInPagesPerSecond = 0, zramPresent = false }) {
  const reclaimRatio = zramPresent && zramFill < 0.8 && swapInPagesPerSecond < 256 ? 0.12 : 0.20;
  if (availableRatio < 0.08 || psiFull10 >= 2 || (zramFill >= 0.92 && availableRatio < 0.12)) return "critical";
  if (availableRatio < reclaimRatio || psiSome10 >= 3 || zramFill >= 0.85 || swapInPagesPerSecond >= 1024) return "reclaim";
  if (availableRatio < 0.25 || psiSome10 >= 0.5 || zramFill >= 0.60 || swapInPagesPerSecond >= 256) return "conserve";
  return "normal";
}

export function applyPressureHysteresis(previous, next, { availableRatio, psiSome10 = 0 } = {}) {
  if (previous === "critical" && next === "reclaim" && availableRatio < 0.15) return "critical";
  if (previous === "reclaim" && next === "conserve" && (availableRatio < 0.25 || psiSome10 >= 0.2)) return "reclaim";
  if (previous === "conserve" && next === "normal" && (availableRatio < 0.30 || psiSome10 >= 0.1)) return "conserve";
  return next;
}

export default class MemoryPressureService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.procRoot = config.procRoot || "/proc";
    this.sysRoot = config.sysRoot || "/sys";
    this.timer = null;
    this.destroyed = false;
    this.generation = 0;
    this.previousVmstat = null;
    this.previousAt = 0;
    this.level = "normal";
    this.snapshot = null;
    this.pageHosts = new Set();
    this.mainLevel = this.graphicsLevel = "normal";
  }

  /** The last state, for a window that has just opened; changes come as "memory-pressure". */
  current() {
    return this.snapshot;
  }

  /** Whether `host` has hidden web pages that could be closed. Nothing is read or timed while nobody has any. */
  hasClosablePages(host, yes) {
    if (this.destroyed || yes === this.pageHosts.has(host)) return;
    if (yes) this.pageHosts.add(host); else this.pageHosts.delete(host);
    if (!this.pageHosts.size) return this.rest();
    if (this.pageHosts.size === 1 && yes) this.look();
  }

  /** Stops looking. What was measured gets old, so it is forgotten, and listeners hear that nothing is tight. */
  rest() {
    clearTimeout(this.timer); this.timer = null;
    const wasTight = this.level !== "normal";
    this.level = this.mainLevel = this.graphicsLevel = "normal"; this.snapshot = null; this.previousVmstat = null; this.previousAt = 0;
    if (wasTight) this.appServer.io?.emit("memory-pressure", { version: 1, generation: ++this.generation, timestamp: Date.now(), level: "normal", reason: "not-watching" });
  }

  look() {
    clearTimeout(this.timer); this.timer = null;
    this.sample().catch((error) => {
      this.log?.warn?.("MemoryPressureService: a look at the memory failed", { error: error?.message });
      this.next(SLOWEST_LOOK);
    });
  }

  async read(path, fallback = "") {
    try { return await fs.promises.readFile(path, "utf8"); } catch { return fallback; }
  }

  async readZram(effectiveLimit) {
    let names = [];
    try { names = (await fs.promises.readdir(`${this.sysRoot}/block`)).filter(name => /^zram\d+$/.test(name)); } catch {}
    const devices = [];
    for (const name of names) {
      const base = `${this.sysRoot}/block/${name}`;
      const [mmText, diskText] = await Promise.all([this.read(`${base}/mm_stat`), this.read(`${base}/disksize`, "0")]);
      if (!mmText) continue;
      const stats = parseZramMmStat(mmText);
      const diskBytes = Number(diskText.trim()) || 0;
      const logicalFill = diskBytes > 0 ? stats.originalBytes / diskBytes : 0;
      const residentBudget = stats.residentLimitBytes || Math.min(diskBytes || effectiveLimit, effectiveLimit * 0.5);
      devices.push({ name, ...stats, diskBytes, logicalFill, residentFill: residentBudget > 0 ? stats.residentBytes / residentBudget : 0,
        compressionRatio: stats.compressedBytes > 0 ? stats.originalBytes / stats.compressedBytes : 0 });
    }
    return devices;
  }

  async sample() {
    if (this.destroyed || !this.pageHosts.size) return;
    const started = performance.now();
    const cgroupText = await this.read(`${this.procRoot}/self/cgroup`);
    const cgroupRelative = cgroupText.split("\n").find(line => line.startsWith("0::"))?.slice(3) || "/";
    const cgroupBase = `${this.sysRoot}/fs/cgroup${cgroupRelative === "/" ? "" : cgroupRelative}`;
    // The totals come from the one reader, which Resources shows too.
    const metrics = await Promise.resolve(this.appServer.getService?.("SystemMetricsService")).catch(() => null);
    const [totals, psiText, vmText, cgroupMaxText] = await Promise.all([
      metrics?.readTotals?.(), this.read(`${this.procRoot}/pressure/memory`),
      this.read(`${this.procRoot}/vmstat`), this.read(`${cgroupBase}/memory.max`, "max")
    ]);
    if (this.destroyed || !this.pageHosts.size) return;
    if (!totals?.memory) {
      // Unknown is not "full": decide nothing and look again.
      if (!this.unreadable) this.log?.warn?.("MemoryPressureService: the memory totals are not readable; nothing is decided");
      this.unreadable = true;
      return this.next(SLOWEST_LOOK);
    }
    this.unreadable = false;
    const physical = totals.memory.totalBytes;
    const cgroupMax = cgroupMaxText.trim() === "max" ? physical : Number(cgroupMaxText.trim()) || physical;
    const effectiveLimit = Math.min(physical, cgroupMax);
    const availableBytes = Math.min(totals.memory.availableBytes, effectiveLimit);
    const psi = parsePsi(psiText);
    const vm = Object.fromEntries(vmText.split("\n").map(line => line.split(/\s+/)).filter(parts => parts.length === 2).map(([key, value]) => [key, Number(value) || 0]));
    const now = Date.now();
    const elapsed = this.previousAt ? Math.max(0.001, (now - this.previousAt) / 1000) : 1;
    const swapInPagesPerSecond = this.previousVmstat ? Math.max(0, (vm.pswpin - this.previousVmstat.pswpin) / elapsed) : 0;
    this.previousVmstat = vm; this.previousAt = now;
    const zram = await this.readZram(effectiveLimit);
    const zramFill = zram.reduce((max, item) => Math.max(max, item.logicalFill, item.residentFill), 0);
    const classifiedLevel = classifyMemoryPressure({ availableRatio: availableBytes / effectiveLimit,
      psiSome10: psi.some.avg10 || 0, psiFull10: psi.full.avg10 || 0, zramFill,
      swapInPagesPerSecond, zramPresent: zram.length > 0 });
    this.mainLevel = applyPressureHysteresis(this.mainLevel, classifiedLevel, {
      availableRatio: availableBytes / effectiveLimit, psiSome10: psi.some.avg10 || 0
    });
    const graphics = graphicsFill(totals.graphics);
    this.graphicsLevel = classifyGraphics(graphics?.ratio, this.graphicsLevel);
    const byGraphics = LEVELS.indexOf(this.graphicsLevel) > LEVELS.indexOf(this.mainLevel);
    const level = byGraphics ? this.graphicsLevel : this.mainLevel;
    const snapshot = { version: 1, generation: ++this.generation, timestamp: now, level,
      reason: level === "normal" ? "healthy" : byGraphics ? "graphics-memory" : zramFill >= 0.85 ? "zram" : swapInPagesPerSecond >= 256 ? "swap-churn" : (psi.some.avg10 || 0) >= 0.5 ? "psi" : "available-memory",
      effectiveLimitBytes: effectiveLimit, availableBytes, availableRatio: availableBytes / effectiveLimit,
      psi, swapInPagesPerSecond, zram: { present: zram.length > 0, fill: zramFill, devices: zram },
      graphics, graphicsLevel: this.graphicsLevel,
      samplerMs: Math.round((performance.now() - started) * 100) / 100 };
    const rising = (level === "reclaim" || level === "critical") && this.level !== level;
    const changed = !this.snapshot || this.level !== level;
    this.level = level;
    this.snapshot = snapshot;
    // Every event wakes the pages that listen, so they only hear about changes.
    if (changed) this.appServer.io?.emit("memory-pressure", snapshot);
    // Hidden resident windows (apps kept ready) are the first thing to give back.
    if (rising) {
      this.appServer.getService?.("DesktopAppRegistryService")
        .then((registry) => registry?.evictResidentWindows?.({ pressure: true }))
        .catch((error) => this.log?.warn?.("MemoryPressureService: resident eviction failed", { error: error?.message }));
    }
    // Services in this process go on giving back, one page at a time, as long as it is tight.
    if (changed || level === "reclaim" || level === "critical") this.appServer.getEventManager?.().fireLocal?.("memory-pressure", snapshot);
    this.next(nextLook(snapshot));
  }

  next(delay) {
    if (this.destroyed || !this.pageHosts.size) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.look(), delay);
    this.timer.unref?.();
  }

  async destroy() { this.destroyed = true; if (this.timer) clearTimeout(this.timer); }
}
