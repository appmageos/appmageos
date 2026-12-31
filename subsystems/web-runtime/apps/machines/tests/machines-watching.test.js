// Looking at a running machine. "Live Logs" were read once; clearing them brought them back; Copy took lines the filter
// hid; an engine's own words stood in the window; the Assistant could not read what a machine uses, its address or why it
// failed; and a display whose viewer never started counted as open: black, with keys and screenshots that did nothing.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { linesAfter, MachinesLogsView } from "../src/client/components/console/MachinesLogsView.js";
import { describeMetrics } from "../src/client/components/console/MachinesMetricsView.js";
import { MachinesConsoleView } from "../src/client/components/console/MachinesConsoleView.js";
import MachinesConsoleRpc from "../src/server/rpc/MachinesConsoleRpc.js";
import { ConsoleManager } from "../src/server/services/machines/managers/ConsoleManager.js";
import { formDom } from "./helpers/form-dom.js";
import { machinesWindow } from "./helpers/machines-window.js";

describe("logs", () => {
  const before = { document: globalThis.document, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
  let dom, copied;
  beforeEach(() => {
    dom = formDom(); copied = [];
    globalThis.document = Object.assign(dom.document, { addEventListener() {}, removeEventListener() {} });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async text => { copied.push(text); } } } });
  });
  afterEach(() => { globalThis.document = before.document; Object.defineProperty(globalThis, "navigator", before.navigator); });

  test("new lines arrive, cleared ones stay away, and Copy takes what is shown", async () => {
    let log = "one\ntwo error\n";
    const view = new MachinesLogsView({ t: text => text, refusal: (_e, otherwise) => otherwise, rpc: async () => log });
    view.container = dom.container;
    view.component = { id: "c1", name: "web", live: { health: "running" } };
    view.render();
    await view.fetchLogs();
    expect(view.pollTimer === null).toBe(true);
    view.follow();
    expect(view.pollTimer === null).toBe(false);
    view.filterSeverity = "error";
    await dom.container.querySelector(".action-copy").fire("click");
    expect(copied).toEqual(["two error"]);
    view.filterSeverity = "all";
    await dom.container.querySelector(".action-clear").fire("click");
    await view.fetchLogs();
    expect(view.logs).toEqual([]);
    log += "three\n";
    await view.fetchLogs();
    expect(view.logs.map(line => line.message)).toEqual(["three"]);
    view.destroy();
    expect(view.pollTimer).toBe(null);
  });

  test("the end of one log is found in the next answer, also when its beginning is gone", () => {
    expect(linesAfter(["a", "b", "c"], ["b", "c", "d"])).toEqual(["d"]);
    expect(linesAfter(["a", "b"], ["x", "y"])).toEqual(["x", "y"]);
    expect(linesAfter(null, ["x"])).toEqual(["x"]);
  });
});

test("the usage says in a sentence that it could not be read, not in an engine's words", () => {
  expect(describeMetrics({ available: false, reason: "engine-error", error: "dial unix /run/x: connect" }).note).toBe("The usage could not be read. It is tried again every 2 seconds.");
});

test("the Assistant reads what a machine uses, its address, what is wrong with it and which USB devices there are", async () => {
  const samples = [{ health: "running", available: true, metrics: { measuring: true, cpuPercent: null } }, { health: "running", available: true, metrics: { measuring: false, cpuPercent: 12 } }];
  const w = await machinesWindow({ db: { environments: [{ id: "env", name: "Default", isDefault: true, policies: { quotas: { maxCpuCores: 4 } } }],
    components: [{ id: "c1", name: "web", environmentId: "env", runtimeType: "incus-vm", live: { health: "running", ipv4: "10.0.0.5" } }, { id: "c2", name: "old", environmentId: "env", runtimeType: "incus-vm", live: { health: "error", errorCode: "DISK_MISSING", error: "raw" } }] },
    handlers: { "MachinesMetricsRpc.getSnapshot": () => samples.shift(), "MachinesComponentRpc.listDevices": ({ id }) => ({ id, devices: [], can: ["usb"] }), "SystemRpc.getHardwareInventory": () => ({ usb: [{ description: "Bus 001 Device 004: ID 1050:0407 Security key" }] }) } });
  expect((await w.run("machines.component.metrics.read", { id: "c1" })).result).toMatchObject({ available: true, metrics: { cpuPercent: 12 } });
  const [web, old] = w.read("machines.inventory", { kind: "components" }).rows;
  expect(web).toMatchObject({ address: "10.0.0.5", box: false });
  expect(web.problem).toBeUndefined();
  expect(old).toMatchObject({ errorCode: "DISK_MISSING", problem: expect.stringContaining("disk of this machine") });
  expect(w.read("machines.inventory", { kind: "environments" }).rows[0].policies.quotas).toEqual({ maxCpuCores: 4 });
  expect((await w.run("machines.component.devices.list", { id: "c1" })).result.usbHere).toEqual([{ id: "1050:0407", name: "Security key" }]);
});

describe("the display", () => {
  test("a viewer that never starts is not a session: its place on the screen is given back and the window hears about it", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "viewer-"));
    try {
      for (const [name, script, tries] of [["ends", "#!/bin/sh\nexit 1\n", 30], ["hangs", "#!/bin/sh\nexec sleep 20\n", 3]]) {
        const viewerBin = path.join(folder, name);
        await writeFile(viewerBin, script, { mode: 0o755 });
        const asked = [];
        const compositor = { call: async (method, params) => { asked.push([method.split("/").pop(), params.slotId]); return { token: "test-token-without-a-viewer" }; } };
        const manager = new ConsoleManager({ viewerBin, viewerTries: tries, appServer: { getService: async () => compositor } });
        await expect(manager.startNativeSession({ componentId: "c1", vmName: "am-vm" })).rejects.toMatchObject({ code: "VIEWER_NOT_STARTED" });
        expect(asked).toEqual([["create-slot", "slot-native-c1"], ["destroy-slot", "slot-native-c1"]]);
        expect(manager.nativeSessions.size).toBe(0);
      }
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  test("a window that closes ends its displays, also one that is still starting, and no other's; one that only connects again keeps them", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "viewer-")), before = process.env.XDG_RUNTIME_DIR;
    try {
      process.env.XDG_RUNTIME_DIR = folder;
      await mkdir(path.join(folder, "appmage", "spice"), { recursive: true });
      const viewerBin = path.join(folder, "viewer");
      await writeFile(viewerBin, "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
      let count = 0;
      const gone = [], asked = async (method, params) => { if (method.endsWith("destroy-slot")) gone.push(params.slotId); return { token: `t${count += 1}` }; };
      const clients = new Map();
      const consoleManager = new ConsoleManager({ viewerBin, viewerTries: 30, backWithinMs: 30, appServer: { getService: async () => ({ call: asked, clients }) } });
      const appServer = { getService: async () => ({ consoleManager, componentManager: { getComponent: async id => ({ id, runtimeType: "incus-vm", runtimeName: `am-${id}` }) } }) };
      const open = (id, ready = true) => {
        const socket = Object.assign(new EventEmitter(), { id: `window-${id}` });
        clients.set(socket.id, { controllerInstanceId: `page-${id}`, socket });
        const rpc = new MachinesConsoleRpc({ socket }, appServer);
        rpc.socket = socket;
        if (ready) writeFile(path.join(folder, "appmage", "spice", `control-t${count + 1}.sock`), "");
        return { socket, started: rpc.startNativeSession({ componentId: id }) };
      };
      const one = open("one"); await one.started;
      const two = open("two"); await two.started;
      const viewers = [...consoleManager.nativeSessions.values()].map(session => session.proc);
      one.socket.emit("disconnect");
      await new Promise(resolve => viewers[0].once("exit", resolve));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect([...consoleManager.nativeSessions.keys()]).toEqual(["native-two"]);
      expect(gone).toEqual(["slot-native-one"]);
      const three = open("three", false);
      setTimeout(() => { three.socket.emit("disconnect"); writeFile(path.join(folder, "appmage", "spice", "control-t4.sock"), ""); }, 150);
      await expect(three.started).rejects.toMatchObject({ code: "VIEWER_NOT_STARTED" });
      expect([...consoleManager.nativeSessions.keys()]).toEqual(["native-two"]);
      const again = Object.assign(new EventEmitter(), { id: "window-two-again" });
      clients.delete("window-two"); clients.set(again.id, { controllerInstanceId: "page-two", socket: again });
      two.socket.emit("disconnect");
      await new Promise(resolve => setTimeout(resolve, 120));
      expect([...consoleManager.nativeSessions.keys()]).toEqual(["native-two"]);
      clients.delete(again.id);
      again.emit("disconnect");
      await new Promise(resolve => viewers[1].once("exit", resolve));
    } finally {
      if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before;
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("a viewer that ends late, after the display was opened again, doesn't take the new one with it", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "viewer-")), before = process.env.XDG_RUNTIME_DIR;
    let manager;
    try {
      process.env.XDG_RUNTIME_DIR = folder;
      await mkdir(path.join(folder, "appmage", "spice"), { recursive: true });
      const viewerBin = path.join(folder, "viewer");
      await writeFile(viewerBin, "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
      for (const token of ["t1", "t2"]) await writeFile(path.join(folder, "appmage", "spice", `control-${token}.sock`), "");
      let count = 0;
      manager = new ConsoleManager({ viewerBin, appServer: { getService: async () => ({ call: async method => (method.endsWith("create-slot") ? { token: `t${count += 1}` } : {}) }) } });
      manager.sendControlCommand = async () => ({ ok: true }); // it answers "quit" and takes its time to end
      await manager.startNativeSession({ componentId: "c1", vmName: "am-vm" });
      const old = manager.nativeSessions.get("native-c1").proc;
      await manager.startNativeSession({ componentId: "c1", vmName: "am-vm" });
      const ended = new Promise(resolve => old.once("exit", resolve));
      old.kill("SIGTERM");
      await ended;
      expect(manager.nativeSessions.get("native-c1")?.token).toBe("t2");
    } finally {
      for (const session of manager?.nativeSessions.values() || []) session.proc.kill("SIGTERM");
      if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before;
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("the display as a video sends both key combinations, and says what it can't do", async () => {
    const sent = [], said = [];
    const view = new MachinesConsoleView({ t: text => text, alertDialog: async text => { said.push(text); } });
    view.component = { id: "v1" };
    await view.sendKeyCombo("ctrl-alt-backspace");
    expect(said).toEqual(["The display isn't connected, so the keys were not sent."]);
    view.dataChannel = { readyState: "open", send: text => sent.push(JSON.parse(text)) };
    await view.sendKeyCombo("ctrl-alt-backspace");
    expect(sent.map(key => key.keyval)).toEqual([0xffe3, 0xffe9, 0xff08]);
    await view.takeScreenshot();
    expect(said).toHaveLength(2);
  });
});
