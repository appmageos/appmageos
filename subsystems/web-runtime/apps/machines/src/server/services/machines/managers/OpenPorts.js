// Ports that lead from the network into a container. Containers made before a port could be kept to this computer listen on
// every address; the engine says which, the record of the machine doesn't. docs/usage.md, "Reaching a machine".
import { Logger } from "@appmage/app-sdk/server";
import { freeSpaceAt } from "@appmage/app-sdk/storage";
import { deleteReplaced } from "./Replaced.js";

const onlyHere = (host) => /^(?:127\.|localhost$|\[?::1\]?$|\[?::ffff:127\.)/iu.test(host || "");
const spread = (from, count, protocol) => Array.from({ length: Math.min(Math.max(1, Number(count) || 1), 100) }, (_, i) => ({ port: Number(from) + i, protocol }));
/** A proxy device of Incus: `tcp:<address>:8080`, also with a range or list of ports. The side of the machine is not ours. */
const LISTEN = /^(tcp|udp):(.*):([\d,-]+)$/u;
const openProxy = (device) => {
  const [, protocol, host, ports] = device?.type === "proxy" && !["instance", "guest", "container"].includes(device.bind) ? LISTEN.exec(device.listen || "") || [] : [];
  return protocol && !onlyHere(host) ? { protocol, ports } : null;
};
const once = (ports) => [...new Map(ports.map((item) => [`${item.port}/${item.protocol}`, item])).values()].sort((a, b) => a.port - b.port);

/** [{ port, protocol }] of an app container, from what Podman lists. No address there means every address. */
export const openContainerPorts = (ports) => once((ports || []).filter((item) => item.host_port && !onlyHere(item.host_ip))
  .flatMap((item) => spread(item.host_port, item.range, item.protocol || "tcp")));

/** The same of a system container, from its devices. */
export const openProxyPorts = (devices) => once(Object.values(devices || {}).map(openProxy).filter(Boolean)
  .flatMap(({ protocol, ports }) => ports.split(",").flatMap((part) => { const [from, to] = part.split("-").map(Number); return spread(from, (to || from) - from + 1, protocol); })));

/** `kept`: the old one is there as it was. */
const refusal = (code, message) => Object.assign(new Error(message), { code, kept: true });
const kept = (name, reason) => refusal("PORTS_KEPT", `'${name}' was not changed: ${reason}`);
const missing = (error) => error?.statusCode === 404;
const RESERVE = 1024 ** 3;   // what stays free for everything else

/** The image that holds what was in an app container. */
export const keptImage = (id) => `localhost/appmage-kept/${id}:kept`;
/** The name a new instance has until the old one of the same component is gone (instance names have at most 63 characters). */
export const replacementName = (runtimeName) => `${runtimeName.slice(0, 59)}-new`;

const lastStart = (box) => box.State?.StartedAt || "";
/** Only when the engine says so in both ways: anything it leaves out or says otherwise is not "never". */
const neverRan = (box) => /^0001-01-01T00:00:00(?:\.0+)?Z$/u.test(lastStart(box)) && ["created", "configured"].includes(box.State.Status);
/** With all its files, as far as the engine says. Only these states count, never "anything but": it can have others, and leave it out. */
const whole = (box) => Boolean(box) && !box.damaged && ["created", "configured", "initialized", "running", "stopping", "stopped", "exited", "paused"].includes(box.State?.Status);
/** The engine notes "removing" before it deletes the first file, and still says so after a power cut. */
const broken = (box) => Boolean(box) && (Boolean(box.damaged) || box.State?.Status === "removing");
const ranOnce = (box) => Date.parse(lastStart(box)) > 0;
/** On a replacement: when the old one was last started before it was copied. The same still there means nobody used the old one since. */
const COPIED_AT = "io.appmage.copied-after-start";
/** ["8080:80/tcp", …] and whether one of them is open to the network. */
const bindings = (box) => Object.entries(box.HostConfig?.PortBindings || {}).flatMap(([inside, hosts]) => (hosts || []).map(({ HostIp, HostPort }) => ({ port: `${HostPort}:${inside}`, open: !onlyHere(HostIp) })));
export const isOf = (box, id) => box.Config?.Labels?.["io.appmage.component"] === id;
/** On every replacement from the moment it is made: the name of the container it is for. With the second name it says "not finished". */
export const REPLACES = "io.appmage.replaces";
const marked = (labels, id, runtimeName) => labels?.["io.appmage.component"] === id && labels[REPLACES] === runtimeName;

/** What the engine's list still knows of a container whose files are gone. */
const damaged = async (engine, name) => {
  const found = (await engine.listInstancesStrict()).find((item) => item.name === name);
  if (!found) throw new Error(`the engine doesn't list '${name}'`);
  const at = found.startedAt === -62135596800 ? "0001-01-01T00:00:00Z" : found.startedAt > 0 ? new Date(found.startedAt * 1000).toISOString() : "";
  return { damaged: true, State: { Status: found.state, StartedAt: at }, Config: { Labels: found.labels }, ImageName: found.image };
};
const read = async (engine, name) => {
  try { return await engine.getInstance(name); } catch (error) {
    if (missing(error)) return null;
    if (error?.code === "INSTANCE_DAMAGED") return await damaged(engine, name);
    throw error;
  }
};

/** What is left of a container after a deletion that failed: "whole", "half" or "gone". Null when nobody can say. */
export const leftOf = (engine, name) => read(engine, name).then((box) => (!box ? "gone" : whole(box) ? "whole" : broken(box) ? "half" : null), () => null);

/**
 * An app container that was being made again when something cut that off (the session ended, the power went): bring it back to one.
 * Everything that starts, stops or changes it calls this first. A replacement that was ever started is the complete one and the
 * person may have worked in it since, so only one that certainly never ran is dropped. The old one goes only if it certainly was
 * not used since. Whatever is not certain is refused, and nothing is deleted. After a power cut one of the two can be without its
 * files, or half deleted. Then the whole one is the machine, and the deletion of the other is finished: it began only when the
 * whole one was on the disk. Only a pair that carries our mark is judged like that.
 * Returns whether there is a container now, whether it is whole and the one from before, whether it is the one with closed
 * ports, or a fresh one that a reset left.
 */
export async function settleCopies(engine, { id, name, runtimeName }) {
  const next = replacementName(runtimeName);
  const [old, made] = [await read(engine, runtimeName), await read(engine, next)];
  if (!made || !isOf(made, id)) return { present: Boolean(old), intact: whole(old), closed: false };
  const closed = made.ImageName === keptImage(id);   // else a reset left it, with new volumes of its own
  const uncertain = () => refusal("TWO_COPIES", `'${name}' exists twice, as ${runtimeName} and ${next}, and it is not certain which one is newer. Neither was deleted.`);
  if (old && (broken(old) || broken(made)) && !marked(made.Config.Labels, id, runtimeName)) throw uncertain();
  if (broken(old) && whole(made)) await deleteReplaced(engine, runtimeName, { keepVolumes: closed });
  else if (old) {
    if (whole(old) && (neverRan(made) || made.State?.Status === "removing")) {
      await engine.deleteInstance(next, { keepVolumes: closed });
      return { present: true, intact: true, closed: false };
    }
    const copiedAt = made.Config.Labels[COPIED_AT];
    const unused = ["exited", "stopped", "created", "configured"].includes(old.State?.Status) && copiedAt && copiedAt === lastStart(old);
    if (!whole(made) || !ranOnce(made) || !unused) throw uncertain();
    await deleteReplaced(engine, runtimeName, { keepVolumes: true });
  }
  await engine.renameInstance(next, runtimeName);
  return { present: true, intact: false, closed, fresh: (!old || broken(old)) && whole(made) && !closed && neverRan(made) };
}

/** Keeps the ports of a container to this computer. Nothing in it is lost: the old one goes only when the new one works. */
export class OpenPorts {
  constructor({ podmanProvider, incusProvider, freeBytes }) {
    this.podman = podmanProvider;
    this.freeBytes = freeBytes || (async (folder) => (await freeSpaceAt(folder)).availableBytes);
    this.incus = incusProvider;
    this.log = Logger.getLogger("machines-open-ports");
  }

  /** Resolves to "running" or "stopped" for an app container: how it is now. */
  async close(comp) {
    if (comp.runtimeType === "podman-container") return this._remake(comp);
    if (comp.runtimeType === "incus-container") return this._rebind(comp);
    throw Object.assign(new Error("Only a container has ports of this computer."), { code: "NO_PORTS" });
  }

  /** A system container keeps running: only the device that listens is changed. */
  async _rebind({ name, runtimeName }) {
    const { devices = {} } = await this.incus.getInstance(runtimeName);
    for (const [id, device] of Object.entries(devices)) {
      const open = openProxy(device);
      if (open) await this.incus.attachDevice(runtimeName, id, { ...device, listen: `${open.protocol}:127.0.0.1:${open.ports}` });
    }
    const after = await this.incus.getInstance(runtimeName);
    if (openProxyPorts(after.expanded_devices || after.devices).length) throw kept(name, "the engine still lists an open port");
  }

  /** Before anything is stopped: the container is the one Machines made, and there is room to keep what is in it. */
  async _assertRemakable({ id, name, ports }, old) {
    if (old.State?.Status === "paused") throw kept(name, "it is paused");
    // The record knows only what Machines set. One made by another program would lose the rest, or go as soon as it stops.
    if (!isOf(old, id) || old.HostConfig?.AutoRemove !== false) throw refusal("MADE_ELSEWHERE", `'${name}' was made outside Machines, so it was not touched.`);
    const known = new Set((ports || []).map((port) => `${port.host}:${port.container}/${port.protocol || "tcp"}`));
    const unknown = bindings(old).find((item) => !known.has(item.port));
    if (unknown) throw refusal("MADE_ELSEWHERE", `'${name}' has a port that Machines did not give it (${unknown.port}), so it was not touched.`);
    // The engine writes a copy to its temporary folder and from there into its store.
    const { store, temporary } = await this.podman.imageFolders();
    const size = old.SizeRw, free = Number.isFinite(size) && store && temporary ? Math.min(...await Promise.all([store, temporary].map((folder) => this.freeBytes(folder)))) : NaN;
    if (!(free >= 2 * size + RESERVE)) throw refusal("NO_ROOM_TO_KEEP", `'${name}' was not changed: there is not enough free space to keep what is in it (${size} bytes inside, ${free} free).`);
  }

  /**
   * The engine can't change the ports of an app container. So its own files are kept as an image, a new container is made from
   * that with the same volumes, and the old one goes once the new one runs.
   */
  async _remake(spec) {
    const { name, runtimeName } = spec, next = replacementName(runtimeName), engine = this.podman;
    await settleCopies(engine, spec);
    const old = await engine.getInstance(runtimeName, { size: true });
    const runs = old.State?.Status === "running", health = runs ? "running" : "stopped";
    const open = bindings(old).some((item) => item.open);
    if (!open) return health;   // an attempt that was cut off had come this far
    await this._assertRemakable(spec, old);
    let created = false, left = "gone";
    const drop = async () => { try { if (created) await engine.deleteInstance(next, { keepVolumes: true }); } catch (error) { if (!missing(error)) throw error; } };
    const volumes = (old.Mounts || []).filter((mount) => mount.Type === "volume" && mount.Name).map((mount) => ({ Name: mount.Name, Dest: mount.Destination, Options: mount.RW === false ? ["ro"] : [] }));
    try {
      if (runs) await engine.stopInstance(runtimeName);
      const image = await engine.keepAsImage(runtimeName, keptImage(spec.id));
      await engine.writeOut();   // or a power cut leaves an image without files, and the engine lists no image at all
      const { Entrypoint: entrypoint, Cmd: command, Hostname: hostname } = old.Config;
      await engine.createInstance({ ...spec, name: next, labels: { ...spec.labels, [REPLACES]: runtimeName, [COPIED_AT]: lastStart(old) }, source: { reference: image }, volumes, entrypoint, command, hostname, ports: (spec.ports || []).map((port) => ({ ...port, openToNetwork: false })) });
      created = true;
      const made = await engine.getInstance(next);
      const has = new Set((made.Mounts || []).map((mount) => `${mount.Name || mount.Source}:${mount.Destination}`));
      const lost = (old.Mounts || []).find((mount) => !has.has(`${mount.Name || mount.Source}:${mount.Destination}`));
      if (lost) throw new Error(`${lost.Destination} would be missing in the new one`);
      const program = ({ Path, Args }) => JSON.stringify([Path, Args]);
      if (program(made) !== program(old)) throw new Error("the new one would start another program");
      await engine.writeOut();   // so a new one that ever ran is a whole one, also after a power cut
      if (runs) {
        await engine.startInstance(next);
        if ((await engine.getInstance(next)).State?.Status !== "running") throw new Error("the new one did not start");
      }
      const now = await engine.getInstance(runtimeName);
      if (now.State?.Status === "running" || lastStart(now) !== lastStart(old)) throw new Error("something else started it meanwhile");
      await deleteReplaced(engine, runtimeName, { keepVolumes: true });
    } catch (error) {
      left = await leftOf(engine, runtimeName);
      // The old one is gone or half deleted, or nobody can say: then the new one may be the only copy, and it stays.
      if (left === null || (left !== "whole" && !created)) throw Object.assign(new Error(`'${name}': the engine stopped answering: ${error.message}`), { code: "VERIFICATION_FAILED" });
      if (left === "whole") {
        this.log.warn(`'${runtimeName}' keeps its open ports`, { error: error.message });
        await drop().catch((problem) => this.log.warn(`'${next}' was not deleted`, { error: problem.message }));
        const back = !runs || await engine.startInstance(runtimeName).then(() => true, (problem) => { this.log.warn(`'${runtimeName}' was not started again`, { error: problem.message }); return false; });
        throw Object.assign(kept(name, error.message), back ? {} : { code: "PORTS_KEPT_STOPPED", stopped: true });
      }
    }
    // Under its second name it is complete too: settleCopies names it at the next use.
    await (left === "half" ? settleCopies(engine, spec) : engine.renameInstance(next, runtimeName)).catch((error) => { throw Object.assign(new Error(`'${next}' was not renamed: ${error.message}`), { code: "VERIFICATION_FAILED", closed: true }); });
    return health;
  }
}
