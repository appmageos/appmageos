// The address of a running machine stayed "Not available": only an interface called eth0 was looked at (a VM's is enp5s0), and
// only at the moment the machine started, before it had one. docs/usage.md, "Network address".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { incusAddress } from "@appmage/app-sdk/compute";
import MachinesService from "../src/server/services/MachinesService.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const inet = (address, scope = "global") => ({ family: "inet", address, scope });
const NETWORK = {
  lo: { type: "loopback", addresses: [inet("127.0.0.1", "local")] },
  docker0: { type: "broadcast", host_name: "", addresses: [inet("172.17.0.1")] },
  enp5s0: { type: "broadcast", host_name: "tap1a2b", addresses: [{ family: "inet6", address: "fe80::1", scope: "link" }, inet("10.20.30.40")] }
};

test("the address is the machine's own, whatever the guest calls the interface", () => {
  expect(incusAddress({ network: NETWORK })).toBe("10.20.30.40");
  expect(incusAddress({ network: { eth0: { addresses: [inet("10.0.0.5")] } } })).toBe("10.0.0.5");
  expect(incusAddress({ network: { lo: NETWORK.lo, enp5s0: { host_name: "tap", addresses: [inet("169.254.3.4", "link")] } } })).toBe(null);
  expect(incusAddress({ network: null })).toBe(null);
});

describe("a running machine's address", () => {
  let dir, incus, service, comp;
  const live = () => service.stateStore.getComponent(comp.id).live;
  const until = async (check) => { for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); };
  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `machines-address-${crypto.randomUUID()}`);
    incus = await fakeIncus();
    service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: dir, loginMarker: path.join(dir, "login"), incus: { socketPath: incus.socketPath } });
    service.podmanProvider.listInstances = async () => [];
    service.componentManager.addressLooksMs = [10, 10, 10, 10, 10, 10];
    const env = await service.environmentManager.createEnvironment({ name: "Lab" });
    const wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
    comp = await service.componentManager.createComponent({ environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", source: { type: "none" } });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  test("appears when the guest gets it, is announced, and goes when the machine stops", async () => {
    const news = [];
    service.eventBus.subscribe(event => { if (event.type === "component.updated") news.push(event.componentId); });
    await service.componentManager.startComponent(comp.id);
    expect(live().ipv4 ?? null).toBe(null);
    incus.networks.set(comp.runtimeName, NETWORK);
    await until(() => live().ipv4);
    expect(live().ipv4).toBe("10.20.30.40");
    expect(news).toEqual([comp.id]);
    await service.componentManager.stopComponent(comp.id);
    expect(live().ipv4).toBe(null);
  });

  test("the looking ends when none comes, and with the service", async () => {
    await service.componentManager.startComponent(comp.id);
    await until(() => service.componentManager._addressLooks.size === 0);
    expect(service.componentManager._addressLooks.size).toBe(0);
    await service.componentManager.restartComponent(comp.id);
    service.componentManager.destroy();
    const asked = incus.requests.length;
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(incus.requests.length).toBe(asked);
  });

  test("the list and the open details have it too", async () => {
    incus.networks.set(comp.runtimeName, NETWORK);
    incus.instances.get(comp.runtimeName).status = "Running";
    const listed = (await service.componentManager.listComponents()).find(item => item.id === comp.id);
    expect(listed.live.ipv4).toBe("10.20.30.40");
    expect((await service.metricsManager.sampleComponent(comp.id)).ipv4).toBe("10.20.30.40");
  });
});
