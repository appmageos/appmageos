// MACHINES-PASS (2026-12-12): every number, address and log line on a component surface comes from the engine for that
// component, or says "Not available" (docs/usage.md, "What the component surfaces show"). Round 2 telemetry.
import { test, expect, describe, afterEach } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { IncusProvider } from "@appmage/app-sdk/compute";
import { incusCounters } from "../../system-ui-server/src/server/services/machines/providers/IncusProvider.js";
import { PodmanProvider, podmanCounters, decodePodmanLogStream } from "../src/server/services/machines/providers/PodmanProvider.js";
import { MetricsManager, deriveComponentMetrics } from "../src/server/services/machines/managers/MetricsManager.js";
import MachinesMetricsRpc from "../src/server/rpc/MachinesMetricsRpc.js";
import { MachinesMetricsView, describeMetrics, hardwareFormValues, changedHardware } from "../src/client/components/console/MachinesMetricsView.js";
import { MachinesLogsView } from "../src/client/components/console/MachinesLogsView.js";
import { MachinesConsoleView } from "../src/client/components/console/MachinesConsoleView.js";
import { terminalShellCommand, MachinesTerminalView } from "../src/client/components/console/MachinesTerminalView.js";

// One entry captured live from `libpod/containers/stats` (Podman 6.2.1, default VM, 2026-12-12): a busy rootless
// container with a 256 MiB limit and no per-container network counters.
const LIVE_PODMAN_ENTRY = { AvgCPU: 99.47, Name: "mpass-probe", CPU: 99.47, CPUNano: 92998746000, CPUSystemNano: 111033000, SystemNano: 1797094728336269916, MemUsage: 286720, MemLimit: 268435456, MemPerc: 0.1, Network: {}, BlockInput: 0, BlockOutput: 0, PIDs: 1 };

describe("engine counters: real values or null, never a stand-in 0", () => {
  test("Podman metrics come from libpod/containers/stats, not the Docker-shaped per-container endpoint", async () => {
    const p = new PodmanProvider({ socketPath: "/nonexistent" });
    const paths = [];
    p._request = async (_method, url) => { paths.push(url); return { Error: null, Stats: [LIVE_PODMAN_ENTRY] }; };
    const counters = await p.getMetrics("mpass-probe");
    expect(paths[0]).toContain("/libpod/containers/stats?containers=mpass-probe&stream=false");
    expect(counters).toEqual({ cpuTimeNs: 92998746000, clockNs: 1797094728336269916, memoryUsedBytes: 286720, memoryLimitBytes: 268435456, networkRxBytes: null, networkTxBytes: null });
  });

  test("Podman engine refusals throw instead of returning zeros", async () => {
    const p = new PodmanProvider({ socketPath: "/nonexistent" });
    p._request = async () => ({ Error: "no such container", Stats: null });
    await expect(p.getMetrics("gone")).rejects.toThrow("no such container");
  });

  test("Podman network counters add up the interfaces, loopback excluded", () => {
    const c = podmanCounters({ ...LIVE_PODMAN_ENTRY, Network: { eth0: { RxBytes: 100, TxBytes: 40 }, eth1: { RxBytes: 5, TxBytes: 2 }, lo: { RxBytes: 999, TxBytes: 999 } } });
    expect(c.networkRxBytes).toBe(105);
    expect(c.networkTxBytes).toBe(42);
  });

  test("Incus counters read cpu.usage, memory and non-loopback interfaces; missing memory is null", () => {
    const c = incusCounters({ cpu: { usage: 5e9 }, memory: { usage: 0 }, network: { lo: { type: "loopback", counters: { bytes_received: 9, bytes_sent: 9 } }, enp5s0: { counters: { bytes_received: 300, bytes_sent: 120 } } } });
    expect(c).toEqual({ cpuTimeNs: 5e9, clockNs: null, memoryUsedBytes: null, memoryLimitBytes: null, networkRxBytes: 300, networkTxBytes: 120, ipv4: null });
  });

  test("Incus metric failures throw instead of being swallowed into an error object", async () => {
    const p = new IncusProvider({ remoteConfigPaths: [] });
    p._request = async () => { throw new Error("instance not found"); };
    await expect(p.getMetrics("gone")).rejects.toThrow("instance not found");
  });
});

describe("per-component rates and the getSnapshot contract", () => {
  test("CPU and network rates come from two samples; the first sample is 'measuring'", () => {
    const first = { cpuTimeNs: 1e9, clockNs: 10e9, memoryUsedBytes: 64, memoryLimitBytes: 128, networkRxBytes: 1000, networkTxBytes: 0 };
    const second = { cpuTimeNs: 2e9, clockNs: 12e9, memoryUsedBytes: 70, memoryLimitBytes: 128, networkRxBytes: 3000, networkTxBytes: null };
    expect(deriveComponentMetrics(first, undefined)).toMatchObject({ cpuPercent: null, networkRxBytesPerSecond: null, measuring: true, memoryUsedBytes: 64 });
    expect(deriveComponentMetrics(second, first)).toEqual({ cpuPercent: 50, memoryUsedBytes: 70, memoryLimitBytes: 128, networkRxBytesPerSecond: 1000, networkTxBytesPerSecond: null, measuring: false });
  });

  function managerWith(component, getMetrics) {
    const components = new Map(component ? [[component.intent.id, component]] : []);
    const stateStore = { components, environments: new Map(), getComponent: id => components.get(id), updateComponentLive(id, live) { const c = components.get(id); if (c) c.live = { ...c.live, ...live }; } };
    let now = 0;
    const manager = new MetricsManager({ stateStore, eventBus: { publish() {} }, componentManager: { _getProvider: () => ({ getMetrics }) }, clock: () => (now += 2e9) });
    return { manager, stateStore };
  }

  test("sampleComponent asks the component's own engine and keeps unknown values null", async () => {
    let cpu = 0;
    const comp = { intent: { id: "c1", runtimeType: "incus-container", runtimeName: "am-c1-web" }, live: { health: "running" } };
    const { manager } = managerWith(comp, async name => { expect(name).toBe("am-c1-web"); cpu += 1e9; return { cpuTimeNs: cpu, clockNs: null, memoryUsedBytes: 1024, memoryLimitBytes: null, networkRxBytes: null, networkTxBytes: null }; });
    expect((await manager.sampleComponent("c1")).metrics).toMatchObject({ measuring: true, cpuPercent: null });
    const second = await manager.sampleComponent("c1");
    expect(second).toMatchObject({ available: true, metrics: { cpuPercent: 50, memoryUsedBytes: 1024, memoryLimitBytes: null, networkRxBytesPerSecond: null } });
  });

  test("a stopped component or an engine error is reported as unavailable, with no numbers", async () => {
    const stopped = managerWith({ intent: { id: "c2", runtimeType: "podman-container", runtimeName: "x" }, live: { health: "stopped" } }, async () => { throw new Error("must not be asked"); });
    expect(await stopped.manager.sampleComponent("c2")).toMatchObject({ available: false, reason: "not-running", metrics: null });
    const failing = managerWith({ intent: { id: "c3", runtimeType: "podman-container", runtimeName: "x" }, live: { health: "running" } }, async () => { throw new Error("socket refused"); });
    expect(await failing.manager.sampleComponent("c3")).toMatchObject({ available: false, reason: "engine-error", error: "socket refused", metrics: null });
  });

  test("getSnapshot refuses an unknown component instead of returning zeros", async () => {
    const { manager, stateStore } = managerWith(null, async () => ({}));
    const rpc = new MachinesMetricsRpc({}, { getService: async () => ({ metricsManager: manager, stateStore }) });
    await expect(rpc.getSnapshot({ componentId: "11111111-1111-4111-8111-111111111111" })).rejects.toThrow("not found");
  });
});

describe("the Metrics surface shows only the snapshot", () => {
  test("missing values read 'Not available'; no snapshot yet reads 'Measuring…'", () => {
    const view = describeMetrics({ available: true, metrics: { cpuPercent: 12.5, memoryUsedBytes: 64 * 1024 * 1024, memoryLimitBytes: null, networkRxBytesPerSecond: null, networkTxBytesPerSecond: 2048, measuring: false } });
    expect(view).toMatchObject({ cpu: "12.5%", memory: "64 MiB", network: { rx: "Not available", tx: "2 KiB/s" }, memoryBar: null });
    expect(describeMetrics(null).cpu).toBe("Measuring…");
    expect(describeMetrics({ available: false, reason: "not-running" })).toMatchObject({ cpu: "Not available", note: "Not running" });
  });

  test("the hardware form shows the stored allocation and Apply sends only changed fields", () => {
    const stored = hardwareFormValues({ hardware: { cpu: { cores: 3 }, memory: { sizeBytes: 512 * 1024 * 1024 } } });
    expect(stored).toEqual({ cpuCores: 3, memoryMb: 512, diskGb: null });
    expect(hardwareFormValues({})).toEqual({ cpuCores: null, memoryMb: null, diskGb: null });
    expect(changedHardware(stored, "3", "512")).toEqual({});
    expect(changedHardware(stored, "4", "512")).toEqual({ cpuCores: 4 });
    expect(changedHardware({ cpuCores: null, memoryMb: null }, "", "")).toEqual({});
  });

  const priorDocument = globalThis.document;
  const priorSetInterval = globalThis.setInterval;
  const priorClearInterval = globalThis.clearInterval;
  const priorRaf = globalThis.requestAnimationFrame;
  afterEach(() => {
    globalThis.document = priorDocument;
    globalThis.setInterval = priorSetInterval;
    globalThis.clearInterval = priorClearInterval;
    globalThis.requestAnimationFrame = priorRaf;
  });

  function fakeDom() {
    const listeners = new Map();
    const element = () => {
      const el = {
        style: {}, dataset: {}, children: [], innerHTML: "", textContent: "", className: "",
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        appendChild(child) { this.children.push(child); return child; }, append() {}, prepend() {}, insertBefore: child => child,
        remove() {}, addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null,
        querySelector: () => null, querySelectorAll: () => [], contains: () => false, focus() {}
      };
      return el;
    };
    globalThis.document = {
      createElement: element, body: element(), fullscreenElement: null,
      addEventListener(type, fn) { listeners.set(type, (listeners.get(type) || new Set()).add(fn)); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); }
    };
    globalThis.requestAnimationFrame = fn => fn();
    return { listeners, element, count: () => [...listeners.values()].reduce((n, set) => n + set.size, 0) };
  }

  test("the view polls MachinesMetricsRpc.getSnapshot for its component, never SystemRpc, and stops on destroy", async () => {
    const dom = fakeDom();
    const timers = new Set();
    globalThis.setInterval = fn => { const id = { fn }; timers.add(id); return id; };
    globalThis.clearInterval = id => timers.delete(id);
    const calls = [];
    const host = { t: s => s, rpc: async (method, params) => { calls.push([method, params]); return { available: true, metrics: { cpuPercent: 1, measuring: false } }; }, drillIntoComponent() {} };
    const view = new MachinesMetricsView(host, { showCapabilityBar: false });
    view.mount(dom.element());
    view.setComponent({ id: "c1", name: "web", live: { health: "running" } });
    await Promise.resolve();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([method, params]) => method === "MachinesMetricsRpc.getSnapshot" && params.componentId === "c1")).toBe(true);
    expect(timers.size).toBe(1);
    view.destroy();
    expect(timers.size).toBe(0);
    expect(dom.count()).toBe(0);
  });

  test("the rendered hardware form carries the stored allocation, not 2 cores / 2048 MB defaults", () => {
    const dom = fakeDom();
    globalThis.setInterval = () => ({});
    globalThis.clearInterval = () => {};
    const view = new MachinesMetricsView({ t: s => s, rpc: async () => null, drillIntoComponent() {} }, { showCapabilityBar: false });
    view.mount(dom.element());
    view.setComponent({ id: "c1", name: "web", runtimeType: "incus-container", hardware: { cpu: { cores: 3 }, memory: { sizeBytes: 512 * 1024 * 1024 } }, live: { health: "stopped" } });
    const html = view.container.children.map(child => child.innerHTML).join("");
    expect(html).toMatch(/id="comp-hw-cpu"[^>]*value="3"/u);
    expect(html).toMatch(/id="comp-hw-mem"[^>]*value="512"/u);
    expect(html).not.toContain("10.0.3.15");
    view.destroy();
  });

  test("re-rendering a surface does not pile up capability-bar document listeners", () => {
    const dom = fakeDom();
    globalThis.setInterval = () => ({});
    globalThis.clearInterval = () => {};
    const host = { t: s => s, rpc: async () => null, drillIntoComponent() {}, runCommand() {} };
    const metrics = new MachinesMetricsView(host);
    metrics.mount(dom.element());
    metrics.setComponent({ id: "c1", name: "web", runtimeType: "podman-container", live: { health: "running" } });
    metrics.render();
    metrics.render();
    // fullscreenchange (1) + one capability bar's mousemove and click (2)
    expect(dom.count()).toBe(3);
    metrics.destroy();
    expect(dom.count()).toBe(0);

    const consoleView = new MachinesConsoleView({ ...host, rpc: async () => ({}) });
    consoleView.component = { id: "v1", name: "vm", runtimeType: "incus-vm", live: { health: "stopped" } };
    consoleView.container = dom.element();
    consoleView.render();
    consoleView.render();
    expect(dom.listeners.get("mousemove")?.size).toBe(1);
  });
});

describe("logs, terminal and addresses are the component's own", () => {
  test("the Logs surface shows the engine's lines, and on failure a notice, never made-up lines", async () => {
    const view = new MachinesLogsView({ t: s => s, rpc: async (id, input) => { expect(id).toBe("MachinesComponentRpc.getLogs"); expect(input.id).toBe("c1"); return "hello\nworld\n"; } });
    view.component = { id: "c1", name: "web" };
    await view.fetchLogs();
    expect(view.logs.map(entry => entry.message)).toEqual(["hello", "world"]);
    const failing = new MachinesLogsView({ t: s => s, refusal: (_error, otherwise) => otherwise, rpc: async () => { throw new Error("engine down"); } });
    failing.component = { id: "c1", name: "web", live: { health: "running" } };
    await failing.fetchLogs();
    expect(failing.logs).toEqual([]);
    expect(failing.notice).toBe("The log could not be read. It is tried again while the machine runs.");
  });

  test("Podman multiplexed log frames decode to the container's text", () => {
    const frame = (stream, text) => { const body = Buffer.from(text); const head = Buffer.alloc(8); head[0] = stream; head.writeUInt32BE(body.length, 4); return Buffer.concat([head, body]); };
    expect(decodePodmanLogStream(Buffer.concat([frame(1, "out line\n"), frame(2, "err line\n")]))).toBe("out line\nerr line\n");
    expect(decodePodmanLogStream(Buffer.from("plain tty text\n"))).toBe("plain tty text\n");
  });

  test("the terminal uses only a valid runtime name, quoted, and never the display name or a start", () => {
    const cmd = terminalShellCommand({ runtimeType: "podman-container", runtimeName: "am-1234abcd-web", name: "web; touch /tmp/pwned" });
    expect(cmd).toContain("'am-1234abcd-web'");
    expect(cmd).not.toContain("pwned");
    expect(cmd).not.toMatch(/podman start|incus start/u);
    expect(() => terminalShellCommand({ runtimeType: "incus-vm", runtimeName: "x$(id)", name: "x" })).toThrow("no valid runtime name");
    expect(() => terminalShellCommand({ runtimeType: "incus-vm", name: "dev" })).toThrow("no valid runtime name");
    expect(() => terminalShellCommand({ runtimeType: "something-else", runtimeName: "am-1" })).toThrow("No terminal");
  });

  test("opening the terminal never puts the display name into the PTY command", async () => {
    const commands = [];
    const host = { t: s => s, rpc: async (method, params) => { if (method === "TerminalRpc.createSession") { commands.push(params.command); return { id: "s1" }; } return {}; } };
    const view = new MachinesTerminalView(host);
    view.component = { id: "c1", name: "web; touch /tmp/pwned", runtimeName: "am-1234abcd-web", runtimeType: "incus-container", live: { health: "running" } };
    view.terminalSurface = { prepare: async () => {}, connect: async () => {}, scheduleFit() {}, focus() {}, terminal: { write() {} } };
    await view.connectPty(true);
    expect(commands.length).toBe(1);
    expect(commands[0]).not.toContain("pwned");
    expect(commands[0]).not.toMatch(/incus start/u);
  });

  test("no component surface carries the made-up address 10.0.3.15", async () => {
    const dir = path.join(import.meta.dir, "../src/client/components");
    for (const file of ["views/MachinesLaunchpadView.js", "views/MachinesEnvironmentView.js", "console/MachinesMetricsView.js", "console/MachinesLogsView.js"]) {
      expect(await readFile(path.join(dir, file), "utf8")).not.toContain("10.0.3.15");
    }
  });

  test("an Incus wait that times out with the operation still Running is pending, not success", async () => {
    const p = new IncusProvider({ remoteConfigPaths: [] });
    p._request = async () => ({ status: "Running" });
    await expect(p.waitOperation("/1.0/operations/x", 1)).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    p._request = async () => ({ status: "Success" });
    expect((await p.waitOperation("x", 1)).status).toBe("Success");
  });
});
