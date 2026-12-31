import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SystemMetricsService, { classifyProcess, parseCpuLine, parseDiskStats, parseNetworkStats, parsePidStat } from "../src/server/services/SystemMetricsService.js";

test("metrics parsers handle process names with spaces and stable start times", () => {
  const parsed = parsePidStat("42 (WebKit Web Process) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 1900 20 30");
  assert.equal(parsed.pid, 42);
  assert.equal(parsed.name, "WebKit Web Process");
  assert.equal(parsed.state, "S");
  assert.equal(parsed.starttime, 1900);
  assert.deepEqual(parseCpuLine("cpu  10 2 3 100 5 1 2 0"), { idle: 105, active: 18, steal: 0, total: 123 });
});

test("process classification understands AppMage, Windows, Android and cgroup workloads", () => {
  assert.equal(classifyProcess({ name: "wine64", cmd: "program.exe", uid: 1000 }).kind, "windows");
  assert.equal(classifyProcess({ name: "waydroid", cmd: "", cgroup: "waydroid-container", uid: 1000 }).kind, "android");
  assert.equal(classifyProcess({ name: "WebKitWebProcess", cmd: "", uid: 1000 }).name, "AppMage Desktop");
  assert.equal(classifyProcess({ name: "worker", cmd: "", cgroup: "/app.slice/example.service", uid: 1000 }).id, "example.service");
  assert.deepEqual(classifyProcess({ name: "Isolated Web Co", cmd: "/usr/lib/firefox/firefox -contentproc", cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/run-p173861-i173321.service", uid: 1000 }), { id: "executable:firefox:1000", name: "firefox", kind: "native", icon: "application" });
  assert.deepEqual(classifyProcess({ name: "bwrap", cmd: "/usr/bin/bwrap", cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-org.mozilla.firefox-123.scope", uid: 1000 }), { id: "flatpak:org.mozilla.firefox", name: "firefox", kind: "flatpak", icon: "box" });
});

test("disk and network parsers preserve cumulative kernel counters", () => {
  assert.deepEqual(parseNetworkStats("Inter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n eth0: 1024 1 0 0 0 0 0 0 2048 2 0 0 0 0 0 0\n lo: 99 1 0 0 0 0 0 0 99 1 0 0 0 0 0 0\n"), [
    { name: "eth0", receivedBytes: 1024, transmittedBytes: 2048 }
  ]);
  assert.deepEqual(parseDiskStats("8 0 sda 1 0 4 0 2 0 8 0 0 12 0 0 0 0 0", name => name === "sda"), [
    { name: "sda", readBytes: 2048, writtenBytes: 4096, busyMs: 12 }
  ]);
});

test("metrics service is demand-driven, bounded and never overlaps samples", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-metrics-"));
  await fs.promises.mkdir(path.join(root, "pressure"));
  await Promise.all([
    fs.promises.writeFile(path.join(root, "stat"), "cpu  10 0 5 100 0 0 0 0\n"),
    fs.promises.writeFile(path.join(root, "meminfo"), "MemTotal: 1000 kB\nMemAvailable: 600 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n"),
    fs.promises.writeFile(path.join(root, "uptime"), "120.00 50.00\n"),
    fs.promises.writeFile(path.join(root, "loadavg"), "0.10 0.20 0.30 1/100 1\n"),
    ...["cpu", "memory", "io"].map(name => fs.promises.writeFile(path.join(root, "pressure", name), "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"))
  ]);
  const emissions = [];
  const service = new SystemMetricsService({ io: { emit: (...args) => emissions.push(args) } }, { procRoot: root });
  assert.equal(service.timer, null);
  service.subscribe({ consumerId: "test", intervalMs: 1000 });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(emissions.length, 1);
  assert.equal(emissions[0][0], "system-metrics-snapshot");
  assert.equal(emissions[0][1].history.length, 1, "live metrics event omitted chart history");
  assert.equal(emissions[0][1].history[0], emissions[0][1].summary);
  assert.equal(service.snapshot.summary.memory.usedBytes, 400 * 1024);
  assert.equal(service.history.length, 1);
  service.unsubscribe("test");
  assert.equal(service.timer, null);
  await service.destroy();
  await fs.promises.rm(root, { recursive: true, force: true });
});

test("slow hardware sampling cannot delay the core metrics lane or overlap itself", async () => {
  const service = new SystemMetricsService({ io: { emit() {} } }, { procRoot: "/path/that/does/not/exist", sysRoot: "/path/that/does/not/exist" });
  let calls = 0;
  let release;
  service.collectHardware = () => { calls += 1; return new Promise(resolve => { release = resolve; }); };
  service.collectGpu = async () => ({ available: false, cards: [] });
  const started = performance.now();
  await service.collect(false);
  assert.ok(performance.now() - started < 100, "core sample waited for the hardware lane");
  service.refreshSlowMetrics(Date.now() + 20_000);
  assert.equal(calls, 1, "overlapping hardware sample was started");
  release({ temperatures: [], fans: [], powerSensors: [], batteries: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.hardwareSampling, false);
  await service.destroy();
});

test("Task Manager attributes exact runtime groups without mixing Wine Boxes or host commands", async () => {
  const calls = [];
  const service = new SystemMetricsService({ io: { emit() {} }, getService: async name => {
    calls.push(name);
    return { boxManager: { processGroups: () => new Map([
      ["a".repeat(64), { id: "box:one", name: "work", kind: "box" }],
      ["b".repeat(64), { id: "box:two", name: "games", kind: "box" }],
      ["waydroid", { id: "box:three", name: "phone", kind: "box" }]
    ]) } };
  } });
  const item = (pid, cgroup) => ({ pid, cgroup, uid: 1000, cpu: 1, mem: 5, name: "worker", cmd: "wine app.exe" });
  const host = item(1, "/example.service");
  await service.attributeBoxProcesses([host]);
  assert.deepEqual(calls, []);
  const scope = id => "/user.slice/libpod-" + id.repeat(64) + ".scope";
  const rows = [host, item(2, scope("a")), item(3, scope("a") + "/child"), item(4, scope("b")),
    item(5, scope("b") + "-other"), item(6, "/system.slice/waydroid-container.service")];
  await service.attributeBoxProcesses(rows);
  assert.equal(calls.length, 1);
  const groups = await service.groupApplications(rows);
  const pids = id => groups.find(group => group.id === id)?.pids;
  assert.deepEqual(pids("box:one"), [2, 3]);
  assert.deepEqual(pids("box:two"), [4]);
  assert.deepEqual(pids("box:three"), [6]);
  assert.deepEqual(pids("example.service"), [1]);
  await service.destroy();
});

test("application groups reuse registry names and icon identities", async () => {
  const service = new SystemMetricsService({
    io: { emit() {} },
    getService: async () => ({ getApps: async () => [{ id: "firefox", name: "Firefox", icon: "firefox" }] })
  });
  const groups = await service.groupApplications([{ pid: 42, cpu: 1, memoryBytes: 1024, application: { id: "executable:firefox:1000", name: "firefox", kind: "native", icon: "application" } }]);
  assert.equal(groups[0].name, "Firefox");
  assert.equal(groups[0].appIcon, "firefox");
  await service.destroy();
});

test("Task Manager consumes the shared stream without ps, polling, or full table replacement", () => {
  const rpc = fs.readFileSync(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
  const client = fs.readFileSync(new URL("../../task-manager/src/client/components/OsTaskManagerApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(rpc, /ps -eo pid,ppid/);
  assert.match(client, /system-metrics-snapshot/);
  assert.doesNotMatch(client, /setInterval\([^)]*backgroundUpdate/);
  assert.doesNotMatch(client, /tbody\.innerHTML/);
  assert.match(client, /requestAnimationFrame/);
  assert.match(client, /static styles = `\$\{OsAppShellBase\.styles\}/);
  assert.match(client, /\/assets\/icons\?name=/);
  assert.match(client, /updateTelemetryChart/);
  assert.doesNotMatch(client, /class="tm-perf-chart"[^>]*viewBox/);
  assert.match(client, /aria-sort/);
  assert.match(client, /updateSortIndicators\(kind\)/);
  assert.match(client, /direction === "asc" \? "ascending" : "descending"/);
  assert.match(client, /requestElevationForApp\(/);
  assert.match(client, /addEventListener\("contextmenu"/);
  assert.match(client, /event\.preventDefault\(\)/);
  assert.match(client, /if \(this\.activeTab === "performance"\) this\.updatePerformance\(\)/);
  assert.doesNotMatch(client, /\.tm-page\[data-page="processes"\][^{]*\{[^}]*overflow:\s*auto/);
  const chart = fs.readFileSync(new URL("../src/client/components/charts/OsTelemetryChart.js", import.meta.url), "utf8");
  assert.match(chart, /document\.createElement\("canvas"\)/);
  assert.match(chart, /canvas\.getContext\("2d"\)/);
  assert.doesNotMatch(chart, /setInterval|requestAnimationFrame/);
  assert.match(client, /data-table="services"/);
});

test("session runtime registers metrics and control-plane apps use strict singleton windows", async () => {
  const registry = fs.readFileSync(new URL("../src/server/services/DesktopAppRegistryService.js", import.meta.url), "utf8");
  const { BUILTIN_APPS } = await import("../src/server/services/DesktopAppRegistryService.js");
  // Services are auto-discovered (see services.js), not explicitly
  // registerService()'d -- assert the actual registration outcome instead
  // of grepping registerService() source text.
  const { ServiceRegistry } = await import("../../user-session-server/src/session/ServiceRegistry.js");
  const { registerAllServices } = await import("../../user-session-server/src/session/services.js");
  const serviceRegistry = new ServiceRegistry();
  await registerAllServices(serviceRegistry);
  assert.ok(serviceRegistry.hasService("SystemMetricsService"), "missing SystemMetricsService registration");
  for (const id of ["Settings", "AppCenter", "TaskManager"]) {
    const matches = BUILTIN_APPS.filter(app => app.id === `org.appmage.${id}`);
    assert.equal(matches.length, 1, `one authoritative registry entry for ${id}`);
    assert.equal(matches[0].launchPolicy, "singleton", `${id} preserves singleton launch policy`);
  }
  assert.match(registry, /app\.launchPolicy === "singleton"/);
});

test("monitor widgets share telemetry and applet properties use the OS context overlay", () => {
  const canvas = fs.readFileSync(new URL("../../desktop-shell/src/client/components/desktop/OsDesktopCanvas.js", import.meta.url), "utf8");
  const applet = fs.readFileSync(new URL("../../desktop-shell/src/client/components/applets/SystemMonitorApplet.js", import.meta.url), "utf8");
  assert.match(canvas, /systemgraphs:/);
  assert.match(canvas, /updateTelemetryChart\(this,`widget:/);
  assert.match(canvas, /\["system", "systemgraphs"\]\.includes/);
  assert.match(canvas, /new Set\(\["clock", "notes", "system", "systemgraphs", \.\.\.installed/);
  assert.match(canvas, /system-widget-grid/);
  assert.match(canvas, /system-widget-skeleton/);
  assert.match(canvas, /dataset\.systemRenderKey/);
  assert.doesNotMatch(canvas, /Connecting to system monitor…/);
  assert.match(applet, /toggleShellOverlay\("systemmonitor"\)/);
  assert.match(applet, /addEventListener\("contextmenu", triggerToggle\)/);
});

test("all-user inventory and cross-user process control require the typed elevation path", () => {
  const rpc = fs.readFileSync(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
  const subsystem = fs.readFileSync(new URL("../src/server/services/SubsystemService.js", import.meta.url), "utf8");
  const agent = fs.readFileSync(new URL("../../../session-agent/src/main.rs", import.meta.url), "utf8");
  const rootd = fs.readFileSync(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-dbus-server.py", import.meta.url), "utf8");
  const systemControl = fs.readFileSync(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_control.py", import.meta.url), "utf8");
  const table = fs.readFileSync(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_dbus_server/authorization.py", import.meta.url), "utf8");
  assert.match(rpc, /watchApproval\(context[\s\S]{0,300}system\.monitor\.all/);
  assert.match(rpc, /params\.allProcesses && !await this\.watchApproval\(context, true\)\) throw/);
  assert.match(rpc, /const user = await listManager\("user"\)/);
  assert.match(rpc, /const system = await listManager\("system"\)/);
  assert.match(rpc, /\["kill-process", String\(pid\), String\(signal\)\]/);
  assert.match(subsystem, /PRIVILEGED_COMMANDS[^\n]+"kill-process"/);
  assert.match(agent, /"kill-process"[\s\S]+"KillProcess"/);
  assert.match(rootd, /def KillProcess[\s\S]+self\.system_control\.kill_process/);
  assert.match(table, /"KillProcess": administrator\("org\.appmage\.system-monitor\.control", "system\.monitor\.all"\)/);
  assert.doesNotMatch(systemControl, /shell=True/);
});

test("freed graphics memory the driver keeps counts as available", async () => {
  const { memoryTotals } = await import("../src/server/services/SystemMetricsService.js");
  const kb = 1024;
  assert.deepEqual(memoryTotals({ MemTotal: "7449600 kB", MemAvailable: "1929260 kB", GPUReclaim: "2446404 kB" }),
    { totalBytes: 7449600 * kb, availableBytes: (1929260 + 2446404) * kb });
  assert.equal(memoryTotals({ MemTotal: "1000 kB", MemAvailable: "600 kB" }).availableBytes, 600 * kb, "a kernel without the line");
  assert.equal(memoryTotals({ MemTotal: "1000 kB", MemAvailable: "900 kB", GPUReclaim: "300 kB" }).availableBytes, 1000 * kb, "never more than there is");
});

test("the computer's battery is found by its type, whatever it is called, and a mouse's battery is not the computer's", async () => {
  const sysRoot = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-power-"));
  const supply = (name, values) => {
    const folder = path.join(sysRoot, "class/power_supply", name);
    fs.mkdirSync(folder, { recursive: true });
    for (const [file, value] of Object.entries(values)) fs.writeFileSync(path.join(folder, file), `${value}\n`);
  };
  try {
    const service = new SystemMetricsService({});
    service.sysRoot = sysRoot;
    supply("hidpp_battery_0", { type: "Battery", scope: "Device", status: "Discharging", capacity: 7 });
    const withMouse = await service._readPowerState();
    assert.deepEqual([withMouse.battery.available, withMouse.externalPower.online], [false, true]);
    supply("macsmc-battery", { type: "Battery", scope: "System", status: "Discharging", capacity: 12 });
    supply("macsmc-ac", { type: "Mains", online: 0 });
    const laptop = await service._readPowerState();
    assert.deepEqual((await service.collectHardware()).batteries.map(({ name }) => name), ["macsmc-battery"]);
    assert.deepEqual([laptop.battery.available, laptop.battery.percentage, laptop.battery.charging, laptop.externalPower.online], [true, 12, false, false]);
  } finally { fs.rmSync(sysRoot, { recursive: true, force: true }); }
});

test("an app installed while the sampler runs gets its name, also after the list could not be read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let apps = null;
  const service = new SystemMetricsService({ io: { emit() {} }, getService: async () => ({ getApps: async () => { if (!apps) throw new Error("not ready"); return apps; } }) }, {});
  const name = async () => (await service.groupApplications([{ pid: 42, cpu: 1, memoryBytes: 1, application: { id: "executable:gimp:1000", name: "gimp", kind: "native" } }]))[0].name;
  assert.equal(await name(), "gimp");
  apps = [{ id: "gimp", name: "Image Editor" }];
  t.mock.timers.tick(10_000);
  assert.equal(await name(), "Image Editor");
});
