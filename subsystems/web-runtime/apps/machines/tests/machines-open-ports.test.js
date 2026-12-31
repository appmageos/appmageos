// A container made with an earlier version keeps its ports open to the network, and nothing said so. Its page names them, and
// "Only this computer" closes them without losing anything in it. docs/usage.md, "Reaching a program in a machine".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "../src/server/services/machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { ComponentManager } from "../src/server/services/machines/managers/ComponentManager.js";
import { openContainerPorts, openProxyPorts } from "../src/server/services/machines/managers/OpenPorts.js";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import { MachinesEnvironmentView } from "../src/client/components/views/MachinesEnvironmentView.js";
import { openPortsText } from "../src/client/components/MachineStatus.js";
import { refusalWords } from "../src/client/MachinesWords.js";
import { formDom } from "./helpers/form-dom.js";
import { machinesWindow } from "./helpers/machines-window.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const UID = process.getuid();
const NGINX = "docker.io/library/nginx";
const GB = 1024 ** 3;
const answer = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** Podman's rules in memory: names and ports are unique, images hold files, volumes live until a container takes its own along. */
class MemoryPodman extends PodmanProvider {
  constructor() { super({ socketPath: "/nonexistent" }); Object.assign(this, { clock: 0, info: { store: { graphRoot: "/store", imageCopyTmpDir: "/var/tmp" } }, boxes: new Map(), volumes: new Map(), images: new Map([[NGINX, {}]]), fail: () => null }); }
  async _request(method, url, body) {
    const at = new URL(url, "http://podman"), [kind, id, action] = at.pathname.replace("/v4.0.0/libpod/", "").split("/").map(decodeURIComponent);
    const problem = this.fail(method, kind, id, action);
    if (problem) throw answer(500, problem);
    if (kind === "info") return this.info;
    if (kind === "containers" && this.boxes.get(id)?.damaged && ["json", "start"].includes(action)) throw Object.assign(answer(500, "its files are gone"), { code: "INSTANCE_DAMAGED" });
    if (kind === "system") return { Volumes: [...this.volumes].map(([VolumeName, held]) => ({ VolumeName, Size: held.bytes ?? 0 })) };
    if (kind === "volumes") {
      if (!this.volumes.has(id)) throw answer(404, "no such volume");
      if (method === "GET") return { Name: id, Anonymous: this.volumes.get(id).named ? undefined : true };
      if ([...this.boxes.values()].some((box) => box.volumes.some(({ Name }) => Name === id))) throw answer(409, "volume is being used");
      this.volumes.delete(id);
      return {};
    }
    if (kind === "commit") { this.unwritten = `${at.searchParams.get("repo")}:${at.searchParams.get("tag")}`; this.images.set(`${at.searchParams.get("repo")}:${at.searchParams.get("tag")}`, structuredClone(this.boxes.get(at.searchParams.get("container")).files)); return {}; }
    if (kind === "images") {
      if (!this.images.has(id)) throw answer(404, "no such image");
      if (method === "DELETE") this.images.delete(id);
      return { Id: id, RepoTags: [id] };
    }
    const only = id === "json" && at.searchParams.get("filters") ? JSON.parse(at.searchParams.get("filters")).volume : null;
    if (id === "json") return [...this.boxes].filter(([, c]) => !only || c.volumes.some(({ Name }) => only.includes(Name))).map(([name, c]) => ({ Names: [name], State: c.state, StartedAt: Date.parse(c.startedAt) / 1000, Labels: c.labels, Ports: c.ports, Image: c.image, ImageID: c.image }));
    if (id === "create") {
      if (this.boxes.has(body.name)) throw answer(409, "name in use");
      if (body.image === this.unwritten) this.early = "an image";
      const volumes = body.volumes || [{ Name: crypto.randomUUID(), Dest: "/data" }];
      for (const { Name } of volumes) if (!this.volumes.has(Name)) this.volumes.set(Name, {});
      this.boxes.set(body.name, { state: "created", labels: body.labels, ports: body.portmappings, image: body.image, command: body.command || ["serve"], files: structuredClone(this.images.get(body.image)), volumes, hostname: body.hostname || crypto.randomUUID().slice(0, 12), startedAt: "0001-01-01T00:00:00Z", autoRemove: false, size: 1000 });
      return { Id: body.name };
    }
    const c = this.boxes.get(id);
    if (!c) throw answer(404, "no such container");
    if (method === "DELETE") {
      const successor = this.boxes.get(`${id}-new`);
      if (successor && !successor.onDisk) this.early = id;
      // As the engine does it: first the note "removing", then the files, then the record. CUTINDELETE goes off in between.
      if (this.cutInDelete?.(id)) { Object.assign(c, { state: "removing", files: null, damaged: this.filesGone }); throw answer(500, "input/output error"); }
      this.boxes.delete(id);
      this.deleted = [...(this.deleted || []), id];
      const used = new Set([...this.boxes.values()].flatMap((other) => other.volumes.map((volume) => volume.Name)));
      if (at.searchParams.get("volumes") === "true") for (const { Name } of c.volumes) if (!used.has(Name) && !this.volumes.get(Name)?.named && !this.stuck) this.volumes.delete(Name);
    } else if (action === "rename") { this.boxes.delete(id); this.boxes.set(at.searchParams.get("name"), c); }
    else if (action === "start") {
      if ([...this.boxes.values()].some((other) => other !== c && other.state === "running" && other.ports[0]?.host_port === c.ports[0]?.host_port)) throw answer(500, "address already in use");
      if (c.state === "running") throw answer(304, "");
      Object.assign(c, { state: "running", startedAt: new Date(Date.UTC(2026, 0, 1) + ++this.clock * 1000).toISOString() });
    } else if (action === "stop") c.state = "exited";
    else if (action === "json") return { State: "seen" in c ? c.seen : { Status: c.state, StartedAt: c.startedAt }, Path: "/entry", Args: c.command, ImageName: c.image, ...(at.searchParams.get("size") === "true" ? { SizeRw: c.size } : {}),
      Config: { Cmd: c.command, Hostname: c.hostname, Labels: c.labels }, HostConfig: { AutoRemove: c.autoRemove, PortBindings: Object.fromEntries(c.ports.map((item) => [`${item.container_port}/${item.protocol}`, [{ HostIp: item.host_ip, HostPort: String(item.host_port) }]])) }, Mounts: c.volumes.map(({ Name, Dest }) => ({ Type: "volume", Name, Destination: Dest, RW: true })) };
    return {};
  }
  async writeOut() { if (this.diskFull) throw new Error("the disk refuses"); this.unwritten = null; for (const box of this.boxes.values()) box.onDisk = true; this.written = (this.written || 0) + 1; }
  /** The record of every container is there, the files only of those that were written out. */
  powerCut() { for (const box of this.boxes.values()) { box.state = ["created", "removing"].includes(box.state) ? box.state : "exited"; if (!box.onDisk) Object.assign(box, { damaged: true, files: null }); } }
}

describe("which ports are open", () => {
  test("as Podman and Incus say it", () => {
    expect(openContainerPorts([{ host_ip: "", host_port: 8080, protocol: "tcp" }, { host_ip: "127.0.0.1", host_port: 1 }, { host_ip: "::1", host_port: 2 }, { host_ip: "0.0.0.0", host_port: 90, range: 2, protocol: "udp" }]))
      .toEqual([{ port: 90, protocol: "udp" }, { port: 91, protocol: "udp" }, { port: 8080, protocol: "tcp" }]);
    expect(openContainerPorts(null)).toEqual([]);
    const proxy = (listen, more) => ({ type: "proxy", listen, connect: "tcp:127.0.0.1:80", ...more });
    expect(openProxyPorts({ root: { type: "disk" }, a: proxy("tcp:0.0.0.0:8080"), b: proxy("tcp:127.0.0.1:1"), c: proxy("udp:[::]:53-54,60"), d: proxy("tcp:0.0.0.0:2", { bind: "instance" }), e: proxy("unix:/run/x") }))
      .toEqual([{ port: 53, protocol: "udp" }, { port: 54, protocol: "udp" }, { port: 60, protocol: "udp" }, { port: 8080, protocol: "tcp" }]);
  });
});

describe("Only this computer", () => {
  let dir, podman, manager, stateStore, incus, name;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "machines-open-ports-"));
    podman = new MemoryPodman();
    const eventBus = new MachinesEventBus();
    stateStore = new MachinesStateStore(eventBus);
    incus = { devices: { root: { type: "disk" }, "port-0": { type: "proxy", listen: "tcp:0.0.0.0:8080", connect: "tcp:127.0.0.1:80" } },
      listInstancesStrict: async () => [], getInstance: async () => ({ devices: incus.devices }), attachDevice: async (_name, id, device) => { incus.devices[id] = device; } };
    manager = new ComponentManager({ availability: NO_ENGINE, metadataStore: new MachinesMetadataStore({ baseDir: dir, processUid: UID }), stateStore, eventBus, podmanProvider: podman, incusProvider: incus });
    manager.freeBytes = async () => 100 * GB;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    expect(podman.early).toBeUndefined();   // an old one went before the new one was on the disk
  });

  /** A running container as an earlier version made it, with something of the person's inside and in its volume. */
  const old = async () => {
    const comp = await manager.createComponent({ environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "web", runtimeType: "podman-container", source: { type: "oci", reference: NGINX }, ports: [{ host: 8080, container: 80, openToNetwork: true }] }, "user", UID);
    await manager.startComponent(comp.id, "user", UID);
    name = comp.runtimeName;
    const box = podman.boxes.get(name);
    box.files.thesis = "inside";
    podman.volumes.get(box.volumes[0].Name).db = "volume";
    box.onDisk = true;
    return comp;
  };
  const inside = () => { const box = podman.boxes.get(name); return [box.files.thesis, podman.volumes.get(box.volumes[0].Name)?.db, box.state]; };
  const live = async (comp) => (await manager.listComponents(undefined, "user", UID)).find((item) => item.id === comp.id).live;

  test("an app container is made again with everything in it, and Delete leaves nothing", async () => {
    const comp = await old();
    const { hostname } = podman.boxes.get(name);
    expect((await live(comp)).openPorts).toEqual([{ port: 8080, protocol: "tcp" }]);
    await manager.closePorts(comp.id, "user", UID);
    expect(podman.boxes.get(name).hostname).toBe(hostname);
    expect([...podman.boxes.keys()]).toEqual([name]);
    expect(podman.boxes.get(name).ports[0].host_ip).toBe("127.0.0.1");
    expect(inside()).toEqual(["inside", "volume", "running"]);
    expect(await live(comp)).toMatchObject({ health: "running", openPorts: [] });
    expect(await manager.getComponent(comp.id, "user", UID)).toMatchObject({ source: { reference: NGINX }, ports: [{ host: 8080, openToNetwork: false }] });
    await manager.deleteComponent(comp.id, "user", UID);
    expect([podman.boxes.size, podman.volumes.size, [...podman.images.keys()]]).toEqual([0, 0, [NGINX]]);
  });

  test("a port that another machine uses is named as the reason why this one doesn't start", async () => {
    await old();
    const spec = { environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "web2", runtimeType: "podman-container", source: { type: "oci", reference: NGINX }, ports: [{ host: 8080, container: 80 }] };
    const second = await manager.createComponent(spec, "user", UID);
    const refused = await manager.startComponent(second.id, "user", UID).then(() => null, (error) => error);
    expect(refused.code).toBe("PORT_IN_USE");
    expect(refusalWords(refused, (text) => text)).toContain("already uses a port of this machine");
    expect(refused.message).toContain("already uses a port of this machine");   // what the Assistant and os-cfg read
  });

  test("the start after a failed one waits until the failed one has let go of the port", async () => {
    const engine = new PodmanProvider({ socketPath: "/nonexistent", portReleaseMs: 5_000 });
    const answers = [answer(500, "its files are gone"), answer(500, "rootlessport listen tcp 127.0.0.1:8080: bind: address already in use"), answer(500, "bind: address already in use"), {}];
    engine._request = async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; };
    await expect(engine.startInstance("web")).rejects.toThrow("its files are gone");
    await engine.startInstance("web");
    expect(answers).toEqual([]);
    // Without a failed start before it, the port is another program's, and that is said at once.
    answers.push(answer(500, "bind: address already in use"), {});
    await expect(engine.startInstance("web")).rejects.toMatchObject({ code: "PORT_IN_USE" });
    expect(answers).toHaveLength(1);
  });

  test("a stopped one stays stopped", async () => {
    const comp = await old();
    await manager.stopComponent(comp.id, false, "user", UID);
    await manager.closePorts(comp.id, "user", UID);
    expect(inside()[2]).not.toBe("running");
    expect((await live(comp)).health).toBe("stopped");
  });

  test("whatever step fails, the old one runs on with everything in it", async () => {
    const steps = [(m, kind) => kind === "commit", (m, _kind, id) => id === "create", (m, _kind, id, action) => action === "start" && id.endsWith("-new"), (m, _kind, id) => m === "DELETE" && id === name];
    for (const step of steps) {
      const comp = await old();
      podman.fail = (...call) => (step(...call) ? "no space left on device" : null);
      await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT" });
      podman.fail = () => null;
      expect([...podman.boxes.keys()]).toEqual([name]);
      expect(inside()).toEqual(["inside", "volume", "running"]);
      expect(await live(comp)).toMatchObject({ health: "running", openPorts: [{ port: 8080 }] });
      await manager.deleteComponent(comp.id, "user", UID);
    }
  });

  test("the engine stops answering while the old one goes: the new one, maybe the only copy, stays", async () => {
    const comp = await old();
    let gone = false;
    podman.fail = (method, _kind, id) => { if (method === "DELETE" && id === name) { podman.boxes.delete(name); gone = true; } return gone ? "connection refused" : null; };
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    podman.fail = () => null;
    expect([...podman.boxes.keys()]).toEqual([`${name}-new`]);
    await manager.startComponent(comp.id, "user", UID);
    expect(inside()).toEqual(["inside", "volume", "running"]);
  });

  /** What is there when the computer goes off right after the new one was started: nothing after that is answered any more. */
  const cutOff = async () => {
    const comp = await old();
    let off = false;
    podman.fail = (method, _kind, id, action) => { if (off) return "connection refused"; if (method === "POST" && action === "start" && id.endsWith("-new")) queueMicrotask(() => { off = true; }); return null; };
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toThrow();
    podman.fail = () => null;
    expect([...podman.boxes].map(([key, box]) => [key, box.state])).toEqual([[name, "exited"], [`${name}-new`, "running"]]);
    podman.boxes.get(`${name}-new`).files.later = "written since";
    return comp;
  };

  test("cut off after the new one started: what was written in it since is kept, whatever is pressed next", async () => {
    for (const next of ["closePorts", "startComponent", "restartComponent", "stopComponent"]) {
      const comp = await cutOff();
      await manager[next](...(next === "stopComponent" ? [comp.id, false] : [comp.id]), "user", UID);
      expect([next, [...podman.boxes.keys()]]).toEqual([next, [name]]);
      expect([podman.boxes.get(name).files.later, ...inside()]).toEqual(["written since", "inside", "volume", next === "stopComponent" ? "exited" : "running"]);
      expect(podman.boxes.get(name).ports[0].host_ip).toBe("127.0.0.1");
      expect((await manager.getComponent(comp.id, "user", UID)).ports[0].openToNetwork).toBe(false);
      await manager.deleteComponent(comp.id, "user", UID);
      expect([podman.boxes.size, podman.volumes.size, [...podman.images.keys()]]).toEqual([0, 0, [NGINX]]);
    }
  });

  test("the power goes at any step: one machine is left with everything in it, and the page says when the ports are still open", async () => {
    const is = (wanted) => (method, _kind, id, action) => wanted === { [`POST ${id}`]: "create", [`POST ${action} ${id}`]: action === "start" && id.endsWith("-new") ? "start" : "", [`DELETE ${id}`]: id === name ? "delete" : "" }[method === "DELETE" ? `DELETE ${id}` : id === "create" ? "POST create" : `${method} ${action} ${id}`];
    for (const [step, closed, forgotten] of [["create", false, true], ["create", false], ["start", true], ["delete", true]]) {
      const comp = await old(), reached = is(step);
      let off = false;
      podman.fail = (...call) => { if (off) return "connection refused"; if (reached(...call)) queueMicrotask(() => { off = true; podman.powerCut(); if (forgotten) podman.boxes.delete(`${name}-new`); }); return null; };
      const writeOut = podman.writeOut;
      podman.writeOut = async () => { if (off) throw new Error("connection refused"); return writeOut.call(podman); };
      await expect(manager.closePorts(comp.id, "user", UID)).rejects.toThrow();
      podman.fail = () => null;
      podman.writeOut = writeOut;
      const words = () => live(comp).then((state) => openPortsText({ live: state }, (text) => text));
      if (!closed) {
        expect([step, await words()]).toEqual([step, expect.stringContaining("was not finished")]);
        for (let i = 0; i < 100 && podman.images.size > 1; i++) await Bun.sleep(10);
        expect([[...podman.images.keys()], [...podman.boxes.keys()]]).toEqual([[NGINX], [name]]);   // tidied without a Start
      }
      await manager.startComponent(comp.id, "user", UID);
      expect([step, [...podman.boxes.keys()], inside()]).toEqual([step, [name], ["inside", "volume", "running"]]);
      expect(podman.boxes.get(name).ports[0].host_ip).toBe(closed ? "127.0.0.1" : "0.0.0.0");
      expect((await words()).includes("was not finished")).toBe(!closed);
      if (!closed) { await manager.closePorts(comp.id, "user", UID); expect([await words(), inside()]).toEqual(["", ["inside", "volume", "running"]]); }
      await manager.deleteComponent(comp.id, "user", UID);
    }
  });

  test("the power goes while the old one is being deleted: the new one is the machine, running before or stopped, whatever is asked next", async () => {
    for (const filesGone of [false, true]) for (const runs of [true, false]) for (const next of ["startComponent", "closePorts", "restartComponent", "listing"]) {
      const comp = await old();
      if (!runs) await manager.stopComponent(comp.id, false, "user", UID);
      let off = false;
      Object.assign(podman, { filesGone, cutInDelete: (id) => { if (id !== name) return false; off = true; podman.powerCut(); return true; }, fail: () => (off ? "connection refused" : null) });
      await expect(manager.closePorts(comp.id, "user", UID)).rejects.toThrow();
      Object.assign(podman, { cutInDelete: null, fail: () => null });
      expect([podman.boxes.get(name).state, podman.boxes.get(`${name}-new`).files.thesis]).toEqual(["removing", "inside"]);
      if (next === "listing") {
        await live(comp);
        for (let i = 0; i < 100 && podman.boxes.size > 1; i++) await Bun.sleep(10);
      } else await manager[next](comp.id, "user", UID);
      expect([next, [...podman.boxes.keys()]]).toEqual([next, [name]]);
      await manager.startComponent(comp.id, "user", UID).catch((error) => { if (error.statusCode !== 304) throw error; });
      expect([inside(), podman.boxes.get(name).ports[0].host_ip]).toEqual([["inside", "volume", "running"], "127.0.0.1"]);
      manager._tidied.clear();
      await manager.deleteComponent(comp.id, "user", UID);
      expect([podman.boxes.size, podman.volumes.size, [...podman.images.keys()]]).toEqual([0, 0, [NGINX]]);
    }
  });

  test("the deletion of the old one fails halfway while we watch: the new one is not dropped", async () => {
    const comp = await old();
    let once = true;
    podman.cutInDelete = (id) => id === name && once && !(once = false);
    await manager.closePorts(comp.id, "user", UID);
    expect([[...podman.boxes.keys()], inside(), podman.boxes.get(name).ports[0].host_ip]).toEqual([[name], ["inside", "volume", "running"], "127.0.0.1"]);
    once = true;
    await expect(manager.resetComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "RESET_FAILED" });
    expect([podman.boxes.get(name).state, podman.boxes.get(`${name}-new`).state]).toEqual(["removing", "created"]);
    await manager.startComponent(comp.id, "user", UID);
    expect([[...podman.boxes.keys()], podman.boxes.get(name).files.thesis, podman.boxes.get(name).state, podman.volumes.size]).toEqual([[name], undefined, "running", 1]);
  });

  test("the copy is being dropped when the power goes: the old one is the machine", async () => {
    const comp = await old();
    Object.assign(podman, { cutInDelete: (id) => id !== name, fail: (_m, _kind, id, action) => (action === "start" && id.endsWith("-new") ? "no" : null) });
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT" });
    Object.assign(podman, { cutInDelete: null, fail: () => null });
    expect(podman.boxes.get(`${name}-new`).state).toBe("removing");
    await manager.stopComponent(comp.id, false, "user", UID);
    expect([[...podman.boxes.keys()], podman.boxes.get(name).files.thesis]).toEqual([[name], "inside"]);
  });

  test("the kept image goes only when the old one is there with all its files", async () => {
    for (const [change, goes] of [[(box) => { box.state = "removing"; }, false], [(box) => { box.damaged = true; }, false], [(box) => { box.seen = {}; }, false], [null, false], [() => {}, true]]) {
      const comp = await old(), kept = `localhost/appmage-kept/${comp.id}:kept`;
      await manager.saveIntent(comp.id, { closingPorts: true }, "user", UID);
      podman.images.set(kept, { thesis: "inside" });
      podman.boxes.get(name).state = "exited";
      if (change) change(podman.boxes.get(name)); else podman.boxes.delete(name);
      await manager._hasInstance(podman, await manager.getComponent(comp.id, "user", UID));
      expect(podman.images.has(kept)).toBe(!goes);
      podman.boxes.clear(); podman.volumes.clear(); podman.images.delete(kept);
    }
  });

  test("a half deleted one without our mark: neither goes", async () => {
    const comp = await cutOff();
    podman.boxes.get(name).state = "removing";
    delete podman.boxes.get(`${name}-new`).labels["io.appmage.replaces"];
    await expect(manager.startComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "TWO_COPIES" });
    expect([...podman.boxes.keys()]).toEqual([name, `${name}-new`]);
  });

  test("when the new one can't be brought to the disk, the old one stays", async () => {
    const comp = await old();
    podman.diskFull = true;
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT" });
    expect((await live(comp)).portsUnfinished).toBe(false);   // that was said at once
    await expect(manager.resetComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "RESET_FAILED", kept: true });
    expect([[...podman.boxes.keys()], inside()]).toEqual([[name], ["inside", "volume", "running"]]);
  });

  test("a damaged container goes only with our mark; alone it is said, and can be reset or deleted", async () => {
    for (const label of ["io.appmage.replaces", "io.appmage.component"]) {
      const comp = await cutOff(), made = podman.boxes.get(`${name}-new`);
      Object.assign(made, { damaged: true, state: "created", startedAt: "0001-01-01T00:00:00Z" });
      delete made.labels[label];
      await manager.startComponent(comp.id, "user", UID).catch((error) => expect(error.code).toBe("TWO_COPIES"));
      expect([label, [...podman.boxes.keys()], podman.boxes.get(name).files.thesis]).toEqual([label, [name, `${name}-new`], "inside"]);
      podman.boxes.clear(); podman.volumes.clear();
    }
    for (const next of ["resetComponent", "deleteComponent"]) {
      const comp = await old();
      podman.boxes.get(name).damaged = true;
      const refused = await manager.startComponent(comp.id, "user", UID).then(() => null, (error) => error);
      expect(refusalWords(refused, (text) => text)).toContain("missing on the disk");
      expect([...podman.boxes.keys()]).toEqual([name]);
      await manager[next](comp.id, "user", UID);
      expect([...podman.boxes.values()].map((box) => [box.state, Boolean(box.damaged)])).toEqual(next === "resetComponent" ? [["running", false]] : []);
      if (next === "resetComponent") await manager.deleteComponent(comp.id, "user", UID);
    }
  });

  test("both used since: neither is deleted, Stop stops both, and the page shows the one with the machine's name", async () => {
    const comp = await cutOff();
    podman.boxes.get(`${name}-new`).state = "exited";
    await podman.startInstance(name);
    for (const next of ["closePorts", "startComponent", "restartComponent"]) await expect(manager[next](comp.id, "user", UID)).rejects.toMatchObject({ code: "TWO_COPIES" });
    expect([...podman.boxes.keys()].sort()).toEqual([name, `${name}-new`]);
    expect((await live(comp)).openPorts).toEqual([{ port: 8080, protocol: "tcp" }]);
    podman.boxes.get(`${name}-new`).state = "running";
    await manager.stopComponent(comp.id, false, "user", UID);
    expect([...podman.boxes.values()].map((box) => box.state)).toEqual(["exited", "exited"]);
    await manager.deleteComponent(comp.id, "user", UID);
    expect([podman.boxes.size, podman.volumes.size, [...podman.images.keys()]]).toEqual([0, 0, [NGINX]]);
  });

  test("a new one that never ran is dropped, and the old one's volume stays", async () => {
    const comp = await old();
    let off = false;
    podman.fail = (_m, _kind, id) => { if (off) return "connection refused"; if (id === "create") queueMicrotask(() => { off = true; }); return null; };
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toThrow();
    podman.fail = () => null;
    expect([...podman.boxes.keys()]).toEqual([name, `${name}-new`]);
    await manager.startComponent(comp.id, "user", UID);
    expect([[...podman.boxes.keys()], inside()]).toEqual([[name], ["inside", "volume", "running"]]);
  });

  test("whether a new one ever ran is known or nothing is deleted", async () => {
    const zero = "0001-01-01T00:00:00Z";
    for (const seen of [undefined, {}, { Status: "exited" }, { Status: "exited", StartedAt: zero }, { Status: "created" }, { Status: "created", StartedAt: "soon" }, { StartedAt: zero }]) {
      const comp = await cutOff(), made = podman.boxes.get(`${name}-new`);
      Object.assign(made, { seen });
      if (seen?.StartedAt === "soon") delete made.labels["io.appmage.copied-after-start"];
      for (const next of ["startComponent", "closePorts", "resetComponent"]) await expect(manager[next](comp.id, "user", UID)).rejects.toMatchObject({ code: "TWO_COPIES" });
      expect([[...podman.boxes.keys()], made.files.later]).toEqual([[name, `${name}-new`], "written since"]);
      podman.boxes.clear(); podman.volumes.clear();
    }
  });

  test("the old one goes only if it was not started since, whatever the clock says", async () => {
    for (const change of [(box) => { box.startedAt = "2020-01-01T00:00:00Z"; }, (box) => { box.seen = undefined; }, (box) => { box.state = "running"; }]) {
      const comp = await cutOff();
      change(podman.boxes.get(name));
      await expect(manager.startComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "TWO_COPIES" });
      expect([...podman.boxes.keys()]).toEqual([name, `${name}-new`]);
      podman.boxes.clear(); podman.volumes.clear();
    }
  });

  test("a reset that fails deletes neither the only nor the newer one", async () => {
    // Both are there and the new one was used since; the image can't be fetched.
    let comp = await cutOff();
    podman.fail = (_m, _kind, id) => (id === "create" ? "offline" : null);
    await expect(manager.resetComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "RESET_FAILED", kept: true });
    podman.fail = () => null;
    expect([[...podman.boxes.keys()], podman.boxes.get(name).files.later]).toEqual([[name], "written since"]);
    podman.boxes.clear(); podman.volumes.clear();
    // The old one is gone and the new one can't be renamed.
    comp = await cutOff();
    podman.boxes.delete(name);
    podman.fail = (_m, _kind, _id, action) => (action === "rename" ? "no" : null);
    await expect(manager.resetComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "RESET_FAILED", kept: true });
    podman.fail = () => null;
    expect([[...podman.boxes.keys()], podman.boxes.get(`${name}-new`).files.later]).toEqual([[`${name}-new`], "written since"]);
  });

  test("Stop stops what runs, also when the copies can't be brought back to one", async () => {
    const comp = await cutOff();
    podman.fail = (method, _kind, id) => (method === "DELETE" && id === name ? "no" : null);
    await manager.stopComponent(comp.id, false, "user", UID);
    podman.fail = () => null;
    expect([...podman.boxes].map(([key, box]) => [key, box.state])).toEqual([[name, "exited"], [`${name}-new`, "exited"]]);
    podman.boxes.delete(name);
    podman.boxes.get(`${name}-new`).state = "running";
    podman.fail = (_m, _kind, _id, action) => (action === "rename" ? "no" : null);
    await manager.stopComponent(comp.id, false, "user", UID);
    expect(podman.boxes.get(`${name}-new`).state).toBe("exited");
  });

  test("Stop leaves a container of another program with the second name alone, and says why the machine did not stop", async () => {
    const comp = await cutOff();
    Object.assign(podman.boxes.get(`${name}-new`), { labels: {}, state: "running" });
    podman.boxes.get(name).state = "running";
    let asked = 0;
    podman.fail = (_m, _kind, id, action) => (action === "json" && id === name && !asked++ ? "busy" : null);
    await manager.stopComponent(comp.id, false, "user", UID);
    expect([...podman.boxes.values()].map((box) => box.state)).toEqual(["exited", "running"]);
    podman.boxes.clear(); podman.volumes.clear();
    const second = await cutOff();
    podman.boxes.delete(name);
    podman.fail = (_m, _kind, _id, action) => (action === "rename" ? "no" : action === "stop" && _id !== name ? "it hangs" : null);
    await expect(manager.stopComponent(second.id, false, "user", UID)).rejects.toThrow(/it hangs/u);
  });

  test("Delete and Reset take the machine's own volumes, never a named one or one that another container uses", async () => {
    const comp = await old(), box = podman.boxes.get(name), own = box.volumes[0].Name;
    podman.volumes.get(own).bytes = 3 * GB;
    podman.volumes.set("photos", { named: true, bytes: 7 }).set("lent", { bytes: 9 });
    box.volumes.push({ Name: "photos", Dest: "/photos" }, { Name: "lent", Dest: "/lent" });
    podman.boxes.set("theirs", { ...box, labels: {}, ports: [], volumes: [{ Name: "lent", Dest: "/x" }] });
    expect((await manager.withOwnData(comp)).ownData).toEqual({ volumes: 1, bytes: 3 * GB });
    podman.fail = (_m, kind) => (kind === "system" ? "too slow" : null);
    expect((await manager.withOwnData(comp)).ownData).toEqual({ volumes: 1, bytes: null });
    podman.fail = (_m, kind) => (kind === "volumes" ? "no answer" : null);
    expect((await manager.withOwnData(comp)).ownData).toEqual({ volumes: null, bytes: null });
    podman.fail = () => null;
    await manager.resetComponent(comp.id, "user", UID);
    expect([podman.volumes.has(own), podman.volumes.has("photos"), podman.volumes.has("lent"), podman.volumes.size]).toEqual([false, true, true, 3]);
    await manager.deleteComponent(comp.id, "user", UID);
    expect([...podman.volumes.keys()].sort()).toEqual(["lent", "photos"]);
  });

  test("data that could not be deleted is said, and the machine is gone all the same", async () => {
    const comp = await old(), own = podman.boxes.get(name).volumes[0].Name;
    podman.stuck = true;   // the engine deletes the container and says nothing about its volume
    podman.fail = (method, kind) => (method === "DELETE" && kind === "volumes" ? "input/output error" : null);
    await expect(manager.deleteComponent(comp.id, "user", UID)).rejects.toMatchObject({ code: "DATA_LEFT", message: expect.stringContaining(own) });
    expect([podman.boxes.size, await manager.getComponent(comp.id, "user", UID)]).toEqual([0, null]);
    podman.volumes.clear();
    podman.fail = () => null;
    const second = await old();   // the second try works: nothing is left to say
    expect(await manager.deleteComponent(second.id, "user", UID)).toBe(true);
    expect(podman.volumes.size).toBe(0);
  });

  test("a container of somebody else with the second name is left alone", async () => {
    const comp = await old();
    podman.boxes.set(`${name}-new`, { ...structuredClone(podman.boxes.get(name)), labels: {}, volumes: [], ports: [], state: "exited" });
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT" });
    expect([podman.boxes.has(`${name}-new`), inside()]).toEqual([true, ["inside", "volume", "running"]]);
  });

  test("refused before it is stopped: no room, unknown room, not made by Machines, erased when it stops, or a port we don't know", async () => {
    const box = () => podman.boxes.get(name);
    const cases = [
      ["NO_ROOM_TO_KEEP", () => { box().size = 50 * GB; }], ["NO_ROOM_TO_KEEP", () => { box().size = undefined; }], ["NO_ROOM_TO_KEEP", () => { podman.info = { store: {} }; }],
      ["MADE_ELSEWHERE", () => { box().labels = {}; }], ["MADE_ELSEWHERE", () => { box().autoRemove = true; }],
      ["MADE_ELSEWHERE", () => { box().ports.push({ host_ip: "", host_port: 9000, container_port: 90, protocol: "tcp" }); }]
    ];
    for (const [code, change] of cases) {
      const comp = await old(), { info } = podman, { startedAt } = box();
      change();
      podman.fail = (method, kind) => (method !== "GET" ? `${method} ${kind}: nothing may be changed` : null);
      await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code, kept: true });
      podman.fail = () => null; podman.info = info;
      expect([[...podman.boxes.keys()], inside(), box().startedAt]).toEqual([[name], ["inside", "volume", "running"], startedAt]);
      podman.boxes.clear(); podman.volumes.clear();
    }
  });

  test("started by something else after the image was made: the old one stays", async () => {
    const comp = await old();
    podman.fail = (method, _kind, id, action) => { if (method === "POST" && action === "start" && id.endsWith("-new")) { podman.boxes.get(name).startedAt = "2027-01-01T00:00:00Z"; } return null; };
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT" });
    expect([[...podman.boxes.keys()], inside()]).toEqual([[name], ["inside", "volume", "running"]]);
  });

  test("an old one that can't be started again is said to be stopped", async () => {
    const comp = await old();
    podman.fail = (_m, kind, _id, action) => (kind === "commit" || action === "start" ? "no" : null);
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "PORTS_KEPT_STOPPED" });
    podman.fail = () => null;
    expect((await live(comp)).health).toBe("stopped");
  });

  test("a rename that fails at the end: the next Start finishes it, and a reset doesn't open the port again", async () => {
    const comp = await old();
    podman.fail = (_m, _kind, _id, action) => (action === "rename" ? "no" : null);
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    podman.fail = () => null;
    expect((await manager.getComponent(comp.id, "user", UID)).ports[0].openToNetwork).toBe(false);
    await manager.startComponent(comp.id, "user", UID);
    expect([[...podman.boxes.keys()], inside()]).toEqual([[name], ["inside", "volume", "running"]]);
  });

  test("a reset gives a fresh one, also when the full one still has its second name", async () => {
    const comp = await old();
    podman.fail = (_m, _kind, _id, action) => (action === "rename" ? "no" : null);
    await expect(manager.closePorts(comp.id, "user", UID)).rejects.toThrow();
    podman.fail = () => null;
    await manager.resetComponent(comp.id, "user", UID);
    expect([[...podman.boxes.keys()], podman.boxes.get(name).files.thesis, podman.boxes.get(name).ports[0].host_ip]).toEqual([[name], undefined, "127.0.0.1"]);
  });

  test("a system container goes on running: only the device that listens changes", async () => {
    const comp = await manager.metadataStore.saveComponent({ id: crypto.randomUUID(), environmentId: crypto.randomUUID(), workloadId: crypto.randomUUID(), name: "sys", runtimeType: "incus-container", runtimeName: "sys", source: { type: "none" }, ports: [{ host: 8080, container: 80 }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "user", UID);
    stateStore.setComponentIntent(comp);
    await manager.closePorts(comp.id, "user", UID);
    expect(incus.devices["port-0"]).toEqual({ type: "proxy", listen: "tcp:127.0.0.1:8080", connect: "tcp:127.0.0.1:80" });
  });
});

test("the machine's page names the port, and nothing happens without a yes", async () => {
  const before = globalThis.document, dom = formDom();
  globalThis.document = dom.document;
  try {
    const comp = { id: "c1", name: "web", workloadId: "w", environmentId: "env", runtimeType: "podman-container", live: { health: "running", openPorts: [{ port: 8080, protocol: "tcp" }] } };
    const w = await machinesWindow({ db: { workloads: [{ id: "w", name: "one", environmentId: "env" }], components: [comp] },
      t: (text, values) => Object.entries(values || {}).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text),
      handlers: { "MachinesComponentRpc.closePorts": (_params, db) => { db.components[0].live.openPorts = []; return {}; }, "MachinesComponentRpc.get": (_params, db) => db.components[0] } });
    let yes = false; const asked = [];
    w.app.confirmDialog = async (question) => { asked.push(question); return yes; };
    const view = new MachinesEnvironmentView(w.app);
    view.mount(dom.container);
    const press = async () => {
      view.setEnvironmentData({ id: "env", name: "Default" }, w.app.workloads, w.app.components, { componentId: "c1" });
      const note = dom.container.querySelector(".machines-open-ports");
      expect(note.querySelector("span").text).toContain("port 8080");
      note.querySelector(".action-reload").fire("click");
      await new Promise((done) => setTimeout(done, 50));
    };
    const sent = () => w.calls.filter(([method]) => method === "MachinesComponentRpc.closePorts").length;
    await press();
    expect([asked.length, sent()]).toEqual([1, 0]);
    yes = true;
    await press();
    expect(sent()).toBe(1);
    view.setEnvironmentData({ id: "env", name: "Default" }, w.app.workloads, w.app.components, { componentId: "c1" });
    expect(dom.container.querySelector(".machines-open-ports")).toBeNull();
    await expect(w.run("machines.component.ports.close", { id: "c1" })).rejects.toMatchObject({ code: "CONTROL_NOT_ACTIONABLE" });
  } finally { globalThis.document = before; }
});
