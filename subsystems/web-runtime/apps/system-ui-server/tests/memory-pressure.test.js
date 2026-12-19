import test from "node:test";
import assert from "node:assert/strict";

import MemoryPressureService, { classifyGraphics, nextLook, applyPressureHysteresis, classifyMemoryPressure, parsePsi, parseZramMmStat } from "../src/server/services/MemoryPressureService.js";
import SystemMetricsService, { graphicsFill } from "../src/server/services/SystemMetricsService.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import BrowserControllerService from "../../browser/src/server/services/BrowserControllerService.js";

test("memory pressure parsers consume cheap aggregate kernel counters", () => {
  assert.equal(parsePsi("some avg10=1.25 avg60=0.50 avg300=0.10 total=9\nfull avg10=0.2 avg60=0 avg300=0 total=1").some.avg10, 1.25);
  assert.deepEqual(parseZramMmStat("8192 4096 6144 16384 0 0 0 2"), {
    originalBytes: 8192, compressedBytes: 4096, residentBytes: 6144,
    residentLimitBytes: 16384, incompressiblePages: 2
  });
});

test("pressure recovery uses hysteresis instead of oscillating at boundaries", () => {
  assert.equal(applyPressureHysteresis("reclaim", "conserve", { availableRatio: 0.22 }), "reclaim");
  assert.equal(applyPressureHysteresis("reclaim", "conserve", { availableRatio: 0.27 }), "conserve");
  assert.equal(applyPressureHysteresis("conserve", "normal", { availableRatio: 0.28 }), "conserve");
  assert.equal(applyPressureHysteresis("conserve", "normal", { availableRatio: 0.32 }), "normal");
});

test("healthy zram delays discard but saturation, churn, and PSI advance it", () => {
  assert.equal(classifyMemoryPressure({ availableRatio: 0.16, zramPresent: true, zramFill: 0.4 }), "conserve");
  assert.equal(classifyMemoryPressure({ availableRatio: 0.16, zramPresent: false }), "reclaim");
  assert.equal(classifyMemoryPressure({ availableRatio: 0.3, zramPresent: true, zramFill: 0.9 }), "reclaim");
  assert.equal(classifyMemoryPressure({ availableRatio: 0.3, zramPresent: true, swapInPagesPerSecond: 1200 }), "reclaim");
  assert.equal(classifyMemoryPressure({ availableRatio: 0.3, psiFull10: 3 }), "critical");
});

test("the browser owns reclaim cooldown policy instead of the shared producer", () => {
  const service = new BrowserControllerService({ io: { on() {} }, getEventManager: () => ({ local: { on() {}, off() {} } }) });
  let discards = 0;
  service.discardOneForPressure = () => { discards += 1; return true; };
  assert.equal(service.handleMemoryPressure({ level: "conserve", timestamp: 10_000 }), false);
  assert.equal(service.handleMemoryPressure({ level: "reclaim", timestamp: 10_000 }), true);
  assert.equal(service.handleMemoryPressure({ level: "reclaim", timestamp: 12_000 }), false);
  assert.equal(service.handleMemoryPressure({ level: "critical", timestamp: 12_000 }), true);
  assert.equal(discards, 2);
});

async function machine(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-totals-"));
  for (const [name, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }); await fs.writeFile(path.join(root, name), text); }
  const emitted = [];
  const app = { io: { emit: (name, value) => emitted.push([name, value]) } };
  const metrics = new SystemMetricsService(app, { procRoot: path.join(root, "proc"), sysRoot: path.join(root, "sys") });
  app.getService = async (name) => (name === "SystemMetricsService" ? metrics : null);
  const pressure = new MemoryPressureService(app, { procRoot: path.join(root, "proc"), sysRoot: path.join(root, "sys") });
  return { metrics, pressure, emitted, done: async () => { await pressure.destroy(); await metrics.destroy(); await fs.rm(root, { recursive: true, force: true }); } };
}
const card = (name, vramUsed, vramTotal, gttUsed, gttTotal) => Object.fromEntries(Object.entries({ vram_used: vramUsed, vram_total: vramTotal, gtt_used: gttUsed, gtt_total: gttTotal }).map(([kind, value]) => [`sys/class/drm/${name}/device/mem_info_${kind}`, `${value}\n`]));

test("the one reader gives main and graphics memory without a subscriber and without the process scan", async () => {
  const m = await machine({ "proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 600 kB\n", ...card("card1", 500, 512, 1200, 3600), "sys/class/drm/card1-HDMI-A-1/status": "connected" });
  m.metrics.collectProcesses = () => assert.fail("the process scan was started");
  m.pressure.hasClosablePages("browser", true); while (!m.pressure.timer) await new Promise(setImmediate);
  clearTimeout(m.pressure.timer); await m.pressure.sample();
  assert.equal(m.emitted.length, 1, "an unchanged level woke every page again");
  const [name] = m.emitted[0]; const snapshot = m.pressure.current();
  assert.equal(snapshot.graphics.ratio, 1200 / 3600);
  assert.equal(name, "memory-pressure");
  assert.equal(snapshot.availableBytes, 600 * 1024);
  assert.deepEqual(snapshot.graphics, { card: "card1", usedBytes: 1200, limitBytes: 3600, ratio: 1200 / 3600 });
  assert.equal(m.metrics.timer, null, "reading the totals started the sampler");
  const [shown] = (await m.metrics.collectGpu()).cards;
  assert.deepEqual([shown.memoryUsedBytes, shown.memoryTotalBytes, shown.sharedUsedBytes, shown.sharedTotalBytes], [500, 512, 1200, 3600]);
  await m.done();
});

test("a full VRAM alone is not full graphics memory, and a driver without figures is unknown", () => {
  const of = (over) => ({ name: "card0", memoryUsedBytes: 8, memoryTotalBytes: 8, sharedUsedBytes: 1, sharedTotalBytes: 10, ...over });
  assert.equal(graphicsFill([of()]).ratio, 0.1);
  assert.equal(graphicsFill([of(), of({ name: "card1", sharedUsedBytes: 9 })]).card, "card1");
  assert.equal(graphicsFill([of({ sharedUsedBytes: null, sharedTotalBytes: null })]), null);
});

test("unreadable memory totals decide nothing instead of looking like full memory", async () => {
  const m = await machine({ "proc/vmstat": "pswpin 0\n" });
  m.pressure.pageHosts.add("browser"); await m.pressure.sample();
  assert.deepEqual(m.emitted, []);
  assert.ok(m.pressure.timer, "it doesn't look again");
  await m.done();
});

test("a healthy machine is looked at rarely, a tight one often", () => {
  const GiB = 1024 ** 3; const look = (level, available, limit) => nextLook({ level, availableBytes: available * GiB, effectiveLimitBytes: limit * GiB });
  assert.equal(look("normal", 6, 8), 15_000);
  assert.equal(look("normal", 1.2, 4), 5_000);
  assert.equal(look("conserve", 0.9, 4), 5_000);
  assert.equal(look("reclaim", 0.5, 4), 2_000);
});

test("without a hidden web page nothing is read and nothing is timed", async () => {
  const m = await machine({ "proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 600 kB\n" });
  const read = m.metrics.readTotals.bind(m.metrics); let reads = 0; m.metrics.readTotals = (...a) => { reads += 1; return read(...a); };
  await m.pressure.initialize?.(); await m.pressure.sample();
  assert.equal(reads, 0); assert.equal(m.pressure.timer, null);
  m.pressure.hasClosablePages("browser", true); while (!m.pressure.timer) await new Promise(setImmediate);
  m.pressure.hasClosablePages("browser", true); assert.equal(reads, 1, "the same answer again looks again");
  m.pressure.hasClosablePages("browser", false);
  assert.equal(m.pressure.timer, null); assert.equal(m.pressure.current(), null);
  await m.done();
});

test("graphics memory has its own limits, with slack on the way down, and no figures mean healthy", () => {
  assert.deepEqual([0.59, 0.60, 0.75, 0.88].map((r) => classifyGraphics(r)), ["normal", "conserve", "reclaim", "critical"]);
  assert.equal(classifyGraphics(0.72, "reclaim"), "reclaim");
  assert.equal(classifyGraphics(0.69, "reclaim"), "conserve");
  assert.equal(classifyGraphics(undefined, "critical"), "normal");
});

test("full graphics memory closes hidden tabs, but stops when that gives nothing back", () => {
  const sent = []; const tab = (id) => ({ id, lastActivatedAt: id });
  const service = new BrowserControllerService({ io: { on() {} }, getEventManager: () => ({ local: { on() {}, off() {} } }) });
  service.clients.set("w", { activeTabId: 99, tabs: [1, 2, 3, 4, 5, 6].map(tab), socket: { emit: (name, value) => sent.push(value.tabId) } });
  const look = (second, usedMB, graphicsLevel = "reclaim") => service.handleMemoryPressure({ level: graphicsLevel, graphicsLevel, reason: "graphics-memory", timestamp: 1e9 + second * 1000, availableRatio: 0.6, graphics: { usedBytes: usedMB * 1024 * 1024 } });
  assert.equal(look(0, 3000), true);
  assert.equal(look(10, 2900), true, "the first one helped");
  assert.equal(look(20, 2895), true, "one useless closing may be chance");
  assert.equal(look(30, 2890), false, "two are enough");
  assert.equal(look(40, 2990), false);
  assert.equal(sent.length, 3);
});
