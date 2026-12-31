import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

/** An Incus that holds networks, ACLs and instances, and records every write. */
export function fakeIncus({ networks = {}, acls = {}, instances = {}, images = {}, names = {} } = {}) {
  const writes = [];
  const notFound = (what) => Object.assign(new Error(`${what} not found`), { notFound: true, statusCode: 404 });
  const clone = (x) => structuredClone(x);
  return {
    writes, networks, acls, instances, images, names,
    /** Images: `images` by fingerprint, `names` to fingerprints. */
    async _request(method, path, body = null) {
      const image = (fingerprint) => ({ fingerprint, ...clone(images[fingerprint]), aliases: Object.keys(names).filter((n) => names[n] === fingerprint).map((name) => ({ name })) });
      if (method === "GET" && path.startsWith("/1.0/images?")) return Object.keys(images).map(image);
      const [, , , kind, last] = path.split("/");
      if (kind === "aliases") {
        if (method === "POST") { if (names[body.name]) throw new Error("already exists"); names[body.name] = body.target; return {}; }
        const name = decodeURIComponent(last);
        if (!names[name]) throw notFound(name);
        if (method === "PUT") names[name] = body.target;
        return { name, target: names[name], description: "" };
      }
      if (!images[kind]) throw notFound(kind);
      if (method === "PATCH") images[kind].properties = { ...images[kind].properties, ...body.properties };
      if (method === "DELETE") { delete images[kind]; for (const n of Object.keys(names)) if (names[n] === kind) delete names[n]; return {}; }
      return image(kind);
    },
    /** `incus image import <metadata> <disk>`: the fingerprint is the digest of both files together. */
    async importImage(metadata, disk) {
      const fingerprint = createHash("sha256").update(await readFile(metadata)).update(await readFile(disk)).digest("hex");
      if (images[fingerprint]) throw new Error("Image with same fingerprint already exists");
      writes.push(["import", fingerprint]);
      images[fingerprint] = { properties: {} };
      return `Image imported with fingerprint: ${fingerprint}\n`;
    },
    async getNetwork(n) { if (!networks[n]) throw notFound(n); return clone(networks[n]); },
    async createNetwork({ name, type, config }) { writes.push(["createNetwork", name]); networks[name] = { name, type, managed: true, config: { ...config } }; },
    async updateNetworkConfig(n, patch) { writes.push(["updateNetwork", n, Object.keys(patch).sort()]); Object.assign(networks[n].config, patch); },
    async getNetworkAcl(n) { if (!acls[n]) throw notFound(n); return clone(acls[n]); },
    async createNetworkAcl(acl) { writes.push(["createAcl", acl.name]); acls[acl.name] = clone(acl); },
    async updateNetworkAcl(n, acl) { writes.push(["updateAcl", n]); acls[n] = { ...clone(acl), name: n }; },
    async getInstance(n) {
      const i = instances[n];
      if (!i) throw notFound(n);
      return { name: n, type: i.spec?.runtimeType === "incus-container" ? "container" : "virtual-machine", config: clone(i.config || {}), status: i.status, expanded_devices: { ...clone(i.profileDevices || {}), ...clone(i.devices || {}) } };
    },
    async updateInstanceConfig(n, config, devices) {
      writes.push(["updateInstance", n, Object.keys(devices || {})]);
      Object.assign(instances[n].config ||= {}, clone(config));
      Object.assign(instances[n].devices ||= {}, clone(devices || {}));
    },
    async createInstance({ name, config = {}, ...spec }) {
      writes.push(["create", name]);
      if (instances[name]) throw new Error("already exists");
      instances[name] = { config: { ...clone(config), "volatile.uuid": randomUUID(), ...(spec.source?.fingerprint ? { "volatile.base_image": spec.source.fingerprint } : {}) }, status: "Stopped", profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } }, spec };
      return this.getInstance(name);
    },
    async deleteInstance(n) { writes.push(["delete", n]); if (!instances[n]) throw notFound(n); delete instances[n]; return true; },
    async unsetInstanceConfig(n, keys) { writes.push(["unset", n, keys]); for (const k of keys) delete instances[n].config[k]; },
    async restartInstance(n) { writes.push(["restart", n]); },
    async startInstance(n) { writes.push(["start", n]); instances[n].status = "Running"; },
    async stopInstance(n) { writes.push(["stop", n]); instances[n].status = "Stopped"; },
  };
}
