import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { rm } from "node:fs/promises";

/**
 * A stand-in Incus daemon on a real socket, with the rules that decide whether a disk survives, as in Incus itself
 * (driver_qemu.go onStop: "Destroy ephemeral virtual machines"; instance_patch.go: `ephemeral` can be changed while running):
 * stopping an ephemeral instance deletes it, and a running instance can't be deleted. `disk` stands for what is inside.
 * PATCH merges config and devices, so a key left out stays; only PUT takes one away (instance_patch.go). `networks` holds the
 * interfaces of an instance by its name, as its state reports them.
 */
export async function fakeIncus() {
  const instances = new Map();
  const requests = [];
  const networks = new Map();
  const withState = (instance) => ({ ...instance, expanded_devices: { root: { type: "disk", path: "/", pool: "default" }, ...instance.devices }, state: { network: instance.status === "Running" ? networks.get(instance.name) || {} : null } });
  // Set to an HTTP status to make every such request fail; `delete` names the one instance that can't be deleted.
  // The storage pool every such computer has; `grown: false` makes the engine say yes and do nothing; `space: false` makes it take
  // the new size as a setting while the file system in the pool stays as it was.
  const pool = { config: { size: "20GiB", source: "/var/lib/incus/disks/default.img" }, used: 5 * 1024 ** 3, total: 20, grown: true, space: true };
  const refuse = { pool: null, patch: null, create: null, rename: null, delete: null, devices: null };
  const socketPath = path.join(os.tmpdir(), `incus-${crypto.randomUUID().slice(0, 8)}.sock`);
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = new URL(req.url, "http://incus");
      requests.push(`${req.method} ${url.pathname}`);
      const send = (metadata, status = 200) => { res.writeHead(status); res.end(JSON.stringify(status < 300 ? { metadata } : { error: metadata, error_code: status })); };
      if (url.pathname === "/1.0/instances" && req.method === "GET") return send([...instances.values()].map(withState));
      if (url.pathname === "/1.0/instances") {
        if (refuse.create) return send("Failed to create the disk: no space left on device", refuse.create);
        if (instances.has(body.name)) return send("Instance already exists", 409);
        instances.set(body.name, { name: body.name, type: body.type, status: "Stopped", ephemeral: body.ephemeral === true, config: body.config || {}, devices: body.devices || {}, disk: "fresh" });
        return send({});
      }
      if (url.pathname.startsWith("/1.0/storage-pools/default")) {
        if (refuse.pool) return send("Forbidden", refuse.pool);
        if (url.pathname.endsWith("/resources")) return send({ space: { used: pool.used, total: pool.total * 1024 ** 3 } });
        if (req.method === "PATCH" && pool.grown) {
          Object.assign(pool.config, body.config);
          if (pool.space) pool.total = Number.parseInt(pool.config.size, 10);
        }
        return send(req.method === "PATCH" ? {} : { name: "default", driver: "btrfs", config: pool.config });
      }
      const [, name, state] = /^\/1\.0\/instances\/([^/]+)(\/state)?$/u.exec(url.pathname) || [];
      const instance = instances.get(name);
      if (!instance) return send("Instance not found", 404);
      if (state && req.method === "PUT") {
        instance.status = body.action === "stop" ? "Stopped" : "Running";
        if (body.action === "stop" && instance.ephemeral) instances.delete(name);
        return send({});
      }
      if (state) return send(withState(instance).state);
      if (["PATCH", "PUT"].includes(req.method)) {
        if (refuse.patch) return send("Failed to write database: disk full", refuse.patch);
        if (body.devices && refuse.devices) return send("Device cannot be changed while the instance is running", refuse.devices);
        const merge = req.method === "PATCH";
        const grown = instance.status === "Running" && body.devices?.root?.size !== undefined && body.devices.root.size !== instance.devices.root?.size;
        if (body.config) instance.config = { ...(merge ? instance.config : {}), ...body.config };
        if (body.devices) instance.devices = { ...(merge ? instance.devices : {}), ...body.devices };
        if (grown) instance.config["volatile.root.apply_quota"] = "true";
        if (typeof body.ephemeral === "boolean") instance.ephemeral = body.ephemeral;
        return send({});
      }
      if (req.method === "POST") {
        if (refuse.rename) return send("Failed to rename", refuse.rename);
        if (instance.status === "Running") return send("Renaming of running instance not allowed", 400);
        if (instances.has(body.name)) return send("Name already in use", 409);
        instances.delete(name);
        instances.set(body.name, Object.assign(instance, { name: body.name }));
        return send({});
      }
      if (req.method === "DELETE") {
        if (refuse.delete === name) return send("Storage is busy", 500);
        if (instance.status === "Running") return send("Instance is running", 400);
        instances.delete(name);
        return send({});
      }
      return send(withState(instance));
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { instances, requests, pool, refuse, networks, socketPath, close: async () => { server.closeAllConnections?.(); server.close(); await rm(socketPath, { force: true }); } };
}
